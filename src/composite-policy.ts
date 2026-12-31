import { readFileSync } from "node:fs";
const ranges = {
    principalCapMicroUsd: [1, 5000000000],
    minNetMicroUsd: [500000, 5000000000],
    collateralHaircutBps: [1, 9999],
    slippageBps: [0, 30],
    valuationMarginBps: [500, 10000],
    nativeCostAllowanceLamports: [5000, 2005000],
    sweepAllowanceMicroUsd: [0, 5000000],
    routeAccounts: [1, 64],
    maxAccounts: [1, 64],
    maxWireBytes: [1, 4096],
    maxTrace: [1, 64],
    computeUnitLimit: [1, 1400000],
    computeHeadroomBps: [0, 10000],
    loadedAccountsDataSizeLimit: [1, 67108864],
    priorityFeeLamports: [0, 1000000],
    maxMarkSlotDistance: [0, 150],
    maxStateSlotDistance: [0, 150],
} as const;
export type CompositePolicy = Readonly<Record<keyof typeof ranges, number>>;
export function validatePolicy(raw: unknown): CompositePolicy {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw Error("Invalid composite policy");
    const p = raw as Record<string, number>;
    for (const key of Object.keys(p))
        if (!Object.hasOwn(ranges, key))
            throw Error("Unknown policy field: " + key);
    for (const [key, [low, high]] of Object.entries(ranges)) {
        if (!Number.isSafeInteger(p[key]) || p[key] < low || p[key] > high)
            throw Error("Invalid policy field: " + key);
    }
    if (p.routeAccounts > p.maxAccounts ||
        p.priorityFeeLamports + 5000 > p.nativeCostAllowanceLamports)
        throw Error("Inconsistent account or fee limits");
    return Object.freeze({ ...p }) as CompositePolicy;
}
export function loadCompositePolicy(path = "config/composite-policy.json") {
    return validatePolicy(JSON.parse(readFileSync(path, "utf8")));
}
export function sizingSchedule(policy: CompositePolicy) {
    validatePolicy(policy);
    const raw = JSON.parse(readFileSync("config/sizing.json", "utf8"));
    const caps: unknown = raw.fallbackPrincipalMicroUsd;
    if (!Array.isArray(caps) ||
        caps.length > 7 ||
        !caps.every((n, i) => Number.isSafeInteger(n) &&
            n > 0 &&
            n <= 5000000000 &&
            (!i || n < caps[i - 1])) ||
        !Number.isInteger(raw.fallbackSlippageBps) ||
        raw.fallbackSlippageBps < 0 ||
        raw.fallbackSlippageBps > 30)
        throw Error("Invalid bounded sizing policy");
    const schedule = [
        { cap: policy.principalCapMicroUsd, slippage: policy.slippageBps },
    ];
    for (const n of caps) {
        const cap = Math.min(n, policy.principalCapMicroUsd), slippage = Math.min(raw.fallbackSlippageBps, policy.slippageBps);
        if (schedule.at(-1)!.cap !== cap || schedule.at(-1)!.slippage !== slippage)
            schedule.push({ cap, slippage });
    }
    return schedule;
}
