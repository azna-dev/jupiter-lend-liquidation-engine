export const shadowStudyPolicies = ["A", "B", "C", "D", "E"] as const;
export const shadowCaptureSelection = "first eligible capture per interval; final interval extends to run stop";
export const researchPrincipalPoints = [
    "300000000", "1129541581", "1773906426", "2484991479", "3424522694", "3553044155", "4027653506",
] as const;
export function captureInterval(now: number, start: number, cadenceEnd: number, limit: number, deadline = cadenceEnd) {
    if (now < start || now >= deadline)
        return null;
    return Math.min(limit - 1, Math.floor(((now - start) * limit) / (cadenceEnd - start)));
}
export function fundingShadowHealthy(report: {
    endedAt: number;
    stopReason?: string | null;
    status: string;
    counts?: {
        assessments: number;
        consecutiveFailures: number;
    };
    marketSummaries?: {
        id: number;
        healthyMs: number;
        lastCovered: boolean;
        until: number;
    }[];
}, now: number) {
    return (report.stopReason === null &&
        report.status !== "UNAVAILABLE" &&
        report.status !== "candidateUnavailable" &&
        now >= report.endedAt &&
        now - report.endedAt < 90000 &&
        (report.counts?.assessments ?? 0) > 0 &&
        report.counts?.consecutiveFailures === 0 &&
        report.marketSummaries?.some((m) => m.id === 3 && m.healthyMs > 0 && m.lastCovered && m.until >= now) === true);
}
