import { createHash, verify } from "node:crypto";
import { closeSync, fstatSync, fchmodSync, fsyncSync, openSync, readFileSync, renameSync, statSync, writeFileSync, } from "node:fs";
import { join } from "node:path";
import { isIP } from "node:net";
export type FenceGrant = ({
    schema: 1;
    volumeId: string;
    volumeName: string;
} | {
    schema: 2;
    storage: "host-local-luks2";
    bootId: string;
}) & {
    hostId: string;
    luksUuid: string;
    fsUuid: string;
    generation: number;
    previousGrant: string | null;
    region: string;
};
const state = "/srv/liquidation-engine/state", evidence = "/run/liquidation-engine-authority";
const read = (p: string) => readFileSync(p, "utf8");
export function validateHostGrant(raw: Buffer, signature: Buffer, publicKey: string, attestation: {
    hostId: string;
    bootId: string;
    block: string;
    fsUuid: string;
    luksUuid: string;
}, bootId: string, block: string) {
    if (!verify(null, raw, publicKey, signature))
        throw Error("Invalid deployment grant signature");
    const g: FenceGrant = JSON.parse(raw.toString("utf8"));
    const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
    const backingMatches = g.schema === 1
        ? /^[a-z0-9-]+$/.test(g.volumeName) && uuid.test(g.volumeId)
        : g.schema === 2 && g.storage === "host-local-luks2" &&
            uuid.test(g.bootId) && g.bootId === bootId && g.generation === 1;
    if (!backingMatches ||
        !Number.isSafeInteger(g.generation) ||
        g.generation < 1 ||
        !/^[1-9][0-9]*$/.test(g.hostId) ||
        ![g.fsUuid, g.luksUuid].every((x) => uuid.test(x)) ||
        !g.region ||
        (g.generation === 1
            ? g.previousGrant !== null
            : !/^[0-9a-f]{64}$/.test(String(g.previousGrant))))
        throw Error("Invalid deployment grant");
    if (!bootId ||
        !/^\d+:\d+$/.test(block) ||
        g.hostId !== attestation.hostId ||
        bootId !== attestation.bootId ||
        block !== attestation.block ||
        g.fsUuid !== attestation.fsUuid ||
        g.luksUuid !== attestation.luksUuid)
        throw Error("Host, boot, or mounted encrypted volume differs from deployment grant");
    return g;
}
function requireLock(fd: number, name: string, mode: "READ" | "WRITE") {
    const opened = fstatSync(fd), expected = statSync(join(state, name));
    if (!expected.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino ||
        !new RegExp(`^lock:\\s+\\d+: FLOCK\\s+ADVISORY\\s+${mode}\\b`, "m").test(read(`/proc/self/fdinfo/${fd}`)))
        throw Error(`Required ${name} lock unavailable`);
}
function actualAuthority(purpose: "execution" | "funding" = "execution") {
    if (process.env.PILOT_STATE_DIR !== state)
        throw Error("Missing production volume binding");
    const mount = read("/proc/self/mountinfo")
        .split("\n")
        .map((s) => s.split(" "))
        .find((parts) => parts[4] === state);
    if (!mount || !mount[5].split(",").includes("rw"))
        throw Error("Dedicated writable state mount required");
    requireLock(9, "executor.lock", purpose === "funding" ? "READ" : "WRITE");
    if (purpose === "funding")
        requireLock(8, "funding.lock", "WRITE");
    const data = (name: string) => readFileSync(join(evidence, name));
    const grant = validateHostGrant(data("grant.json"), data("grant.sig"), data("fence.pub").toString(), JSON.parse(data("host.json").toString()), read("/proc/sys/kernel/random/boot_id").trim(), mount[2]);
    return {
        ok: true as const,
        reason: purpose === "funding" ? "funding check on certified encrypted volume" : "exclusive certified encrypted volume",
        generation: grant.generation,
        hostId: grant.hostId,
        grantSha256: createHash("sha256").update(data("grant.json")).digest("hex"),
        bootId: read("/proc/sys/kernel/random/boot_id").trim(),
    };
}
export function assertHostAuthority(purpose: "execution" | "funding" = "execution") {
    return actualAuthority(purpose);
}
export function inspectHostAuthority() {
    try {
        return actualAuthority();
    }
    catch (e) {
        return {
            ok: false as const,
            reason: (e as Error).message.replace(/\/[^ '"]+/g, "[path]"),
        };
    }
}
const phases = [
    "starting",
    "reconciled",
    "observing",
    "waiting",
    "halted",
    "stopping",
] as const;
export function publishHostHeartbeat(phase: (typeof phases)[number]) {
    if (!phases.includes(phase))
        throw Error("Unknown runner health phase");
    if (process.env.PILOT_HEARTBEAT_DIR !== "/run/liquidation-engine-health")
        return;
    const path = join(process.env.PILOT_HEARTBEAT_DIR, "progress.json"), tmp = path + "." + process.pid;
    const auth = inspectHostAuthority();
    const fd = openSync(tmp, "w", 0o644);
    try {
        fchmodSync(fd, 0o644);
        writeFileSync(fd, JSON.stringify({
            schema: 1,
            at: Date.now(),
            hostId: auth.ok ? auth.hostId : null,
            grantSha256: auth.ok ? auth.grantSha256 : null,
            boot: read("/proc/sys/kernel/random/boot_id").trim(),
            phase,
        }));
        fsyncSync(fd);
    }
    finally {
        closeSync(fd);
    }
    renameSync(tmp, path);
}
type ObserverTarget = {
    grantSha256: string;
    hostId: string;
    bootId: string;
    observerHostId: string;
};
export function verifyObserverReceipt(raw: Buffer, signature: Buffer, publicKey: string, expected: ObserverTarget) {
    if (!verify(null, raw, publicKey, signature))
        throw Error("Invalid heartbeat observer signature");
    const r = JSON.parse(raw.toString()) as Record<string, unknown>;
    if (r.schema !== 2 ||
        r.scope !== "host-network-unreachable" ||
        r.grantSha256 !== expected.grantSha256 ||
        r.executionHostId !== expected.hostId ||
        r.executionBootId !== expected.bootId ||
        r.observerHostId !== expected.observerHostId ||
        r.observerHostId === r.executionHostId ||
        !/^\d+$/.test(expected.observerHostId) ||
        !/^[a-f0-9]{64}$/.test(expected.grantSha256))
        throw Error("Heartbeat observer deployment mismatch");
    const t = [
        "lastHealthyAt",
        "missingSince",
        "outageObservedAt",
        "recoveredAt",
    ].map((k) => Number(r[k]));
    if (t.some((x, i) => !Number.isSafeInteger(x) || x <= 0 || (i > 0 && x < t[i - 1])) ||
        t[2] - t[1] < 90 ||
        t[t.length - 1] > Math.floor(Date.now() / 1000) + 5)
        throw Error("Incomplete outage or recovery evidence");
    const p = r.hostProbe as {
        protocol?: string;
        ip?: string;
        port: number;
        upBefore: number;
        firstDown: number;
        lastDown: number;
        failedSamples: number;
        upAfter: number;
        observedErrors: string[];
    };
    if (!p ||
        p.protocol !== "tcp-ssh-banner" ||
        !isIP(p.ip ?? "") ||
        !Number.isInteger(p.port) ||
        p.port < 1 ||
        p.port > 65535 ||
        ![p.upBefore, p.firstDown, p.lastDown, p.failedSamples, p.upAfter].every(Number.isSafeInteger) ||
        p.failedSamples < 2 ||
        p.lastDown - p.firstDown < 15 ||
        p.upBefore < t[0] - 60 ||
        p.upBefore > t[1] ||
        p.firstDown < t[1] ||
        p.lastDown >= t[3] ||
        p.upAfter !== t[3] ||
        !Array.isArray(p.observedErrors) ||
        !p.observedErrors.length ||
        p.observedErrors.some((x) => !["refused", "unreachable", "timeout"].includes(x)))
        throw Error("Missing independent guest reachability evidence");
    return r;
}
