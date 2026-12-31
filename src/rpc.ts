export async function rpc(url: string, method: string, params: unknown[] = []) {
    if (![
        "getGenesisHash",
        "getTransaction",
        "getSignaturesForAddress",
        "getBalance",
        "getMinimumBalanceForRentExemption",
        "getMultipleAccounts",
        "simulateTransaction",
    ].includes(method))
        throw Error("Unsupported read-only method");
    const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(7000),
    });
    if (!response.ok)
        throw Error("RPC HTTP " + response.status);
    const payload = await response.json();
    if (payload.error || payload.result == null)
        throw Error("RPC method failed");
    return payload.result;
}
