import { readFileSync } from "node:fs";
import { resolve } from "node:path";
const selected = JSON.parse(readFileSync(resolve("config/alerts.json"), "utf8"));
if (typeof selected.emailEnabled !== "boolean" ||
    (selected.emailEnabled && (typeof selected.emailRecipient !== "string" || !selected.emailRecipient.trim())))
    throw Error("Invalid alert profile");
export const channels = {
    email: selected.emailEnabled ? String(selected.emailRecipient) : undefined,
};
