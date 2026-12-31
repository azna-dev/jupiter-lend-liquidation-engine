export function cleanupMinimum(units: bigint, decimals: number, lowerMicroUsd: bigint, usdcUpperMicroUsd: bigint) {
    if (![6, 8, 9].includes(decimals) || units < 0n || lowerMicroUsd <= 0n || usdcUpperMicroUsd <= 0n)
        throw Error("Invalid cleanup valuation");
    if (!units)
        return 0n;
    const scale = 10n ** BigInt(decimals);
    const value = units * lowerMicroUsd;
    const divisor = scale * usdcUpperMicroUsd;
    const proportional = (value * 997000n + divisor - 1n) / divisor;
    const capped = ((value - 20000n * scale) * 1000000n + divisor - 1n) / divisor;
    return proportional > capped ? proportional : capped;
}
