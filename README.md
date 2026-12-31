# Solana liquidation engine

> **For demonstration purposes only.**

This project is a Solana liquidation engine for Jupiter Lend. It watches for unhealthy positions, sizes a flash loan, evaluates swap routes and checks that the transaction can repay the loan and cover costs.

## Market coverage

The reference configuration covers 28 Jupiter Lend markets. Each pair consists of the collateral a borrower deposited and the asset they borrowed. For example, SOL/USDC means SOL collateral and USDC debt.

| Collateral | Debt assets | Markets |
| --- | --- | ---: |
| SOL | USDC, USDT, EURC, USDG, USDS, JupUSD, cbBTC | 7 |
| JupSOL | USDC, USDT, EURC, USDG, USDS, JupUSD | 6 |
| cbBTC | USDC, USDT, EURC, USDG, USDS | 5 |
| WBTC | USDC, EURC, USDS | 3 |
| JitoSOL | USDC, EURC | 2 |
| JLP | USDT, USDS | 2 |
| JUP | USDC, USDT | 2 |
| xBTC (OKX Wrapped BTC) | USDG | 1 |

The private market configuration is excluded from this demonstration. No markets are active by default.

## Run offline

Use Node.js 24.5 or newer and npm. Run these commands in the repository root.

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run build
```

The tests exercise financial preparation, expiry and invalidation with synthetic data. They require no wallet or RPC connection. The build compiles TypeScript into `dist/`. Python and Rust components are separate.

## Execution flow

```mermaid
sequenceDiagram
    participant T as Triton
    participant F as Python feed
    participant E as TypeScript executor and Rust helpers
    participant S as Signer
    participant N as Solana via senders
    T->>F: Deshred hints and Riptide account updates
    F->>E: Market view and changed accounts
    E->>E: Check eligibility and size debt
    E->>E: Simulate routes and calculate net proceeds
    alt Missing state or insufficient proceeds
        E->>E: Defer or skip
    else Qualified candidate
        E->>S: Proposed transaction and limits
        S->>S: Verify accounts, fees and repayment
        S-->>E: Signed transaction if approved
        E->>E: Persist signed intent
        E->>N: Submit atomic liquidation
        N-->>E: Observe outcome and reconcile ledger
    end
```

## Runtime boundaries

Start reading at `deploy/feed/primary-hybrid.py` for ingestion and `src/pilot.ts` for execution. Native helpers live under `native/`. The binary profile table contains public protocol account data. Never fund deterministic test addresses.

This source distribution does not start a trading service. Operating one requires a Linux host, Python gRPC and generated Geyser bindings, matching native and WebAssembly builds, market and route configuration, provider access, a signer, a durable ledger and independently qualified release authorization. These private deployment inputs and historical snapshots are excluded. Keep signing keys and provider credentials outside this repository.

This distribution uses its own configuration names, host paths, authorization identity and nonce derivation seed. Do not reuse an existing deployment grant or nonce account.

Before qualifying a deployment, set the reviewed SHA-256 values in `src/release-digests.ts` and `deploy/feed/release_digests.py`. These pins cover the WebAssembly builds, market fixtures, venue headers and stream scope. Unset pins reject use. Keep provider credentials in a separate installation under `~/.config/liquidation-engine/`. Supply the EURC market plan without historical account hints. The complete request including the signer and token accounts must fit in one 100-account snapshot. The ledger defaults to UTC.

For tipped routes, configure independently verified provider destinations in `src/tip-recipients.ts` before qualifying a release. Unconfigured tipped routes are rejected. The included on-chain constants describe public programs, tokens, oracles and markets. Offline tests derive their own synthetic identities.
