import "./providers.ts";
import { windowsWalletBytes } from "./windows-wallet.ts";
import { isPublishedFixtureIdentity } from "./live-valuation.ts";
import { PublicKey, Keypair } from "@solana/web3.js";
import { AccountLayout, ACCOUNT_SIZE } from "@solana/spl-token";
import { associatedTokenAddress as getAssociatedTokenAddressSync } from "./derived-address.ts";
import { marketAtaBytes, marketTokenProgram, usdgMint, verifyMarketMint, verifyMarketTokenAccount } from "./market-token.ts";
import { createHash, createPublicKey, createPrivateKey, verify, sign, } from "node:crypto";
import { readFileSync, writeFileSync, statSync } from "node:fs";
import { rpc } from "./rpc.ts";
import { branchAccountBytes, branchProfileId, maxBranchRentLamports } from "./eurc-branch.ts";
import { scopeMints, type MarketScope } from "./market-registry.ts";
export const pilotFile = "config/live-pilot.json";
export const policy = JSON.parse(readFileSync(pilotFile, "utf8"));
export const genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
export const publicMints = [
    "So11111111111111111111111111111111111111112",
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    "HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr",
];
export const digest = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const edPub = Buffer.from("302a300506032b6570032100", "hex"), edPriv = Buffer.from("302e020100300506032b657004220420", "hex");
type Role = "trader" | "reserve";
type Ownership = {
    role: Role;
    address: string;
    trader: string;
    signature: string;
};
function statement(p: Omit<Ownership, "signature">) {
    if (isPublishedFixtureIdentity(p.address) ||
        isPublishedFixtureIdentity(p.trader) ||
        !["trader", "reserve"].includes(p.role) ||
        !PublicKey.isOnCurve(new PublicKey(p.address).toBytes()) ||
        !PublicKey.isOnCurve(new PublicKey(p.trader).toBytes()) ||
        (p.address === p.trader) !== (p.role === "trader"))
        throw Error("Invalid wallet identity");
    return Buffer.from("Jupiter liquidator public-address enrollment v1\ncluster=" +
        genesis +
        "\nrole=" +
        p.role +
        "\ntrader=" +
        p.trader +
        "\naddress=" +
        p.address +
        "\nThis message proves address control only.\n");
}
export function verifyMessage(address: string, payload: Buffer, signature: string) {
    return verify(null, payload, createPublicKey({
        key: Buffer.concat([edPub, new PublicKey(address).toBuffer()]),
        format: "der",
        type: "spki",
    }), Buffer.from(signature, "base64"));
}
export function verifyProof(p: Ownership) {
    const key = createPublicKey({
        key: Buffer.concat([edPub, new PublicKey(p.address).toBuffer()]),
        format: "der",
        type: "spki",
    });
    return verify(null, statement(p), key, Buffer.from(p.signature, "base64"));
}
export function signOperatorMessage(file: string, confirm: (address: string) => Buffer) {
    const mode = statSync(file);
    const protectedWindowsFile = process.platform === "win32" && file.endsWith(".dpapi");
    if (!mode.isFile() || (!protectedWindowsFile && (mode.mode & 0o077) !== 0))
        throw Error("Use a private owner-only key file");
    let bytes: Uint8Array;
    if (protectedWindowsFile) {
        bytes = windowsWalletBytes(readFileSync(file), "Unprotect");
    }
    else {
        const raw = JSON.parse(readFileSync(file, "utf8"));
        if (!Array.isArray(raw) || raw.length !== 64 ||
            !raw.every((x) => Number.isInteger(x) && x >= 0 && x <= 255))
            throw Error("Invalid Solana key file");
        bytes = Uint8Array.from(raw);
        raw.fill(0);
    }
    const seed = Buffer.concat([edPriv, bytes.subarray(0, 32)]);
    try {
        const address = String(Keypair.fromSecretKey(bytes).publicKey);
        const message = confirm(address);
        const priv = createPrivateKey({ key: seed, format: "der", type: "pkcs8" });
        return { address, signature: sign(null, message, priv).toString("base64") };
    }
    finally {
        seed.fill(0);
        bytes.fill(0);
    }
}
export function prove(role: Role, file: string, trader: string): Ownership {
    const proof = {
        role,
        trader,
        ...signOperatorMessage(file, (address) => statement({ role, trader, address })),
    };
    if (!verifyProof(proof))
        throw Error("Signature verification failed");
    return proof;
}
export async function capitalPreflight(trader: string, reserve?: string, read?: (method: string, params?: any[]) => Promise<any>, branchProfile: unknown = policy.branchProfile, scope: MarketScope | undefined = policy.route === "reference-markets" ? "reference-markets" : undefined) {
    if (branchProfile !== undefined && branchProfile !== branchProfileId)
        throw Error("Unsupported branch funding profile");
    const get = read ??
        ((m: string, p: any[] = []) => rpc(process.env.HELIUS_RPC_URL!, m, p));
    if ((await get("getGenesisHash")) !== genesis)
        throw Error("Mainnet RPC unavailable");
    if (isPublishedFixtureIdentity(trader) ||
        isPublishedFixtureIdentity(reserve ?? ""))
        throw Error("Published fixture keys cannot enroll in a live pilot");
    const owner = new PublicKey(trader);
    if (!PublicKey.isOnCurve(owner.toBytes()) ||
        reserve === trader ||
        (reserve && !PublicKey.isOnCurve(new PublicKey(reserve).toBytes())))
        throw Error("Invalid or shared identity");
    const tokens = scopeMints(scope).map((mint) => ({
        owner: trader,
        mint,
        role: "trader",
    }));
    if (reserve)
        tokens.push({ owner: reserve, mint: publicMints[1], role: "reserve" });
    const keys = tokens.map((t) => String(getAssociatedTokenAddressSync(new PublicKey(t.mint), new PublicKey(t.owner))));
    const usesUsdg = tokens.some(t => t.mint === usdgMint);
    const [accounts, rent, payerRent, branchRent, usdgRent] = await Promise.all([
        get("getMultipleAccounts", [
            [trader, ...keys, ...(usesUsdg ? [usdgMint] : [])],
            { encoding: usesUsdg ? "base64" : "jsonParsed", commitment: "finalized" },
        ]),
        get("getMinimumBalanceForRentExemption", [
            ACCOUNT_SIZE,
            { commitment: "finalized" },
        ]),
        get("getMinimumBalanceForRentExemption", [0, { commitment: "finalized" }]),
        branchProfile === branchProfileId
            ? get("getMinimumBalanceForRentExemption", [branchAccountBytes, { commitment: "finalized" }])
            : 0,
        usesUsdg ? get("getMinimumBalanceForRentExemption", [marketAtaBytes(usdgMint), { commitment: "finalized" }]) : undefined,
    ]);
    if (accounts.value.length !== keys.length + 1 + Number(usesUsdg) ||
        !Number.isSafeInteger(accounts.context?.slot) || accounts.context.slot < 0 ||
        !Number.isSafeInteger(rent) || rent < 0 ||
        !Number.isSafeInteger(payerRent) || payerRent < 0 ||
        (usesUsdg && (!Number.isSafeInteger(usdgRent) || usdgRent <= 0)))
        throw Error("Incomplete bank");
    if (usesUsdg) {
        const mint = accounts.value.at(-1);
        if (!mint || mint.executable || mint.data?.[1] !== "base64")
            throw Error("Missing finalized USDG mint");
        verifyMarketMint(usdgMint, mint.owner, Buffer.from(mint.data[0], "base64"));
    }
    if (branchProfile === branchProfileId && (!Number.isSafeInteger(branchRent) ||
        branchRent <= 0 || BigInt(branchRent) > maxBranchRentLamports))
        throw Error("Current branch rent is outside the restricted profile");
    const native = accounts.value[0];
    if (native &&
        (native.owner !== "11111111111111111111111111111111" ||
            native.executable ||
            native.space !== 0 ||
            !Number.isSafeInteger(native.lamports) || native.lamports < 0))
        throw Error("Unexpected signer account");
    const assets = tokens.map((t, i) => {
        const a = accounts.value[i + 1];
        let info = a?.data?.parsed?.info;
        if (a && usesUsdg) {
            if (a.data?.[1] !== "base64")
                throw Error("Missing raw finalized token account");
            const raw = Buffer.from(a.data[0], "base64");
            verifyMarketTokenAccount(t.mint, a.owner, raw);
            if (raw.length !== a.space)
                throw Error("Finalized token account size mismatch");
            const token = AccountLayout.decode(raw);
            info = { state: "initialized", mint: String(token.mint), owner: String(token.owner), delegate: token.delegateOption,
                closeAuthority: token.closeAuthorityOption, tokenAmount: { amount: String(token.amount) } };
        }
        if (a &&
            (a.owner !== String(marketTokenProgram(t.mint)) ||
                a.executable ||
                a.space !== marketAtaBytes(t.mint) ||
                info?.state !== "initialized" ||
                info?.mint !== t.mint ||
                info?.owner !== t.owner ||
                info.delegate ||
                info.closeAuthority ||
                !/^\d+$/.test(info?.tokenAmount?.amount)))
            throw Error("Unexpected token account " + keys[i]);
        return {
            ...t,
            ata: keys[i],
            exists: !!a,
            units: a ? info.tokenAmount.amount : null,
        };
    });
    const missing = assets.filter((a) => !a.exists).length + (reserve ? 0 : 1);
    const liquidationAndCleanup = policy.maxLiquidations * (1 + policy.cleanupPerLiquidation) +
        policy.cleanupRecoveries;
    const feeAllowance = (missing ? policy.setupTransactions : 0) *
        (policy.baseFeeLamports + policy.maxPriorityFeeLamports) +
        liquidationAndCleanup *
            (policy.baseFeeLamports +
                policy.maxPriorityFeeLamports +
                policy.maxTipLamports);
    const branchExpenseAllowance = branchProfile === branchProfileId
        ? policy.maxLiquidations * Number(maxBranchRentLamports) : 0;
    const missingRent = assets.reduce((sum, a) => sum + (a.exists ? 0 : a.mint === usdgMint ? usdgRent : rent), reserve ? 0 : rent);
    const minimum = payerRent + missingRent + feeAllowance + branchExpenseAllowance;
    if (!Number.isSafeInteger(minimum))
        throw Error("Native funding exceeds supported range");
    const balance = native?.lamports ?? 0;
    return {
        checkedAt: new Date().toISOString(),
        slot: accounts.context.slot,
        trader,
        reserve: reserve ?? null,
        ...(scope && { marketScope: scope }),
        assets,
        rentPerAta: rent,
        ...(usesUsdg && { usdgRentPerAta: usdgRent as number }),
        minimumNativeAccountRent: payerRent,
        balanceLamports: balance,
        missingAtasIncludingReserve: missing,
        feeAllowanceLamports: feeAllowance,
        branchProfile: branchProfile ?? null,
        observedRentPerBranchLamports: branchRent,
        branchExpenseAllowanceLamports: branchExpenseAllowance,
        minimumFreeLamports: minimum,
        shortfallLamports: Math.max(0, minimum - balance),
        fundingEstimateUpperBoundWhileReserveUnknown: !reserve,
        tradeInventoryEmpty: assets.every((a) => a.role !== "trader" || !a.exists || a.units === "0"),
    };
}
if (import.meta.main) {
    const [action, ...args] = process.argv.slice(2);
    if (action === "prove") {
        const [role, file, trader, out] = args;
        if (!out)
            throw Error("Expected role key-file public-trader output-proof");
        writeFileSync(out, JSON.stringify(prove(role as Role, file, trader), null, 2) + "\n", { flag: "wx", mode: 0o600 });
    }
    else if (action === "check") {
        console.log(JSON.stringify(await capitalPreflight(args[0] ?? process.env.PILOT_TRADING_PUBLIC_KEY!, args[1] ?? process.env.PILOT_RESERVE_PUBLIC_KEY), null, 2));
    }
    else
        throw Error("Use check or prove");
}
