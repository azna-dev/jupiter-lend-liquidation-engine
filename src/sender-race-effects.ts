import { createHash } from "node:crypto";
type Inner = {
    programIdIndex?: number;
    programId?: string;
    accounts?: (string | number)[];
    parsed?: unknown;
    data?: string;
    stackHeight?: number;
};
type Result = {
    innerInstructions: {
        index: number;
        instructions: Inner[];
    }[];
    accounts: ({
        owner: string;
        executable: boolean;
        lamports: number;
        data: [
            string,
            string
        ];
    } | null)[];
};
export function raceEffectDigest(sim: Result, keys: readonly string[], economicCount: number, hasDelivery: boolean, tipLamports = 6000) {
    const offset = hasDelivery ? 1 : 0;
    const key = (i: number) => {
        if (!Number.isSafeInteger(i) || !keys[i])
            throw Error("Missing simulation account");
        return keys[i];
    };
    const calls = sim.innerInstructions.flatMap(group => {
        const index = group.index - offset;
        if (!Number.isSafeInteger(index))
            throw Error("Invalid inner instruction index");
        if (index < 0 || index >= economicCount) {
            if (group.instructions.length)
                throw Error("Unexpected delivery CPI");
            return [];
        }
        return group.instructions.map(ix => {
            const program = ix.programId ?? key(ix.programIdIndex!);
            if (!keys.includes(program))
                throw Error("Unrecognized simulated program");
            if (ix.parsed !== undefined)
                return [index, program, ix.parsed, ix.stackHeight ?? null];
            if (!Array.isArray(ix.accounts) || typeof ix.data !== "string")
                throw Error("Incomplete simulated instruction");
            const accounts = ix.accounts.map(k => typeof k === "string" && keys.includes(k) ? k : key(Number(k)));
            return [index, program, accounts, ix.data, ix.stackHeight ?? null];
        });
    });
    if (!sim.accounts.length)
        throw Error("Missing simulated portfolio");
    const accounts = sim.accounts.map((a, i) => {
        if (a === null && i === 1)
            return null;
        if (!a || typeof a.owner !== "string" || typeof a.executable !== "boolean" || !Number.isSafeInteger(a.lamports) ||
            a.lamports < 0 || a.data?.[1] !== "base64")
            throw Error("Incomplete simulated portfolio");
        const lamports = a.lamports + (i === 0 && hasDelivery ? tipLamports : 0);
        if (!Number.isSafeInteger(lamports))
            throw Error("Imprecise payer balance");
        return [a.owner, a.executable, lamports, a.data[0]];
    });
    return createHash("sha256").update(JSON.stringify([calls, accounts])).digest("hex");
}
