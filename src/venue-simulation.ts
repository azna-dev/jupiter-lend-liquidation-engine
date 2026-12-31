import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { NATIVE_MINT } from "@solana/spl-token";
import * as kit from "@solana/kit";
import { LiteSVM, Clock, FailedTransactionMetadata, type TransactionMetadata } from "litesvm-v1";
import { compileProtected } from "./composite.ts";
import type { CompositePolicy } from "./composite-policy.ts";
import { associatedTokenAddress } from "./derived-address.ts";
import { marketAtaBytes, marketTokenProgram, usdgMint, verifyMarketMint, verifyMarketTokenAccount } from "./market-token.ts";
import { boundedVenueSwap, discoverVenuePools, venueClock, venueTemplate, CLOCK, DLMM, MANIFEST, ORCA, U64_MAX } from "./repayment-venues.ts";
import type { Capture } from "./eurc-pool-wire.ts";
import type { SwapFill, SwapEffects } from "./venue-repayment-plan.ts";
const SYSTEM = "11111111111111111111111111111111";
const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest();
export type VenueExecutable = {
    id: string;
    dataAddress: string;
    deployedAtSlot: string;
    elfHash: string;
    elf: Buffer;
};
function account(vm: LiteSVM, address: string, owner: string, b: Buffer, n: bigint, executable = false) {
    vm.setAccount({ address: kit.address(address), programAddress: kit.address(owner), data: b, space: BigInt(b.length), executable, lamports: kit.lamports(n) });
}
function tokenFixture(vm: LiteSVM, mint: string, signer: PublicKey, amount: bigint) {
    if (amount < 0n || amount > U64_MAX)
        throw Error("Invalid replay inventory");
    const b = Buffer.alloc(marketAtaBytes(mint));
    new PublicKey(mint).toBuffer().copy(b);
    signer.toBuffer().copy(b, 32);
    b.writeBigUInt64LE(amount, 64);
    b[108] = 1;
    const rent = vm.minimumBalanceForRentExemption(BigInt(b.length));
    let lamports = rent;
    if (mint === String(NATIVE_MINT)) {
        b.writeUInt32LE(1, 109);
        b.writeBigUInt64LE(rent, 113);
        lamports += amount;
    }
    if (mint === usdgMint) {
        b[165] = 2;
        let pos = 166;
        for (const [id, len] of [[7, 0], [2, 8], [15, 1]]) {
            b.writeUInt16LE(id, pos);
            b.writeUInt16LE(len, pos + 2);
            pos += 4 + len;
        }
    }
    const owner = String(marketTokenProgram(mint));
    verifyMarketTokenAccount(mint, owner, b);
    account(vm, String(associatedTokenAddress(new PublicKey(mint), signer)), owner, b, lamports);
}
function venueFees(meta: TransactionMetadata, staticKeys: readonly string[], fills: readonly SwapFill[]) {
    const events: {
        program: string;
        b: Buffer;
    }[] = [];
    const stack: string[] = [];
    for (const line of meta.logs()) {
        const enter = /^Program (\w+) invoke \[(\d+)\]$/.exec(line);
        if (enter) {
            stack.length = Number(enter[2]) - 1;
            stack.push(enter[1]);
        }
        else if (line.startsWith("Program data: ") && stack.length)
            events.push({ program: stack.at(-1)!, b: Buffer.from(line.slice(14), "base64") });
        else if (/^Program \w+ success$/.test(line))
            stack.pop();
    }
    for (const group of meta.innerInstructions())
        for (const nested of group) {
            const ix = nested.instruction(), b = Buffer.from(ix.data()), program = staticKeys[ix.programIdIndex()];
            if (b.length >= 16 && b.subarray(0, 8).equals(Buffer.from("e445a52e51cb9a1d", "hex")))
                events.push({ program, b: b.subarray(8) });
        }
    return fills.map(({ template: t }) => {
        const pool = t.pool.address, id = t.pool.program;
        if (id === MANIFEST)
            return { mint: t.sourceMint, amount: 0n, pool };
        const event = events.find(e => e.program === id && e.b.length >= 40 &&
            new PublicKey(e.b.subarray(8, 40)).toBase58() === pool &&
            (id === ORCA ? e.b.subarray(0, 8).equals(sha("event:Traded").subarray(0, 8)) :
                ["516ce3becdd00ac4", "2e7452d7941b544d"].includes(e.b.toString("hex", 0, 8))));
        if (!event)
            throw Error("Swap fee event unavailable " + pool);
        const b = event.b;
        if (id === ORCA && b.length === 121)
            return { mint: t.sourceMint, amount: b.readBigUInt64LE(105) + b.readBigUInt64LE(113), pool };
        if (id === DLMM && b.toString("hex", 0, 8) === "516ce3becdd00ac4")
            return { mint: t.sourceMint, amount: b.readBigUInt64LE(97), pool };
        if (id === DLMM && b.length === 155)
            return { mint: b[154] ? t.pool.mintA : t.pool.mintB, amount: [121, 129, 137, 145].reduce((n, i) => n + b.readBigUInt64LE(i), 0n), pool };
        throw Error("Unreviewed swap fee event layout " + b.length);
    });
}
export function venueSimulation(bank: Capture, programs: readonly VenueExecutable[], signer: PublicKey, mints: ReadonlySet<string>, policy: CompositePolicy, venuePrograms: readonly string[] = [DLMM, MANIFEST, ORCA]) {
    const clock = venueClock(bank), vm = new LiteSVM().withSigverify(false);
    vm.warpToSlot(BigInt(bank.slot));
    vm.setClock(new Clock(BigInt(bank.slot), clock.readBigInt64LE(8), clock.readBigUInt64LE(16), clock.readBigUInt64LE(24), clock.readBigInt64LE(32)));
    const required = new Set([...venuePrograms, ...[...mints].map(m => String(marketTokenProgram(m)))]);
    for (const p of programs) {
        const row = bank.accounts[p.id], descriptor = row ? Buffer.from(row.data[0], "base64") : Buffer.alloc(0);
        if (!row?.executable || row.owner !== loader || descriptor.length !== 36 || descriptor.readUInt32LE() !== 2 ||
            new PublicKey(descriptor.subarray(4)).toBase58() !== p.dataAddress || BigInt(p.deployedAtSlot) > BigInt(bank.slot) ||
            sha(p.elf).toString("hex") !== p.elfHash || p.elf.toString("hex", 0, 4) !== "7f454c46")
            throw Error("Unverified deployment " + p.id);
        vm.addProgramWithLoader(kit.address(p.id), p.elf, kit.address(loader));
        required.delete(p.id);
    }
    if (required.size)
        throw Error("Missing venue or token executable");
    for (const [address, r] of Object.entries(bank.accounts)) {
        if (!r || r.executable || address === CLOCK)
            continue;
        account(vm, address, r.owner, Buffer.from(r.data[0], "base64"), BigInt(r.lamports));
    }
    for (const m of mints) {
        const r = bank.accounts[m];
        if (!r)
            throw Error("Missing venue mint");
        verifyMarketMint(m, r.owner, Buffer.from(r.data[0], "base64"));
    }
    const native = 1000000000n;
    if (bank.accounts[String(signer)])
        throw Error("Replay payer conflicts with pool state");
    account(vm, String(signer), SYSTEM, Buffer.alloc(0), native);
    const pools = discoverVenuePools(bank, mints);
    function evaluate(fills: readonly SwapFill[], inventory: ReadonlyMap<string, bigint>): SwapEffects {
        if (!fills.length || fills.length > 2 || [...inventory.keys()].some(m => !mints.has(m)))
            throw Error("Invalid venue replay scope");
        for (const mint of mints)
            tokenFixture(vm, mint, signer, inventory.get(mint) ?? 0n);
        const ixs = fills.map(f => {
            const candidate = boundedVenueSwap(f.template, f.out, f.maxIn);
            const t = venueTemplate(bank, f.template.pool, signer, f.template.sourceMint), canonical = boundedVenueSwap(t, f.out, f.maxIn);
            if (t.slot !== f.template.slot || t.destinationMint !== f.template.destinationMint || !candidate.programId.equals(canonical.programId) ||
                !candidate.data.equals(canonical.data) || candidate.keys.length !== canonical.keys.length || candidate.keys.some((k, i) => !k.pubkey.equals(canonical.keys[i].pubkey) || k.isSigner !== canonical.keys[i].isSigner || k.isWritable !== canonical.keys[i].isWritable))
                throw Error("Venue template differs from bank reconstruction");
            return canonical;
        });
        const { tx } = compileProtected(ixs, signer, { blockhash: vm.latestBlockhash(), lastValidBlockHeight: 0 }, policy);
        const result = vm.simulateTransaction(tx);
        if (result instanceof FailedTransactionMetadata)
            throw Error("Venue program rejected swap: " + result.err() + " " + result.meta().logs().slice(-5).join(" / "));
        const meta = result.meta(), post = new Map(result.postAccounts().map(r => [String(r.address), r]));
        const delta = new Map<string, bigint>();
        for (const mint of mints) {
            const address = String(associatedTokenAddress(new PublicKey(mint), signer));
            const r = post.get(address);
            if (!r) {
                delta.set(mint, 0n);
                continue;
            }
            const b = Buffer.from(r.data);
            verifyMarketTokenAccount(mint, String(r.programAddress), b);
            if (!b.subarray(32, 64).equals(signer.toBuffer()))
                throw Error("Unexpected wallet authority");
            delta.set(mint, b.readBigUInt64LE(64) - (inventory.get(mint) ?? 0n));
        }
        const payer = post.get(String(signer));
        if (!payer)
            throw Error("Missing simulated payer debit");
        const nativeCost = native - payer.lamports;
        if (nativeCost < 0n || nativeCost > BigInt(policy.nativeCostAllowanceLamports))
            throw Error("Venue native cost exceeds policy");
        const keys = kit.getCompiledTransactionMessageDecoder().decode(tx.messageBytes).staticAccounts;
        const fees = venueFees(meta, keys, fills);
        return { slot: bank.slot, delta, nativeCost, units: Number(meta.computeUnitsConsumed()), fees };
    }
    return { bank, signer, pools, evaluate };
}
