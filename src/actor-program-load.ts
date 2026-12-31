import type { FixtureManifest } from "./fixture-bank.ts";
const legacySlot = 473606659;
const legacyLoader = "BPFLoader2111111111111111111111111111111111";
const immutableExecutables = new Map([
    ["MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", "f520eaf096361abbb9639ea4dc3e5388a87b9330e121f476607b87c46ef67954"],
    ["ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", "6804554e69fd3a58caa191dc4a58f4c67223d30ca28ab8987f39fc18d2f7374d"],
]);
export function actorProgramLoadSlot(manifest: FixtureManifest): number | undefined {
    if (manifest.genesisHash !== "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" ||
        manifest.commitment !== "confirmed" || !manifest.programs.length)
        return;
    let earliest = 0;
    for (const program of manifest.programs) {
        if (program.programdata === null) {
            if (program.loader !== legacyLoader || program.deploymentSlot !== null || program.authority !== null ||
                immutableExecutables.get(program.address) !== program.elfHash)
                return;
            earliest = Math.max(earliest, legacySlot);
        }
        else {
            if (program.loader !== "BPFLoaderUpgradeab1e11111111111111111111111" ||
                !program.deploymentSlot || !/^(0|[1-9][0-9]*)$/.test(program.deploymentSlot))
                return;
            const available = Number(program.deploymentSlot) + 1;
            if (!Number.isSafeInteger(available))
                return;
            earliest = Math.max(earliest, available);
        }
    }
    return earliest < manifest.slot ? earliest : undefined;
}
