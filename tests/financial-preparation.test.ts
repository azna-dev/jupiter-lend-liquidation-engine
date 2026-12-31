import test from "node:test";
import assert from "node:assert/strict";
import { FinancialPreparationCache, FinancialPreparationUnavailable, canPlanAhead, canRequestReplacement, type FinancialPreparationRequest } from "../src/financial-preparation.ts";
const authority = { owner: "owner", reserve: "reserve", activation: "activation", policySha256: "a".repeat(64) };
const request: FinancialPreparationRequest = { route: "reference-markets", marketId: 1, sourceSlot: 100, observedAtMs: 1000, generation: "b".repeat(32) };
const bank = { firstSlot: 101, blockhash: "confirmed-blockhash" };
const reject = (fn: () => unknown) => assert.throws(fn, FinancialPreparationUnavailable);
test("a fifth update permits one new confirmation and never makes the old plan spendable", () => {
    const cache = new FinancialPreparationCache<number>();
    const issued = cache.issue(request, authority, bank, 1, 1500, 1100);
    const token = { ...issued, planning: { marks: { slot: 105 } } } as typeof issued;
    assert(canPlanAhead(token, 105, 1200));
    assert(!canPlanAhead(token, 106, 1200));
    assert(canRequestReplacement(token, 106, false, 1200));
    assert(!canRequestReplacement(token, 105, false, 1200));
    assert(!canRequestReplacement(token, 106, true, 1200));
    assert(!canRequestReplacement(token, 106, false, 2501));
    assert(!canRequestReplacement(token, 133, false, 1200));
    assert(!canRequestReplacement(issued, 106, false, 1200));
    const current = { ...request, sourceSlot: 106, observedAtMs: 1200 };
    assert.equal(cache.lookup(current, authority, 1200), undefined);
    reject(() => cache.resolveSuccessor(issued, current, authority, 1200));
    const next = cache.issue(current, authority, { ...bank, firstSlot: 106 }, 2, 1500, 1210);
    assert.notEqual(next.id, issued.id);
    assert.equal(cache.resolve(next, current, authority, 1210), 2);
    reject(() => cache.resolve(issued, request, authority, 1210));
});
test("financial preparation keeps original expiry and exact owner-issued identity", () => {
    const cache = new FinancialPreparationCache<object>(), value = { secretInternalContext: true };
    const token = cache.issue(request, authority, bank, value, 1500, 1100);
    assert.equal(token.expiresAtMs, 2500);
    assert.equal(cache.lookup(request, authority, 1101), token);
    assert.equal(cache.resolve(token, { ...request, sourceSlot: 101, observedAtMs: 1200 }, authority, 1200), value);
    assert.equal(cache.resolve(token, request, authority, 2500), value);
    assert.equal(cache.lookup(request, authority, 2501), undefined);
    reject(() => cache.resolve(token, request, authority, 2501));
    reject(() => cache.resolve({ ...token }, request, authority, 1200));
    assert.throws(() => Object.assign(token, { expiresAtMs: 9999 }), TypeError);
    assert(!Object.hasOwn(token, "secretInternalContext"));
});
test("financial preparation rejects wrong actor, reserve, policy, activation, market or source", () => {
    const cache = new FinancialPreparationCache<object>(), token = cache.issue(request, authority, bank, {}, 1500, 1100);
    for (const field of ["owner", "reserve", "policySha256", "activation"] as const)
        reject(() => cache.resolve(token, request, { ...authority, [field]: "changed" }, 1200));
    for (const bad of [{ marketId: 3 }, { generation: "c".repeat(32) }, { sourceSlot: 99 }, { sourceSlot: 102 },
        { sourceSlot: 100.5 }, { observedAtMs: 1300 }, { route: "sol-eurc" as const, marketId: undefined }])
        reject(() => cache.resolve(token, { ...request, ...bad }, authority, 1200));
    reject(() => cache.resolve(token, request, authority, 1099));
});
test("replacement, generation change and clear retire prior financial tokens", () => {
    const cache = new FinancialPreparationCache<number>();
    const first = cache.issue(request, authority, bank, 1, 1500, 1100);
    const second = cache.issue(request, authority, bank, 2, 1500, 1150);
    reject(() => cache.resolve(first, request, authority, 1200));
    assert.equal(cache.resolve(second, request, authority, 1200), 2);
    const other = { ...request, marketId: 3 };
    const separate = cache.issue(other, authority, bank, 3, 1500, 1150);
    assert.equal(cache.resolve(second, request, authority, 1200), 2);
    assert.equal(cache.resolve(separate, other, authority, 1200), 3);
    const changed = { ...request, generation: "c".repeat(32) };
    cache.issue(changed, authority, bank, 4, 1500, 1200);
    assert.equal(cache.size, 1);
    reject(() => cache.resolve(second, request, authority, 1200));
    reject(() => cache.resolve(separate, other, authority, 1200));
    cache.clear();
    assert.equal(cache.size, 0);
    assert.equal(cache.lookup(changed, authority, 1200), undefined);
});
test("financial preparation storage is bounded and invalid input cannot mint a token", () => {
    const cache = new FinancialPreparationCache<number>();
    for (let id = 1; id <= 10; id++)
        cache.issue({ ...request, marketId: id }, authority, bank, id, 1500, 1100);
    assert.equal(cache.size, 10);
    reject(() => cache.issue({ ...request, marketId: 11 }, authority, bank, 11, 1500, 1100));
    const fresh = { ...request, marketId: 11, observedAtMs: 2500 };
    reject(() => cache.issue(fresh, authority, bank, 11, 1500, 2500));
    const admitted = cache.issue(fresh, authority, bank, 11, 1500, 2501);
    assert.equal(cache.resolve(admitted, fresh, authority, 2501), 11);
    assert.equal(cache.size, 1);
    for (const bad of [{ generation: "" }, { sourceSlot: 0 }, { sourceSlot: 102 }, { observedAtMs: 1200 },
        { marketId: 0 }, { marketId: NaN }, { route: "invalid" as "reference-markets" }])
        reject(() => new FinancialPreparationCache().issue({ ...request, ...bad }, authority, bank, {}, 1500, 1100));
    reject(() => cache.issue(request, authority, { ...bank, firstSlot: 133 }, 0, 1500, 1100));
    reject(() => new FinancialPreparationCache().issue(request, authority, bank, {}, 1, 1100));
    const long = new FinancialPreparationCache().issue(request, authority, bank, {}, 60000, 1100);
    assert.equal(long.expiresAtMs, 2600);
});
