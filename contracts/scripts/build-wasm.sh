#!/usr/bin/env bash
# Reproducible build of the v2 contracts.
#
# The deployed wasm hashes are the ones this script produces: Linux, rustc 1.95.0, stellar-cli 25.1.0,
# `stellar contract build --optimize`. Linux builds do not depend on the checkout path; builds on other host
# systems produce different bytes, so on anything but Linux with that toolchain the build runs in Docker.
#
#   scripts/build-wasm.sh           build into target/reproducible/
#   scripts/build-wasm.sh --check   build, then fail unless the hashes match wasm-hashes.json
set -euo pipefail

RUST_IMAGE="rust:1.95.0@sha256:f49565f188ee00bc2a18dd418183f2c5f23ef7d6e691890517ed341a598f67c3"
RUST_VERSION="1.95.0"
STELLAR_VERSION="25.1.0"
STELLAR_SHA256="e6fac619b2ae9b3ecb843a9e8e3bfc94dce79e0b73c63cb1cbbd08682bb0a0ba"
PACKAGES=(tool-registry-v2 usdc-escrow-v2)

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="$root/target/reproducible"
check=false
[[ "${1:-}" == "--check" ]] && check=true

native_toolchain() {
  [[ "$(uname -s)" == "Linux" ]] || return 1
  [[ "$(rustc --version 2>/dev/null | awk '{print $2}')" == "$RUST_VERSION" ]] || return 1
  [[ "$(stellar --version 2>/dev/null | head -1 | awk '{print $2}')" == "$STELLAR_VERSION" ]] || return 1
}

build_inside() {
  # Runs on Linux with the pinned toolchain; $1 is the contracts workspace.
  cd "$1"
  for package in "${PACKAGES[@]}"; do
    stellar contract build --package "$package" --optimize >/dev/null
  done
}

mkdir -p "$out"
if native_toolchain; then
  build_inside "$root"
  cp "$root"/target/wasm32v1-none/release/{tool_registry_v2,usdc_escrow_v2}.wasm "$out/"
else
  echo "Building in Docker ($RUST_IMAGE, stellar-cli $STELLAR_VERSION)"
  MSYS_NO_PATHCONV=1 docker run --rm \
    -v "$root:/src:ro" -v "$out:/out" \
    -e STELLAR_VERSION="$STELLAR_VERSION" -e STELLAR_SHA256="$STELLAR_SHA256" \
    "$RUST_IMAGE" bash -euo pipefail -c '
      apt-get update -qq >/dev/null && apt-get install -y -qq libdbus-1-3 >/dev/null
      rustup target add wasm32v1-none >/dev/null 2>&1
      cli="stellar-cli-${STELLAR_VERSION}-x86_64-unknown-linux-gnu.tar.gz"
      curl -sSLo "/tmp/$cli" "https://github.com/stellar/stellar-cli/releases/download/v${STELLAR_VERSION}/$cli"
      echo "${STELLAR_SHA256}  /tmp/$cli" | sha256sum -c --quiet
      tar xzf "/tmp/$cli" -C /usr/local/bin
      mkdir /build && cd /src && tar --exclude=./target -cf - . | (cd /build && tar xf -)
      cd /build
      for package in tool-registry-v2 usdc-escrow-v2; do
        stellar contract build --package "$package" --optimize >/dev/null
      done
      cp target/wasm32v1-none/release/tool_registry_v2.wasm target/wasm32v1-none/release/usdc_escrow_v2.wasm /out/
    '
fi

declare -A files=([tool-registry-v2]=tool_registry_v2.wasm [usdc-escrow-v2]=usdc_escrow_v2.wasm)
status=0
for package in "${PACKAGES[@]}"; do
  hash="$(sha256sum "$out/${files[$package]}" | awk '{print $1}')"
  echo "$package $hash"
  if $check; then
    pinned="$(node -e "process.stdout.write(require(process.argv[1])[process.argv[2]] ?? '')" \
      "$root/wasm-hashes.json" "$package")"
    if [[ "$hash" != "$pinned" ]]; then
      echo "::error::$package wasm hash $hash does not match wasm-hashes.json ($pinned)" >&2
      status=1
    fi
  fi
done
exit $status
