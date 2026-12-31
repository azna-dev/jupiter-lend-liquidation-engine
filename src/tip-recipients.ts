import { address } from "@solana/kit";

const recipients = {
    helius: "",
    jito: "",
    astralane: "",
} as const;

export function reviewedTip(provider: keyof typeof recipients) {
    const recipient: string = recipients[provider];
    if (!recipient || Object.values(recipients).filter(value => value === recipient).length !== 1)
        throw Error("Missing or duplicate reviewed tip recipient for " + provider);
    return address(recipient);
}
