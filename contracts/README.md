# Soroban contracts

| Crate | Status | What it is |
|---|---|---|
| `tool-registry-v2` | mainnet, testnet | Agents registered and updated by their owners' signatures, handed to a new owner only when that owner accepts; reputation written only by the escrow. No admin. |
| `usdc-escrow-v2` | testnet only | Client-controlled USDC escrow: the client funds and decides, the agent's delivery key submits evidence, time-outs are permissionless. No admin. |
| `tool-registry`, `usdc-escrow`, `evidence-attestation`, `compression-compliance` | v1, deployed and immutable | The orchestrator-driven contracts the v1 API still reads while their escrows close. |

How v2 works and what the API does with it: [`docs/ESCROW_V2.md`](../docs/ESCROW_V2.md). The deployed testnet
pair is in [`deployments/testnet.json`](deployments/testnet.json); the mainnet registry, deployed alone, in
[`deployments/mainnet.json`](deployments/mainnet.json).

The testnet registry runs version 0.2.0 (wasm `75ccd092…`), from before `propose_owner` / `accept_owner`. Every
function it has is unchanged in 0.3.0, so the API reads it with the current spec; `wasm-hashes.json` pins 0.3.0,
which is what mainnet runs.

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

## Deploy

```sh
scripts/build-wasm.sh --check
node scripts/deploy.mjs --source <stellar identity> --token <USDC SAC id> --refuse <G...,G...>
node scripts/export-specs.mjs       # only when the interface changed
```

`deploy.mjs` refuses wasm that does not match the pinned hashes, computes the escrow's address from the deployer
and a random salt, deploys the registry bound to that address, deploys the escrow with its token, registry and
refused arbiters (Brújula's own addresses), reads the binding back and writes `deployments/<network>.json`.

`--only registry` stops after the registry: the escrow's address is reserved in the record (deployer and salt), so
the escrow can be deployed later from the same account with that salt without a new registry. Until then nothing
can write reputation, and the registry works as a directory of agents and their terms.

Mainnet takes an explicit RPC and an acknowledgement that the contracts have no external audit:

```sh
STELLAR_INCLUSION_FEE=1000 node scripts/deploy.mjs --network mainnet --rpc-url https://<Soroban RPC> \
  --unaudited yes --only registry --source <stellar identity>
```

That is how the mainnet registry (`CDOULZTUKWDYTY4BMCD5NJQ2HWO6CQ3P7LV4WHF3SM2RUKOEEEMM54SF`) was deployed. Brújula's
escrow is not on mainnet: escrows there are planned on Trustless Work.

## Registry calls

```sh
node scripts/registry-calls.mjs --owner <identity> --new-owner <identity> --delivery <G...> --arbiter <G...> \
  [--network mainnet --rpc-url https://<Soroban RPC>] [--registry <C...>] [--handle <handle>]
```

Sends the registry's five owner calls, one transaction each (`register`, `update`, `set_active`, `propose_owner`,
`accept_owner`), signed by the two CLI identities, reads the agent back and writes
`deployments/<network>-registry-calls.json`. The mainnet run is in
[`deployments/mainnet-registry-calls.json`](deployments/mainnet-registry-calls.json).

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
