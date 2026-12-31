export function ceilRatio(n: bigint, d: bigint) {
    if (n < 0n || d <= 0n)
        throw Error("Invalid ratio");
    return (n + d - 1n) / d;
}
export type Trial = {
    principal: bigint;
    spent: bigint;
    collateral: bigint;
    input: bigint;
    output: bigint;
    feeBps: bigint;
    surplus: bigint;
    network: bigint;
    tip: bigint;
    debtDust: bigint;
};
export function simulate(t: Trial) {
    if (Object.values(t).some((v) => v < 0n) ||
        t.principal === 0n ||
        t.principal >= 2n ** 64n - 1n ||
        t.spent > t.principal ||
        !t.input ||
        !t.surplus ||
        t.feeBps > 10000n)
        throw Error("Invalid candidate");
    const fee = ceilRatio(t.principal * t.feeBps, 10000n);
    const failure = t.debtDust
        ? "nonzero debt inventory"
        : t.input > t.collateral
            ? "insufficient collateral"
            : t.output < t.spent + fee + t.surplus
                ? "profit transfer cannot settle"
                : null;
    return {
        model: "balance-fixture",
        reason: failure,
        success: !failure,
        reserve: failure ? 0n : t.surplus,
        residualDebt: failure ? 0n : t.output - t.spent - fee - t.surplus,
        residualCollateral: failure ? 0n : t.collateral - t.input,
        lamportCost: t.network + (failure ? 0n : t.tip),
    };
}
export const fixture: Trial = {
    principal: 1000000n,
    spent: 1000000n,
    collateral: 11000n,
    input: 11000n,
    output: 1050000n,
    feeBps: 5n,
    surplus: 25000n,
    network: 5000n,
    tip: 5000n,
    debtDust: 0n,
};
export const json = (_: string, v: unknown) => typeof v === "bigint" ? String(v) : v;
if (import.meta.main) {
    const i = process.argv.indexOf("--scenario");
    const name = i < 0 ? "profitable-liquidation" : process.argv[i + 1];
    if (!["profitable-liquidation", "insufficient-output"].includes(name))
        throw Error("Unknown sandbox scenario");
    console.log(JSON.stringify(simulate({
        ...fixture,
        output: name === "insufficient-output" ? 1000000n : fixture.output,
    }), json, 2));
}
