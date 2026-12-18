#!/usr/bin/env bash
# Installs the pinned Emscripten SDK into .toolchain/emsdk (not system-wide).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "$ROOT/build/versions.env"
mkdir -p "$ROOT/.toolchain"
cd "$ROOT/.toolchain"
[ -d emsdk ] || git clone https://github.com/emscripten-core/emsdk.git
cd emsdk
git pull --ff-only
./emsdk install "$EMSDK_VERSION"
./emsdk activate "$EMSDK_VERSION"
