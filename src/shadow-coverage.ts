export type CoverageGap = "startup" | "decisionExpired" | "dependencyChanged" | "deploymentCheck" | "subscriptionGap" | "oracleValidation" | "workerTimeout" | "providerThrottled" | "accountCapture" | "validationUnavailable" | "bankClockMismatch" | "minimumContextSlotUnavailable";
export function validationGap(error: string, captureStage: boolean): CoverageGap {
    if (/429|throttl|rate limit/i.test(error))
        return "providerThrottled";
    if (/confirmed clock differs from capture/i.test(error))
        return "bankClockMismatch";
    if (/-32016|minimum context slot/i.test(error))
        return "minimumContextSlotUnavailable";
    if (/oracle|feed|stale source/i.test(error))
        return "oracleValidation";
    if (!captureStage && /timeout|deadline|timed out/i.test(error))
        return "workerTimeout";
    return captureStage ? "accountCapture" : "validationUnavailable";
}
export function triggerGap(causes: string[]): CoverageGap {
    if (causes.includes("deployment"))
        return "deploymentCheck";
    if (causes.some(c => /gap|WSS|out-of-order/i.test(c)))
        return "subscriptionGap";
    return "dependencyChanged";
}
export class MarketCoverage {
    private at: number;
    private until = 0;
    private reason: CoverageGap = "startup";
    private healthy = 0;
    private gaps: Partial<Record<CoverageGap, number>> = {};
    constructor(start: number) { this.at = start; }
    private segment(now: number) {
        const end = Math.max(this.at, now);
        const verified = Math.max(0, Math.min(end, this.until) - this.at);
        return { end, verified, gap: end - this.at - verified };
    }
    private advance(now: number) {
        const { end, verified, gap } = this.segment(now);
        this.healthy += verified;
        if (gap)
            this.gaps[this.reason] = (this.gaps[this.reason] ?? 0) + gap;
        this.at = end;
    }
    invalidate(now: number, reason: CoverageGap) {
        this.advance(now);
        this.until = 0;
        this.reason = reason;
    }
    certify(now: number, until: number) {
        this.advance(now);
        this.until = until;
        this.reason = "decisionExpired";
    }
    snapshot(now: number) {
        const { verified, gap } = this.segment(now);
        const unavailableMsByCause = { ...this.gaps };
        if (gap)
            unavailableMsByCause[this.reason] = (unavailableMsByCause[this.reason] ?? 0) + gap;
        return { healthyMs: this.healthy + verified, unavailableMsByCause };
    }
}
