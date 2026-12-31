import { getBase58Encoder } from "@solana/kit";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
export type InnerGroup = {
    index: number;
    instructions: {
        programIdIndex: number;
        accounts: readonly number[];
        data: string;
    }[];
};
export type FlowInputs = {
    keys: readonly string[];
    debt: string;
    collateral: string;
    principal: bigint;
    fee: bigint;
    fixedInput: bigint;
    stages: {
        borrow: number;
        liquidate: number;
        swap: number;
        repay: number;
    };
};
export function tokenTransferTrace(groups: InnerGroup[], keys: readonly string[]) {
    const events: {
        index: number;
        from: string;
        to: string;
        amount: bigint;
    }[] = [];
    for (const { index, instructions } of groups) {
        for (const ix of instructions) {
            if (keys[ix.programIdIndex] !== String(TOKEN_PROGRAM_ID))
                continue;
            const bytes = Buffer.from(getBase58Encoder().encode(ix.data));
            if (bytes[0] !== 3 && bytes[0] !== 12)
                continue;
            const checked = bytes[0] === 12;
            if (bytes.length !== (checked ? 10 : 9))
                throw Error("Invalid SPL token transfer encoding");
            const from = keys[ix.accounts[0]], to = keys[ix.accounts[checked ? 2 : 1]];
            if (!from || !to || from === to)
                throw Error("Invalid transfer endpoints");
            events.push({ index, from, to, amount: bytes.readBigUInt64LE(1) });
        }
    }
    return events;
}
export function protocolFlows(groups: InnerGroup[], ctx: FlowInputs) {
    const { keys, debt, collateral, stages } = ctx;
    if (new Set(Object.values(stages)).size !== 4)
        throw Error("Invalid protocol stages");
    const events = tokenTransferTrace(groups, keys);
    function sum(index: number, side: "from" | "to", ata: string) {
        return events
            .filter((e) => e.index === index && e[side] === ata)
            .reduce((n, e) => n + e.amount, 0n);
    }
    const borrowed = sum(stages.borrow, "to", debt), repaid = sum(stages.repay, "from", debt), liquidatedDebt = sum(stages.liquidate, "from", debt), seized = sum(stages.liquidate, "to", collateral), sold = sum(stages.swap, "from", collateral), output = sum(stages.swap, "to", debt);
    if (borrowed !== ctx.principal ||
        repaid !== borrowed + ctx.fee ||
        liquidatedDebt <= 0n ||
        liquidatedDebt > borrowed ||
        seized < sold ||
        sold !== ctx.fixedInput ||
        output <= 0n)
        throw Error("Flash, liquidation or swap transfer trace differs from obligations");
    return {
        borrowed,
        repaid,
        flashFee: repaid - borrowed,
        liquidatedDebt,
        collateralSeized: seized,
        collateralSold: sold,
        swapOutput: output,
    };
}
