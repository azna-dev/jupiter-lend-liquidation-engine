const digests = {
    extendedFixture: "",
    quoteWasm: "",
    flashWasm: "",
    liquidationWasm: "",
    compilerWasm: "",
    addressWasm: "",
    venueHeaders: "",
} as const;

export function releaseDigest(name: keyof typeof digests): string {
    const digest = digests[name];
    if (!/^[0-9a-f]{64}$/.test(digest))
        throw Error("Missing or invalid release digest for " + name);
    return digest;
}
