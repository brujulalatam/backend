#!/usr/bin/env bash
# Fail if a contract exposes a way to change its code, pause it or hand someone special powers.
# Usage: scripts/check-interface.sh <wasm>...
set -euo pipefail

forbidden='^(upgrade|update_wasm|set_admin|admin|transfer_admin|pause|unpause|set_paused|set_owner|set_token|set_registry|set_escrow|init|initialize|migrate|withdraw|sweep|set_fee)$'
status=0
for wasm in "$@"; do
  functions="$(stellar contract info interface --wasm "$wasm" --output json \
    | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{for(const e of JSON.parse(s))if(e.function_v0)console.log(e.function_v0.name)})")"
  echo "$(basename "$wasm"): $(echo "$functions" | tr '\n' ' ')"
  if bad="$(echo "$functions" | grep -E "$forbidden")"; then
    echo "::error::$(basename "$wasm") exposes forbidden functions: $bad" >&2
    status=1
  fi
done

# The only way to replace a contract's code is the update_current_contract_wasm host function.
if grep -rn "update_current_contract_wasm" tool-registry-v2/src usdc-escrow-v2/src; then
  echo "::error::a v2 contract calls update_current_contract_wasm" >&2
  status=1
fi
exit $status
