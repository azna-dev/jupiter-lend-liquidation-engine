import { createHash } from "node:crypto";
import { getBase58Encoder } from "@solana/kit";
import { borrowPda } from "@jup-ag/lend";
import type { CompetitorSignal } from "./changes.ts";
import type { PaperBudget } from "./paper-budget.ts";
export const vaultProgram = "jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi";
const selector = createHash("sha256")
    .update("global:liquidate")
    .digest()
    .subarray(0, 8);
export function liquidationEffect(logs: string[], vault: number) {
    const stack: {
        program: string;
        vault?: number;
        amounts?: {
            debt: string;
            collateral: string;
        };
    }[] = [];
    for (const line of logs) {
        const call = /^Program (\w+) invoke \[(\d+)\]$/.exec(line);
        if (call) {
            if (+call[2] !== stack.length + 1)
                return null;
            stack.push({ program: call[1] });
            continue;
        }
        const frame = stack.at(-1);
        const end = /^Program (\w+) (success|failed:.*)$/.exec(line);
        if (end) {
            if (!frame || stack.pop()!.program !== end[1])
                return null;
            if (end[2] === "success" &&
                frame.program === vaultProgram &&
                frame.vault === vault &&
                frame.amounts)
                return frame.amounts;
            continue;
        }
        if (frame?.program !== vaultProgram || !line.startsWith("Program data: "))
            continue;
        const data = Buffer.from(line.slice(14), "base64"), disc = data.subarray(0, 8).toString("hex");
        if (data.length === 18 && disc === "a9962e2ab2596253")
            frame.vault = data.readUInt16LE(8);
        if (data.length === 88 && disc === "9a80ca9341e9c349") {
            const collateral = data.readBigUInt64LE(40), debt = data.readBigUInt64LE(48);
            if (collateral > 0n && debt > 0n)
                frame.amounts = { debt: String(debt), collateral: String(collateral) };
        }
    }
    return null;
}
export async function competitorReceipt(budget: PaperBudget, seen: CompetitorSignal) {
    const tx = await budget.rpc("getTransaction", [
        seen.signature,
        {
            encoding: "jsonParsed",
            commitment: "confirmed",
            maxSupportedTransactionVersion: 1,
        },
    ]);
    if (!tx ||
        tx.slot !== seen.slot ||
        !tx.meta || !Object.hasOwn(tx.meta, "err") ||
        tx.transaction.signatures[0] !== seen.signature)
        return null;
    const state = borrowPda.getVaultState(seen.vault, "main").toBase58();
    const groups = [
        tx.transaction.message.instructions,
        ...(tx.meta.innerInstructions ?? []).map((group: {
            instructions: unknown[];
        }) => group.instructions),
    ];
    const instructionMatched = groups
        .flat()
        .some((ix) => ix.programId === vaultProgram &&
        ix.accounts?.includes(state) &&
        typeof ix.data === "string" &&
        Buffer.from(getBase58Encoder().encode(ix.data))
            .subarray(0, 8)
            .equals(selector));
    const filled = instructionMatched && tx.meta.err === null ? liquidationEffect(tx.meta.logMessages ?? [], seen.vault) : null;
    return { instructionMatched, failed: tx.meta.err !== null, feeLamports: Number.isSafeInteger(tx.meta.fee) ? tx.meta.fee : null,
        filled, verified: filled !== null };
}
export async function confirmCompetitor(budget: PaperBudget, seen: CompetitorSignal) {
    return (await competitorReceipt(budget, seen))?.verified === true;
}
export class OpportunityEpisodes {
    private open = new Map<number, {
        id: string;
        start: number;
        last: number;
    }>();
    opened = 0;
    observe(vault: number, at: number, eligible: boolean, reason: string) {
        const active = this.open.get(vault);
        if (eligible) {
            if (active) {
                active.last = at;
                return {
                    opportunityId: active.id,
                    observedSpanMs: at - active.start,
                    closure: null,
                };
            }
            const id = vault + "-" + at;
            this.open.set(vault, { id, start: at, last: at });
            this.opened++;
            return { opportunityId: id, observedSpanMs: 0, closure: null };
        }
        if (!active)
            return null;
        this.open.delete(vault);
        return {
            opportunityId: active.id,
            observedSpanMs: active.last - active.start,
            closure: reason,
        };
    }
    unresolved() {
        return [...this.open.values()].map((x) => ({
            opportunityId: x.id,
            observedSpanMs: x.last - x.start,
            closure: "right-censored at session end",
        }));
    }
}
