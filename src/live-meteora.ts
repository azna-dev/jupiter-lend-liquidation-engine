import { releaseDigest } from "./release-digests.ts";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { FixtureManifest, SnapshotAccount } from "./fixture-bank.ts";
import { gunzipSync } from "node:zlib";
import { PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { boundedVenueSwap, DLMM, MANIFEST, venueDependencies, venueTemplate, type VenuePool } from "./repayment-venues.ts";
import { usdgMint, marketTokenProgram } from "./market-token.ts";
import { quoteFixedLeg } from "./eurc-pools.ts";
import { repaymentPath } from "./market-repayment.ts";
import { mints, boundedSwap, fixedPoolKeys, type Capture } from "./eurc-pool-wire.ts";
import type { VenueExecutable } from "./venue-simulation.ts";
import type { CompositePolicy } from "./composite-policy.ts";
import type { buildMarketRepayment } from "./market-repayment.ts";
export const liveDlmmPool: VenuePool = { address: "BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y", program: DLMM, mintA: mints[0], mintB: mints[1] };
export const dlmmPin = { id: DLMM, dataAddress: "HZcJwcJ2njPDxZtpPoKnF8v2w9QAx2rS7TdJPSRkbEhu", deployedAtSlot: "423977638", elfHash: "d296c6771cec945601027613ca637c1be6721044c5859009d41c453477844c1f" };
const tokenPin = { id: String(TOKEN_PROGRAM_ID), dataAddress: "3gvYRKWyXRR9xKWe1ZjPhLY5ZJRN7KDB4rFZFGoJfFk2", deployedAtSlot: "419472000", elfHash: "8190d3f7ceb6cb7a7a8d8924bff89f9f611e15ce1f806f2b6237f3311a98f697" };
export const manifestPin = { id: MANIFEST, dataAddress: "G92J4ZFggKZ9LbsQ2zBpajRvRto7ed7uRuJJqWsX4BhJ", deployedAtSlot: "468598282", elfHash: "ca1299a13394a7bcc4639b2a4c45333ab57181f273fedbf5831373287315bd27" };
const extendedPin = { id: String(marketTokenProgram(usdgMint)), dataAddress: "DoU57AYuPFu2QU514RktNPG22QhApEjnKxnBcu4BHDTY", deployedAtSlot: "460497271", elfHash: "15a2e615a42e20f31714bbaaee43002ae6f1cda2e8d7118243117ab3c1342e2d" };
export const livePools: VenuePool[] = [liveDlmmPool,
    { address: "6JGgx6FhxU7ZTzELnrJRK3ie4ga5VW5VSJQ5D9E6Nvy7", program: MANIFEST, mintA: mints[0], mintB: mints[1] },
    { address: "EXMcKF76kmBUH8xZ5fi1jv3ezh3eVQCeL4rQbpjCRxvF", program: MANIFEST, mintA: usdgMint, mintB: mints[1] }];
export const alternativeProgram = (id: string) => id === DLMM || id === MANIFEST;
const pins = [dlmmPin, manifestPin, tokenPin, extendedPin];
const scope = JSON.parse(readFileSync(new URL("../config/meteora-repayment.json", import.meta.url), "utf8"));
if (scope.schema !== 1 || scope.pool !== liveDlmmPool.address || scope.markets.join() !== "1,6")
    throw Error("Unexpected Meteora scope");
export const liveMeteoraWatchKeys: readonly string[] = Object.freeze([...scope.accounts, ...scope.sealedPrograms]);
if ([...scope.sealedPrograms].sort().join() !== pins.map(p => p.id).sort().join())
    throw Error("Invalid immutable repayment program scope");
const binaries = new Map<string, VenueExecutable>();
export function liveMeteoraEnabled(id: number, slot = Infinity) {
    return slot >= 477264731 && (id === 1 || id === 6);
}
export function livePoolKeys(pool: VenuePool, data: Buffer, owner: PublicKey, input: string) {
    const direction = input === pool.mintA;
    if (!direction && input !== pool.mintB)
        throw Error("Invalid repayment input");
    return [pool.address, pool.program, ...[pool.mintA, pool.mintB].map(m => String(marketTokenProgram(m))),
        ...venueDependencies(pool, data, owner, direction)];
}
function executable(id: string) {
    const retained = binaries.get(id);
    if (retained)
        return retained;
    const pin = pins.find(p => p.id === id);
    if (!pin)
        throw Error("Unqualified venue program");
    const elf = gunzipSync(readFileSync(new URL("../reports/venue-programs/" + id + ".elf.gz", import.meta.url)));
    const binary = { ...pin, elf };
    binaries.set(id, binary);
    return binary;
}
export function liveVenueKernel() {
    const raw = readFileSync(new URL("../config/repayment-deployment-headers.json", import.meta.url));
    if (createHash("sha256").update(raw).digest("hex") !== releaseDigest("venueHeaders"))
        throw Error("Changed deployment headers");
    const captured = JSON.parse(raw.toString());
    const rows: SnapshotAccount[] = [], programs: FixtureManifest["programs"] = [], data = new Map<string, Buffer>();
    for (const pin of [dlmmPin, manifestPin]) {
        const desc = captured.rows[pin.id], header = captured.rows[pin.dataAddress];
        const bytes = Buffer.from(header.data[0], "base64"), elf = executable(pin.id).elf;
        const pointer = Buffer.from(desc.data[0], "base64"), loader = "BPFLoaderUpgradeab1e11111111111111111111111";
        if (!desc.executable || header.executable || desc.owner !== loader || header.owner !== loader ||
            pointer.length !== 36 || pointer.readUInt32LE() !== 2 || String(new PublicKey(pointer.subarray(4))) !== pin.dataAddress ||
            bytes.length !== 45 || bytes.readUInt32LE() !== 3 || String(bytes.readBigUInt64LE(4)) !== pin.deployedAtSlot ||
            createHash("sha256").update(elf).digest("hex") !== pin.elfHash)
            throw Error("Unverified venue deployment material");
        const authority = bytes[12] === 1 ? String(new PublicKey(bytes.subarray(13, 45))) : null;
        programs.push({ address: pin.id, programdata: pin.dataAddress, deploymentSlot: pin.deployedAtSlot, elfHash: pin.elfHash, loader, authority });
        for (const [address, row, body] of [[pin.id, desc, pointer], [pin.dataAddress, header, Buffer.concat([bytes, elf])]] as const) {
            data.set(address, body);
            rows.push({ address, exists: true, slot: captured.slot, owner: loader, executable: row.executable, lamports: String(row.lamports) });
        }
    }
    return { rows, programs, data };
}
type Repayment = ReturnType<typeof buildMarketRepayment>;
type Swap = Repayment["swaps"][number];
export async function liveMeteoraAlternative(bank: Capture, owner: PublicKey, original: Repayment, policy: CompositePolicy, selectedPrograms?: readonly string[]) {
    const debt = original.swaps.length === 2 ? usdgMint : mints[1];
    const path = repaymentPath(mints[0], debt);
    if (!liveMeteoraEnabled(debt === usdgMint ? 6 : 1, bank.slot) || path.length !== original.swaps.length ||
        path.some((leg, i) => String(original.swaps[i].instruction.keys[4]?.pubkey) !== leg.pool))
        return;
    const { venueSimulation } = await import("./venue-simulation.ts");
    const swaps = [...original.swaps];
    for (let i = swaps.length - 1; i >= 0; i--) {
        const leg = path[i], source = leg.aToB ? leg.mintA : leg.mintB, destination = leg.aToB ? leg.mintB : leg.mintA;
        const out = i === 0 && swaps.length === 2 ? original.protectedUsdc + swaps[1].quote.tokenMaxIn : original.swaps[i].quote.tokenOut;
        let best: Swap = original.swaps[i];
        if (out !== best.quote.tokenOut) {
            const quote = quoteFixedLeg(bank, owner, leg, out, 3);
            const keys = fixedPoolKeys(leg.pool, leg.mintA, leg.mintB, leg.aToB, bank.accounts[leg.pool]!, owner);
            best = { instruction: boundedSwap(keys, leg.aToB, false, out, quote.tokenMaxIn), quote: { tokenOut: out, tokenMaxIn: quote.tokenMaxIn } };
        }
        for (const pool of livePools) {
            if (selectedPrograms && selectedPrograms[i] !== pool.program)
                continue;
            if (!bank.accounts[pool.address] || ![pool.mintA, pool.mintB].includes(source) || ![pool.mintA, pool.mintB].includes(destination))
                continue;
            try {
                const programs = [...new Set([pool.program, String(marketTokenProgram(source)), String(marketTokenProgram(destination))])];
                const engine = venueSimulation(bank, programs.map(executable), owner, new Set([source, destination]), policy, [pool.program]);
                const template = venueTemplate(bank, pool, owner, source), ceiling = best.quote.tokenMaxIn;
                const effects = engine.evaluate([{ template, out, maxIn: ceiling }], new Map([[source, ceiling]]));
                const spent = -(effects.delta.get(source) ?? 0n), received = effects.delta.get(destination) ?? 0n;
                const maximum = (spent * 10003n + 9999n) / 10000n;
                if (spent <= 0n || maximum >= ceiling || received < out || (pool.program === DLMM && received !== out) ||
                    effects.nativeCost !== 5000n + BigInt(policy.priorityFeeLamports))
                    continue;
                best = { instruction: boundedVenueSwap(template, out, maximum), quote: { tokenOut: out, tokenMaxIn: maximum } };
            }
            catch { }
        }
        swaps[i] = best;
    }
    if (swaps[0].quote.tokenMaxIn >= original.maximumCollateralIn || !swaps.some(s => alternativeProgram(String(s.instruction.programId))))
        return;
    return { ...original, maximumCollateralIn: swaps[0].quote.tokenMaxIn, swaps };
}
