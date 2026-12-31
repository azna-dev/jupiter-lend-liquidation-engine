import { channel } from "node:diagnostics_channel";
import { randomUUID } from "node:crypto";
export type FinancialScope = {
    route: "sol-eurc" | "reference-markets";
    marketId?: number;
    sourceSlot: number;
    observedAtMs: number;
};
export type FinancialPreparationRequest = FinancialScope & {
    generation: string;
    overlap?: boolean;
};
export type FinancialPreparationAuthority = {
    owner: string;
    reserve: string;
    activation: string;
    policySha256: string;
};
export type FinancialPreparation = Readonly<FinancialPreparationAuthority & {
    schema: 1;
    id: string;
    generation: string;
    route: FinancialScope["route"];
    marketId?: number;
    planning?: Readonly<{
        funds?: import("./actor-economics.ts").ActorFunds;
        qualified?: readonly string[];
        branchProfile?: typeof import("./eurc-branch.ts").branchProfileId;
        tip?: number;
        senderTipReserveLamports?: 6000 | 1000000;
        risk?: {
            spendMicroUsd: string;
            downsideMicroUsd: string;
        };
        lastHeight: number;
        policy: import("./composite-policy.ts").CompositePolicy;
        marks: import("./live-valuation.ts").LiveMark;
    }>;
    sourceSlot: number;
    firstSlot: number;
    blockhash: string;
    createdAtMs: number;
    expiresAtMs: number;
}>;
export function canPlanAhead(token: FinancialPreparation, slot: number, now = Date.now()) {
    return !!token.planning && Number.isSafeInteger(slot) && slot > token.firstSlot &&
        slot - token.firstSlot <= 4 && slot - token.sourceSlot <= 32 && token.firstSlot >= token.sourceSlot &&
        now >= token.createdAtMs && now <= token.expiresAtMs && Math.abs(token.planning.marks.slot - slot) <= 48;
}
export function canRequestReplacement(token: FinancialPreparation, slot: number, alreadyRequested: boolean, now = Date.now()) {
    return !alreadyRequested && Number.isSafeInteger(slot) && slot > token.firstSlot + 4 &&
        slot - token.sourceSlot <= 32 && canPlanAhead(token, token.firstSlot + 4, now) &&
        Math.abs(token.planning!.marks.slot - slot) <= 48;
}
export class FinancialPreparationUnavailable extends Error {
}
export class FinancialReadWindow {
    readonly deadlineMs: number;
    readonly #controller = new AbortController();
    readonly signal = this.#controller.signal;
    readonly #timer: NodeJS.Timeout;
    constructor(deadlineMs: number) {
        this.deadlineMs = deadlineMs;
        this.check();
        this.#timer = setTimeout(() => this.#controller.abort(new FinancialPreparationUnavailable("Financial preparation read deadline expired")), deadlineMs - Date.now()).unref();
    }
    check() {
        this.signal.throwIfAborted();
        if (!Number.isSafeInteger(this.deadlineMs) || Date.now() >= this.deadlineMs)
            throw new FinancialPreparationUnavailable("Financial preparation read deadline expired");
    }
    close() {
        clearTimeout(this.#timer);
        this.#controller.abort(new FinancialPreparationUnavailable("Financial preparation read window ended"));
    }
    waitFor<T>(work: Promise<T>): Promise<T> {
        return new Promise((resolve, reject) => {
            const cancel = () => reject(this.signal.reason);
            this.signal.addEventListener("abort", cancel, { once: true });
            if (this.signal.aborted)
                cancel();
            work.then(resolve, reject).finally(() => this.signal.removeEventListener("abort", cancel));
        });
    }
}
export class ConfirmedProgress {
    slot = 0;
    readonly listeners = new Set<() => void>();
    readonly stats = { event: 0, fallback: 0, succeeded: 0, failed: 0 };
    advance(slot: number) {
        if (!Number.isSafeInteger(slot) || slot <= this.slot)
            return;
        this.slot = slot;
        for (const notify of this.listeners)
            notify();
    }
    wait(target: number, previous: number, signal?: AbortSignal, fallbackMs = 250) {
        return new Promise<"event" | "fallback">((resolve, reject) => {
            const cleanup = () => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", cancel);
                this.listeners.delete(notify);
            };
            const cancel = () => { cleanup(); reject(signal?.reason); };
            const notify = () => {
                if (this.slot > previous && this.slot >= target) {
                    cleanup();
                    resolve("event");
                }
            };
            const timer = setTimeout(() => { cleanup(); resolve("fallback"); }, fallbackMs);
            if (signal?.aborted)
                return cancel();
            signal?.addEventListener("abort", cancel, { once: true });
            this.listeners.add(notify);
            notify();
        });
    }
}
export async function prepareAtConfirmedSlot<T>(read: () => Promise<T>, ready: () => void, observedAtMsOrWindow: number | FinancialReadWindow, method: "getLatestBlockhash" | "isBlockhashValid" | "getBlock" | "getAccountInfo" | "getMultipleAccounts" = "getLatestBlockhash", hint?: {
    progress: ConfirmedProgress;
    minSlot: number;
}): Promise<T> {
    const window = typeof observedAtMsOrWindow === "number" ? undefined : observedAtMsOrWindow;
    const deadlineMs = typeof observedAtMsOrWindow === "number" ? observedAtMsOrWindow + 1500 : observedAtMsOrWindow.deadlineMs;
    const expected = `Failed Helius ${method} (${method === "getBlock" ? -32004 : -32016})`;
    const before = hint?.progress.slot ?? 0;
    try {
        return await read();
    }
    catch (error) {
        if (!(error instanceof Error) || error.message !== expected ||
            Date.now() + (hint ? 0 : 250) >= deadlineMs)
            throw error;
        const started = performance.now();
        const progress = hint?.progress ?? new ConfirmedProgress();
        const grace = hint && window && before > 0 && before < hint.minSlot
            ? Math.max(0, Math.min(400, deadlineMs - Date.now() - 75)) : 250;
        const wake = await progress.wait(hint?.minSlot ?? 0, before, window?.signal, grace);
        ready();
        if (Date.now() >= deadlineMs)
            throw error;
        const waitMs = performance.now() - started, observedSlot = progress.slot;
        progress.stats[wake]++;
        let outcome: "failed" | "succeeded" = "failed";
        try {
            const result = await read();
            outcome = "succeeded";
            return result;
        }
        finally {
            progress.stats[outcome]++;
            channel("jupiter.observer.candidate").publish({ kind: "confirmed-retry", method, minSlot: hint?.minSlot,
                observedSlot, wake, waitMs, outcome, at: Date.now() });
        }
    }
}
const unavailable = (reason: string): never => { throw new FinancialPreparationUnavailable(reason); };
const integer = (n: number) => Number.isSafeInteger(n) && n >= 0;
const scopeKey = (s: Pick<FinancialScope, "route" | "marketId">) => s.route + "/" + (s.marketId ?? 3);
const sameAuthority = (a: FinancialPreparationAuthority, b: FinancialPreparationAuthority) => a.owner === b.owner && a.reserve === b.reserve && a.activation === b.activation && a.policySha256 === b.policySha256;
export class FinancialPreparationCache<T> {
    readonly #current = new Map<string, FinancialPreparation>();
    readonly #values = new WeakMap<FinancialPreparation, T>();
    #generation?: string;
    clear() { this.#current.clear(); this.#generation = undefined; }
    get size() { return this.#current.size; }
    private matches(token: FinancialPreparation, request: FinancialPreparationRequest, authority: FinancialPreparationAuthority, now: number) {
        return integer(now) && integer(request.sourceSlot) && integer(request.observedAtMs) &&
            request.observedAtMs <= now && token.route === request.route && token.marketId === request.marketId &&
            scopeKey(token) === scopeKey(request) &&
            token.generation === request.generation && this.#generation === request.generation &&
            this.#current.get(scopeKey(token)) === token && this.#values.has(token) &&
            sameAuthority(token, authority) && now >= token.createdAtMs && now <= token.expiresAtMs &&
            request.sourceSlot >= token.sourceSlot && request.sourceSlot <= token.firstSlot &&
            token.firstSlot - request.sourceSlot <= 32;
    }
    lookup(request: FinancialPreparationRequest, authority: FinancialPreparationAuthority, now = Date.now()) {
        const token = this.#current.get(scopeKey(request));
        return token && this.matches(token, request, authority, now) ? token : undefined;
    }
    resolve(token: FinancialPreparation, request: FinancialPreparationRequest, authority: FinancialPreparationAuthority, now = Date.now()): T {
        if (!this.matches(token, request, authority, now))
            unavailable("Financial preparation is stale or belongs to another owner/source/scope");
        return this.#values.get(token)!;
    }
    resolveSuccessor(token: FinancialPreparation, request: FinancialPreparationRequest, authority: FinancialPreparationAuthority, now = Date.now()): T {
        if (!canPlanAhead(token, request.sourceSlot, now))
            unavailable("Invalid successor preparation");
        return this.resolve(token, { ...request, sourceSlot: token.sourceSlot }, authority, now);
    }
    issue(request: FinancialPreparationRequest, authority: FinancialPreparationAuthority, bank: {
        firstSlot: number;
        blockhash: string;
    }, value: T, maxAgeMs: number, now = Date.now(), planning?: FinancialPreparation["planning"]): FinancialPreparation {
        if (!integer(now) || !integer(request.sourceSlot) || request.sourceSlot < 1 ||
            !integer(request.observedAtMs) || request.observedAtMs > now ||
            !integer(maxAgeMs) || maxAgeMs < 1 || maxAgeMs > 60000 ||
            !/^[a-f0-9]{32}$/.test(request.generation) ||
            !integer(bank.firstSlot) || bank.firstSlot < request.sourceSlot || bank.firstSlot - request.sourceSlot > 32 ||
            !bank.blockhash || !authority.owner || !authority.reserve || authority.owner === authority.reserve ||
            !authority.activation || !/^[a-f0-9]{64}$/.test(authority.policySha256) ||
            !(request.route === "sol-eurc" && request.marketId === undefined || request.route === "reference-markets" &&
                Number.isSafeInteger(request.marketId) && request.marketId! > 0))
            unavailable("Invalid financial preparation scope");
        const expiresAtMs = Math.min(request.observedAtMs + maxAgeMs, now + 1500);
        if (expiresAtMs <= now)
            unavailable("Financial preparation expired during refresh");
        if (this.#generation !== request.generation) {
            this.#current.clear();
            this.#generation = request.generation;
        }
        const key = scopeKey(request);
        if (!this.#current.has(key) && this.#current.size >= 10) {
            for (const [market, current] of this.#current)
                if (now > current.expiresAtMs)
                    this.#current.delete(market);
            if (this.#current.size >= 10)
                unavailable("Financial preparation market bound exceeded");
        }
        const token: FinancialPreparation = Object.freeze({ schema: 1, id: randomUUID(), ...authority, ...(planning && { planning: structuredClone(planning) }),
            generation: request.generation, route: request.route, ...(request.marketId !== undefined ? { marketId: request.marketId } : {}),
            sourceSlot: request.sourceSlot, firstSlot: bank.firstSlot, blockhash: bank.blockhash, createdAtMs: now, expiresAtMs });
        this.#current.set(key, token);
        this.#values.set(token, value);
        return token;
    }
}
