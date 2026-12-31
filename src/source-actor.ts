import { ownedAddresses, readPortfolio } from "./live-valuation.ts";
import { scopeMints } from "./market-registry.ts";
import type { CaptureRow } from "./shadow-state.ts";
export function sourceActorProfile(input: {
    owner: string;
    reserve: string;
    minimumFreeLamports: string;
}) {
    const mints = scopeMints("reference-markets");
    const addresses = Object.freeze(ownedAddresses(input.owner, input.reserve, mints));
    if (new Set(addresses).size !== mints.length + 3 || !/^(0|[1-9][0-9]{0,19})$/.test(input.minimumFreeLamports))
        throw Error("Invalid source actor scope");
    return Object.freeze({ ...input, mints, addresses });
}
export function actorAdmission(actor: ReturnType<typeof sourceActorProfile>, rows: Readonly<Record<string, CaptureRow | null>>) {
    if (actor.addresses.some(key => !Object.hasOwn(rows, key)))
        return "NeedsAccounts";
    const accounts = actor.addresses.map(key => rows[key]);
    if (accounts[0] === null || accounts.slice(2).some(a => a === null))
        return "ActorNotReady";
    try {
        const portfolio = readPortfolio(accounts.map(a => a && { ...a, lamports: Number(a.lamports) }), actor.owner, actor.reserve, false, actor.mints);
        if (portfolio.payer < BigInt(actor.minimumFreeLamports) ||
            Object.values(portfolio.inventory).some(n => n !== 0n))
            return "ActorNotReady";
        return "Ready";
    }
    catch {
        return "InvalidActorAccounts";
    }
}
