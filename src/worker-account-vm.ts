import { Buffer } from "node:buffer";
import { address as validateAddress, getAddressCodec, lamports, type Address, type EncodedAccount, type MaybeEncodedAccount } from "@solana/kit";
import { Account, LiteSVM } from "litesvm-v1";
import type { LiteSvm } from "litesvm-v1/dist/internal.js";
export class WorkerAccountVM extends LiteSVM {
    #native: Pick<LiteSvm, "getAccount" | "setAccount">;
    #codec = getAddressCodec();
    #bytes = new Map<Address, Uint8Array>();
    #text = new Map<string, Address>();
    #checked = new Map<string, Address>();
    readonly checkedAddress = (text: string): Address => {
        const cached = this.#checked.get(text);
        if (cached !== undefined)
            return cached;
        const checked = validateAddress(text);
        if (this.#checked.size >= 1024)
            this.#checked.clear();
        this.#checked.set(text, checked);
        return checked;
    };
    constructor() {
        super();
        const native = Reflect.get(this, "inner");
        if (typeof native?.getAccount !== "function" || typeof native.setAccount !== "function")
            throw Error("Incompatible LiteSVM worker account adapter");
        this.#native = native;
    }
    #remember(address: Address, bytes: Uint8Array, hex: string) {
        if (this.#bytes.size >= 1024) {
            this.#bytes.clear();
            this.#text.clear();
        }
        this.#bytes.set(address, bytes);
        this.#text.set(hex, address);
    }
    #encode(address: Address) {
        const hit = this.#bytes.get(address);
        if (hit)
            return hit;
        const bytes = Uint8Array.from(this.#codec.encode(address));
        const canonical = this.#codec.decode(bytes);
        if (canonical === address)
            this.#remember(address, bytes, Buffer.from(bytes).toString("hex"));
        return bytes;
    }
    #decode(bytes: Uint8Array) {
        const hex = Buffer.from(bytes).toString("hex");
        const hit = this.#text.get(hex);
        if (hit)
            return hit;
        const address = this.#codec.decode(bytes);
        this.#remember(address, Uint8Array.from(bytes), hex);
        return address;
    }
    override getAccount(address: Address): MaybeEncodedAccount {
        const raw = this.#native.getAccount(this.#encode(address));
        if (raw === null)
            return { exists: false, address };
        const data = raw.data();
        return { exists: true, address, programAddress: this.#decode(raw.owner()), executable: raw.executable(),
            lamports: lamports(raw.lamports()), space: BigInt(data.length), data };
    }
    override setAccount(account: EncodedAccount) {
        this.#native.setAccount(this.#encode(account.address), new Account(BigInt(account.lamports), Uint8Array.from(account.data), this.#encode(account.programAddress), account.executable, 0n));
    }
}
