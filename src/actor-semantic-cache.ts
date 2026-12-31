import { PublicKey } from "@solana/web3.js";
import type { FixtureBank } from "./fixture-bank.ts";
import { CLOCK } from "./fixture-bank.ts";
import type { ShadowCapture } from "./shadow-bank.ts";
import type { ResidentViewIdentity } from "./resident-bank.ts";
import type { ActorJob } from "./actor-market-plan.ts";
import { planDigest, routeFor, type termsFor } from "./prepared-opportunity.ts";
import type { eurcPlanTerms } from "./actor-market-plan.ts";
import { sameRow, type CaptureRow } from "./shadow-state.ts";
import { sourceAge } from "./oracle-semantics.ts";
import { referenceMarket } from "./market-registry.ts";
import { ActorNativeViews } from "./actor-native-views.ts";
export type EconomicRoute = {
    terms: ReturnType<typeof termsFor> | ReturnType<typeof eurcPlanTerms>;
    message: ReturnType<typeof routeFor>;
};
type Stamp = {
    lineage: string;
    slot: number;
    bank: string;
    sequence: number;
    scope: string;
    clockContext: string;
    rows: string;
    images: ReadonlyMap<string, CaptureRow | null>;
    expires: number;
};
type Entry = {
    stamp: Stamp;
    route: EconomicRoute;
    identity: string;
    views: ActorNativeViews;
};
const retained = new WeakMap<object, Map<number, Entry>>();
export function actorSemanticStamp(job: ActorJob, view: ResidentViewIdentity, capture: ShadowCapture, market: number, principal: string) {
    if (!job.lineage || !view.bankId || view.sequence === undefined || !view.registry || !job.financial.planning)
        return;
    const rows = job.dependencies.rows;
    if (rows.length > 1024 || rows.length !== Object.keys(capture.rows).length || new Set(rows.map(r => r.address)).size !== rows.length ||
        rows.some(r => !Object.hasOwn(capture.rows, r.address) || r.exists !== (capture.rows[r.address] !== null)))
        return;
    const raw = capture.rows[CLOCK];
    if (!raw)
        return;
    const clock = Buffer.from(raw.data[0], "base64");
    if (clock.length !== 40 || clock.readBigUInt64LE() !== BigInt(capture.slot))
        return;
    const input = job.financial, planning = input.planning!;
    const scope = planDigest([market, principal, job.actor, input.owner, input.reserve, input.activation, input.policySha256,
        input.id, input.blockhash, { ...planning, branchProfile: planning.branchProfile ?? null, tip: planning.tip ?? 0 }, view.generation, view.registry]);
    const images = new Map<string, CaptureRow | null>();
    for (const { address } of rows) {
        if (address === CLOCK)
            continue;
        const a = capture.rows[address];
        images.set(address, a && { ...a, data: [a.data[0], a.data[1]] });
    }
    return { images, lineage: job.lineage, bank: view.bankId, sequence: view.sequence, slot: capture.slot, scope, expires: input.expiresAtMs,
        clockContext: JSON.stringify([raw.owner, raw.executable, raw.lamports, raw.rentEpoch, clock.subarray(8).toString("hex")]),
        rows: JSON.stringify(rows.filter(r => r.address !== CLOCK).map(r => [r.address, r.version, r.exists]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))) };
}
export function consumeActorRoute(bank: FixtureBank, marketId: number, stamp: Stamp | undefined, parent: readonly string[] | null, capture: ShadowCapture, job: ActorJob) {
    const owner = bank.semanticRuntimeOwner, cache = owner && retained.get(owner), entry = cache?.get(marketId);
    cache?.delete(marketId);
    if (!entry || !stamp || !bank.installedView || entry.stamp.scope !== stamp.scope ||
        stamp.lineage !== entry.stamp.lineage || stamp.rows !== entry.stamp.rows || stamp.clockContext !== entry.stamp.clockContext ||
        Date.now() > Math.min(entry.stamp.expires, stamp.expires) || stamp.sequence <= entry.stamp.sequence ||
        stamp.slot <= entry.stamp.slot || parent?.[0] !== String(entry.stamp.slot) || parent[1] !== entry.stamp.bank ||
        entry.identity !== planDigest(entry.route))
        return;
    for (const [key, previous] of entry.stamp.images)
        if (!sameRow(previous, capture.rows[key]))
            return;
    const market = referenceMarket(marketId), planning = job.financial.planning!, now = Date.now();
    if (now < planning.marks.atMs || now - planning.marks.atMs > 60000 ||
        Math.abs(planning.marks.slot - stamp.slot) > planning.policy.maxMarkSlotDistance ||
        stamp.slot - entry.stamp.slot > planning.policy.maxStateSlotDistance)
        return;
    const clock = Buffer.from(capture.rows[CLOCK]!.data[0], "base64");
    const unix = Number(clock.readBigInt64LE(32));
    for (const src of market.sources) {
        const account = capture.rows[src.address];
        if (!account)
            return;
        sourceAge(src, new PublicKey(account.owner), Buffer.from(account.data[0], "base64"), stamp.slot, unix, clock.readBigUInt64LE(16));
    }
    if (!entry.views.refresh(bank))
        return;
    return { route: structuredClone(entry.route), views: entry.views.size, parent: entry.stamp.bank, parentContent: entry.identity };
}
export function retainActorRoute(bank: FixtureBank, market: number, stamp: Stamp | undefined, route: EconomicRoute, views: ActorNativeViews) {
    const owner = bank.semanticRuntimeOwner;
    if (!owner || !stamp || !views.ready || route.terms.branch || Date.now() > stamp.expires)
        return;
    const store = retained.get(owner) ?? new Map<number, Entry>();
    if (!store.has(market) && store.size >= 10) {
        const now = Date.now();
        for (const [id, entry] of store)
            if (now > entry.stamp.expires)
                store.delete(id);
        if (store.size >= 10)
            return;
    }
    store.set(market, { stamp, route: structuredClone(route), identity: planDigest(route), views });
    retained.set(owner, store);
}
