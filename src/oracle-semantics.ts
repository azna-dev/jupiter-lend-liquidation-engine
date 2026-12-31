import { PublicKey } from "@solana/web3.js";
import { feedPublication } from "./paper-health.ts";
export const oracleDefinition = "Instadapp/fluid-solana-programs@626b177f235224bc5d074d39439cd2558f542886/programs/oracle/src";
export type ReviewedSource = {
    address: string;
    type: string;
    invert: boolean;
};
const stakePools = new Map([
    ["Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb", ["SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy", "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn"]],
    ["8VpRhuxa7sUUepdY3kQiTmX9rS5vx4WgaXiAnXq4KCtr", ["SPMBzsVUuoHA4Jm6KunbsotaahvVikZs1JyTW6iJvbn", "jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v"]],
]);
export function sourceAge(source: ReviewedSource, owner: PublicKey, data: Buffer, slot: number, clockUnix: number, epoch?: bigint) {
    if (source.type === "stakePool") {
        const resolved = stakePools.get(source.address);
        if (!resolved || owner.toBase58() !== resolved[0] || data.length !== 611 || data[0] !== 1 ||
            String(new PublicKey(data.subarray(162, 194))) !== resolved[1])
            throw Error("Unqualified stake pool source");
        const lamports = data.readBigUInt64LE(258), supply = data.readBigUInt64LE(266), lastUpdate = data.readBigUInt64LE(274);
        if (!lamports || !supply || epoch === undefined || lastUpdate !== epoch)
            throw Error("Stale or empty stake pool");
        return { ...source, publishedSlot: null, publishedUnixSeconds: null, accountingEpoch: lastUpdate.toString(),
            answer: String(lamports * 10n ** 15n / supply), decimals: 15, description: "lamports per pool token",
            deltaSlots: null, protocolAgeSeconds: null, publishAgeSeconds: null };
    }
    const feed = feedPublication(owner, data);
    if (source.type !== "chainlink" || !feed)
        throw Error("Unreviewed oracle source " + source.address);
    const deltaSlots = slot - Number(feed.publishedSlot);
    const protocolAgeSeconds = Math.floor((deltaSlots * 400) / 1000);
    if (!Number.isSafeInteger(deltaSlots) ||
        deltaSlots < 0 ||
        protocolAgeSeconds > 7200)
        throw Error("Chainlink liquidation slot-age bound " + source.address);
    const answer = (data.readBigInt64LE(224) << 64n) + data.readBigUInt64LE(216);
    if (answer <= 0n)
        throw Error("Invalid Chainlink answer");
    return {
        ...source,
        ...feed,
        description: data.subarray(106, 138).toString().replace(/\0+$/, ""),
        decimals: data[138],
        answer: String(answer),
        deltaSlots,
        protocolAgeSeconds,
        publishAgeSeconds: clockUnix - feed.publishedUnixSeconds,
    };
}
