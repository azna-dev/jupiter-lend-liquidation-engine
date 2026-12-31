import { createHash } from "node:crypto";
export type BidRoute = "rpc" | "sender-swqos";
type Arm = "A" | "B" | "C";
export type QualifiedAction = {
    arm: Arm;
    route: BidRoute;
    priority: number;
    tip: number;
};
export type BidPolicy = Readonly<{
    version: string;
    trial: string;
    seed: string;
    trainingCutoffMs: number;
    expiresMs: number;
    lowPriorityHypothesis: number;
    highPriorityHypothesis: number;
    maxPriority: number;
    maxTip: number;
    challengerWeight: number;
    trainingEpisodes: number;
}>;
export type BidFeatures = {
    episode: string;
    fingerprint: string;
    deployment: string;
    market: string;
    principal: string;
    slot: number;
    observedAtMs: number;
    nowMs: number;
    stateAgeLimitMs: number;
    contextualPriority: number;
    marginLamports: bigint;
    spendableLamports: bigint;
    budgetLamports: bigint;
    explorationLamports: bigint;
    maxPriority: number;
    maxTip: number;
    senderQualified: boolean;
    stateValid: boolean;
    halted: boolean;
    unresolved: boolean;
    mode: "control" | "shadow-learning";
};
const validUnits = (value: number) => Number.isSafeInteger(value) && value >= 0;
const baseFee = 5000;
export function qualifiedRpcBid(contextualPriorityLamports: bigint, maxPriorityLamports: number): QualifiedAction {
    if (!validUnits(maxPriorityLamports) || contextualPriorityLamports < 0n || contextualPriorityLamports > BigInt(maxPriorityLamports))
        throw Error("Market bid exceeds authorized absolute priority cap");
    return { arm: "A", route: "rpc", priority: Number(contextualPriorityLamports), tip: 0 };
}
export function loadBidPolicy(value: unknown): BidPolicy | null {
    if (!value || typeof value !== "object")
        return null;
    const p = value as BidPolicy;
    if (p.version !== "bid-v1" || !p.trial || !p.seed || p.seed.length < 8 ||
        ![p.trainingCutoffMs, p.expiresMs, p.lowPriorityHypothesis, p.highPriorityHypothesis, p.maxPriority, p.maxTip, p.trainingEpisodes].every(validUnits) ||
        p.expiresMs <= p.trainingCutoffMs || p.maxPriority > 50000 || p.maxTip > 5000 ||
        p.lowPriorityHypothesis > p.highPriorityHypothesis || p.highPriorityHypothesis > p.maxPriority ||
        !(p.challengerWeight > 0 && p.challengerWeight <= .2))
        return null;
    return Object.freeze({ ...p });
}
export const bidHash = (text: string) => createHash("sha256").update(text).digest("hex");
type Evaluation = {
    action: QualifiedAction;
    costLamports: number;
    winAboveFloorLamports: string;
    rejection: string | null;
};
export type Assignment = {
    arm: Arm;
    probability: number;
    draw: number;
    policy: string;
    trial: string;
};
export function scoreBid(c: BidFeatures, model: BidPolicy | null, previous?: Assignment) {
    const rows: Evaluation[] = [];
    const skip = (reason: string) => ({ reason, selected: null, assignment: null, feasible: rows, fallback: false });
    if (!c.episode || !c.fingerprint || !c.deployment || !c.market || !/^[1-9][0-9]*$/.test(c.principal) ||
        ![c.slot, c.nowMs, c.observedAtMs, c.stateAgeLimitMs, c.contextualPriority, c.maxPriority, c.maxTip].every(validUnits) ||
        !c.stateValid || c.slot === 0 || c.nowMs < c.observedAtMs || c.nowMs - c.observedAtMs > c.stateAgeLimitMs)
        return skip("missing or stale candidate state");
    if (c.halted || c.unresolved)
        return skip("financial halt or unresolved intent");
    const fresh = model && c.nowMs < model.expiresMs && model.trainingCutoffMs <= c.observedAtMs;
    const learn = c.mode === "shadow-learning" && fresh;
    const low = learn ? Math.max(c.contextualPriority, model.lowPriorityHypothesis) : c.contextualPriority;
    const actions: QualifiedAction[] = [{ arm: "A", route: "rpc", priority: low, tip: 0 }];
    if (learn) {
        actions.push({ arm: "B", route: "sender-swqos", priority: low, tip: 5000 });
        actions.push({ arm: "C", route: "sender-swqos", priority: Math.max(low, model.highPriorityHypothesis), tip: 5000 });
    }
    for (const action of actions) {
        const bid = BigInt(action.priority) + BigInt(action.tip);
        const cost = bid + BigInt(baseFee);
        let rejection = null;
        if (action.priority > c.maxPriority || action.tip > c.maxTip ||
            (learn && (action.priority > model.maxPriority || action.tip > model.maxTip)))
            rejection = "fee authorization";
        else if (action.tip && (!c.senderQualified || action.priority === 0))
            rejection = "route/version not eligible";
        else if (action.arm === "C" && action.priority === low)
            rejection = "same as B";
        else if (bid > c.marginLamports)
            rejection = "protected net floor";
        else if (cost > c.budgetLamports || cost > c.spendableLamports)
            rejection = "available gross budget or fee float";
        else if (action.arm !== "A" && cost > c.explorationLamports)
            rejection = "exploration reserve";
        rows.push({ action, costLamports: Number(cost), winAboveFloorLamports: (c.marginLamports - bid).toString(), rejection });
    }
    const feasible = rows.filter(r => !r.rejection);
    if (!feasible.some(r => r.action.arm === "A"))
        return skip("baseline infeasible");
    if (previous) {
        const selected = feasible.find(r => r.action.arm === previous.arm);
        if (!selected || (previous.arm !== "A" && (!learn || previous.policy !== model.version || previous.trial !== model.trial)))
            return skip("original assigned arm no longer feasible");
        return { reason: "existing episode", selected: selected.action, assignment: previous, feasible: rows, fallback: !fresh };
    }
    const trial = learn ? model.trial : "control";
    const draw = parseInt(bidHash(JSON.stringify([learn ? model.seed : "control", trial, c.deployment, c.market, c.episode])).slice(0, 12), 16) / 2 ** 48;
    const exploreWeight = learn && feasible.length > 1 ? model.challengerWeight : 0;
    const weights = feasible.map(r => r.action.arm === "A" ? 1 - exploreWeight : exploreWeight / (feasible.length - 1));
    let i = 0, cumulative = weights[0];
    while (i + 1 < weights.length && draw >= cumulative)
        cumulative += weights[++i];
    return { reason: learn ? "stratified episode assignment" : "qualified deterministic control", selected: feasible[i].action,
        assignment: { arm: feasible[i].action.arm, probability: weights[i], draw, policy: fresh ? model.version : "control", trial },
        feasible: rows, fallback: !fresh };
}
export function expectedContribution(probability: readonly number[], netByOutcome: readonly number[]): number | null {
    if (probability.length !== 5 || netByOutcome.length !== 5 || !netByOutcome.every(Number.isFinite) ||
        !probability.every(p => Number.isFinite(p) && p >= 0 && p <= 1) || Math.abs(probability.reduce((a, b) => a + b, 0) - 1) > 1e-9)
        return null;
    return probability.reduce((sum, p, i) => sum + p * netByOutcome[i], 0);
}
export function breakEvenCapture(surplus: number, baseline: QualifiedAction, challenger: QualifiedAction, baselineCapture: number) {
    if (!validUnits(surplus) || surplus <= Math.max(baseline.tip, challenger.tip) ||
        !Number.isFinite(baselineCapture) || baselineCapture < 0 || baselineCapture > 1)
        return null;
    return (baselineCapture * (surplus - baseline.tip) + challenger.priority - baseline.priority) / (surplus - challenger.tip);
}
