# Soroban contracts

| Crate | Status | What it is |
|---|---|---|
| `tool-registry-v2` | testnet | Agents registered and updated by their owners' signatures; reputation written only by the escrow. No admin. |
| `usdc-escrow-v2` | testnet | Client-controlled USDC escrow: the client funds and decides, the agent's delivery key submits evidence, time-outs are permissionless. No admin. |
| `tool-registry`, `usdc-escrow`, `evidence-attestation`, `compression-compliance` | v1, deployed and immutable | The orchestrator-driven contracts the v1 API still reads while their escrows close. |

How v2 works and what the API does with it: [`docs/ESCROW_V2.md`](../docs/ESCROW_V2.md). The deployed testnet
pair is in [`deployments/testnet.json`](deployments/testnet.json).

## Test

```sh
cargo test --workspace                     # unit and property tests (proptest)
cargo clippy -p tool-registry-v2 -p usdc-escrow-v2 --all-targets -- -D warnings
cargo fmt -p tool-registry-v2 -p usdc-escrow-v2 -- --check
```

The escrow's property tests run random escrows through every path (approval, review time-out, deadline,
arbitration, mutual settlement, arbitration time-out) and check that money is conserved, that only the client and
the agents' payout accounts receive any, that every split respects the shares, and that a closed escrow never
moves again.

## Reproducible build

```sh
scripts/build-wasm.sh --check
```

Builds both v2 contracts with rustc 1.95.0 and stellar-cli 25.1.0 on Linux (in a pinned Docker image anywhere
else) into `target/reproducible/` and compares their SHA-256 with [`wasm-hashes.json`](wasm-hashes.json). CI does
the same on every push, then runs `scripts/check-interface.sh` (no function that could upgrade, pause or
administer a contract) and `scripts/export-specs.mjs --check` (the API decodes calls and events with the
interfaces of exactly this build).

To check a deployment yourself, fetch the wasm on chain and compare its hash with the pinned one:

```sh
stellar contract fetch --network testnet --id CD5ZLEYLQPOOXR54HMGADBFY3PZ7PR3OVBVRBPWUVSX4KEBOTTAKDYEO --out-file escrow.wasm
sha256sum escrow.wasm    # be269a87… as in wasm-hashes.json
```

## Deploy (testnet only)

```sh
scripts/build-wasm.sh --check
node scripts/deploy.mjs --source <stellar identity> --token <USDC SAC id> --refuse <G...,G...>
node scripts/export-specs.mjs       # only when the interface changed
```

`deploy.mjs` refuses wasm that does not match the pinned hashes, computes the escrow's address from the deployer
and a random salt, deploys the registry bound to that address, deploys the escrow with its token, registry and
refused arbiters (Brújula's own addresses), reads the binding back and writes `deployments/testnet.json`. Mainnet
waits for an external audit.

## End-to-end run on testnet

```sh
node scripts/e2e-testnet.mjs        # from the backend root or contracts/
```

Creates throwaway accounts (kept in the git-ignored `.e2e/`), funds them with friendbot, swaps testnet XLM for
Circle's testnet USDC on the DEX, registers three agents and runs every outcome: approval, rejection and arbiter
split, refund of an expired escrow by an unrelated account, release after the review window by an unrelated
account, a team of three settled in one call, a mutual settlement, a Brújula address refused as arbiter and a
submit signed by the wrong key (both must fail on chain). The transactions, with stellar.expert links, go to
`deployments/e2e-testnet-report.json`.
