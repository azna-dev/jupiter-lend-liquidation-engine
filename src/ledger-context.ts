import { readFileSync } from "node:fs";
export type LedgerMode = "mainnet_paper" | "controlled_protocol_fixture" | "reference_wallet" | "live";
export type LedgerContext = {
    mode: LedgerMode;
    experiment: string;
    owner: string;
    reserve: string | null;
    profile: string;
    session: string;
    timezone: string;
    subscriptions: string;
};
export function paperContext(): LedgerContext {
    const cfg = JSON.parse(readFileSync("config/free-paper.json", "utf8"));
    return {
        mode: "mainnet_paper",
        experiment: "paper-observation",
        owner: process.env.PAPER_FEE_PAYER_PUBLIC_KEY || "no-paper-payer",
        reserve: process.env.RESERVE_OWNER_PUBLIC_KEY || null,
        profile: cfg.profile,
        session: process.env.BOT_SESSION || cfg.profile,
        timezone: process.env.BOT_TIMEZONE || "UTC",
        subscriptions: "Helius " + cfg.heliusPlan + "; Jupiter " + cfg.jupiterPlan,
    };
}
