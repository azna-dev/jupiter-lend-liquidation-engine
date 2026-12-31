import * as kit from "@solana/kit";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { marketTokenProgram } from "./market-token.ts";
import { associatedTokenAddress as getAssociatedTokenAddressSync } from "./derived-address.ts";
import { compileProtected } from "./composite.ts";
import { loadCompositePolicy } from "./composite-policy.ts";
import { sha256 } from "./lifecycle.ts";
import { liveMints } from "./live-valuation.ts";
import { scopeMints, type MarketScope } from "./market-registry.ts";
export type SetupContext = {
    owner: string;
    reserve: string;
    scope?: MarketScope;
};
export type SetupLifetime = {
    blockhash: string;
    lastValidBlockHeight: number;
};
export const setupComputeLimit = (scope?: MarketScope) => scope === "reference-markets" ? 300000 : 150000;
export const setupLoadLimit = 8388608;
export function setupInnerProgram(instruction: {
    programId?: unknown;
    programIdIndex?: unknown;
}, accounts: readonly string[]) {
    const { programId, programIdIndex } = instruction;
    let indexed: string | undefined;
    if (programIdIndex !== undefined) {
        if (typeof programIdIndex !== "number" || !Number.isSafeInteger(programIdIndex) ||
            programIdIndex < 0 || programIdIndex >= accounts.length)
            throw Error("Invalid setup CPI index");
        indexed = accounts[programIdIndex];
    }
    if (programId !== undefined && (typeof programId !== "string" || !accounts.includes(programId) ||
        (indexed !== undefined && indexed !== programId)))
        throw Error("Unbound setup CPI address");
    const resolved = programId ?? indexed;
    if (typeof resolved !== "string")
        throw Error("Missing setup CPI program");
    return resolved;
}
const publicKey = (s: string) => new PublicKey(s);
const setupPolicy = (scope?: MarketScope) => ({
    ...loadCompositePolicy(),
    computeUnitLimit: setupComputeLimit(scope),
    loadedAccountsDataSizeLimit: setupLoadLimit,
    priorityFeeLamports: 0,
    nativeCostAllowanceLamports: 5000,
});
export const setupRoles = (ctx: SetupContext) => [
    ...scopeMints(ctx.scope).map((mint) => ({ owner: ctx.owner, mint })),
    { owner: ctx.reserve, mint: liveMints[1] },
];
export function buildSetupTransaction(ctx: SetupContext, bh: SetupLifetime) {
    const payer = publicKey(ctx.owner);
    const ixs = setupRoles(ctx).map((r) => {
        const owner = publicKey(r.owner), mint = publicKey(r.mint);
        return createAssociatedTokenAccountIdempotentInstruction(payer, getAssociatedTokenAddressSync(mint, owner), owner, mint, marketTokenProgram(mint));
    });
    return compileProtected(ixs, payer, bh, setupPolicy(ctx.scope));
}
export function inspectSetupWire(ctx: SetupContext, bh: SetupLifetime, wire: Uint8Array) {
    const tx = kit.getTransactionDecoder().decode(wire);
    const m = kit.getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    if (m.version !== 1 ||
        m.header.numSignerAccounts !== 1 ||
        m.staticAccounts[0] !== ctx.owner ||
        m.lifetimeToken !== bh.blockhash ||
        m.numInstructions !== setupRoles(ctx).length ||
        new Set(m.staticAccounts).size !== m.staticAccounts.length ||
        !Buffer.from(kit.getTransactionEncoder().encode(tx)).equals(wire))
        throw Error("Invalid setup message");
    const expected = buildSetupTransaction(ctx, bh);
    if (!Buffer.from(expected.tx.messageBytes).equals(Buffer.from(tx.messageBytes)))
        throw Error("Setup wire differs from canonical reconstruction");
    const atas: string[] = [];
    for (const [i, r] of setupRoles(ctx).entries()) {
        const ata = String(getAssociatedTokenAddressSync(publicKey(r.mint), publicKey(r.owner)));
        const h = m.instructionHeaders[i], p = m.instructionPayloads[i];
        if (m.staticAccounts[h.programAccountIndex] !==
            String(ASSOCIATED_TOKEN_PROGRAM_ID) ||
            Buffer.from(p.instructionData).toString("hex") !== "01" ||
            p.instructionAccountIndices
                .map((n) => String(m.staticAccounts[n]))
                .join(",") !==
                [
                    ctx.owner,
                    ata,
                    r.owner,
                    r.mint,
                    String(SystemProgram.programId),
                    String(marketTokenProgram(r.mint)),
                ].join(","))
            throw Error("Unexpected setup instruction or destination");
        atas.push(ata);
    }
    return {
        tx,
        message: m,
        programs: [String(ASSOCIATED_TOKEN_PROGRAM_ID)],
        atas,
        hash: sha256(Uint8Array.from(tx.messageBytes)),
    };
}
