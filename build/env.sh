# Shared build environment. Source this; it activates the pinned emsdk.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
source "$HERE/versions.env"
EMSDK_QUIET=1 source "$ROOT/.toolchain/emsdk/emsdk_env.sh" >/dev/null
WORK="$HERE/work"; SRC="$WORK/src"; BLD="$WORK/build"; PREFIX="$WORK/prefix"
mkdir -p "$BLD" "$PREFIX"
# -O3: decoding speed matters more than size; -msimd128 lets clang auto-vectorize.
export OPT_FLAGS="${OPT_FLAGS:--O3 -msimd128}"
export CFLAGS="$OPT_FLAGS -I$PREFIX/include"
export CXXFLAGS="$CFLAGS"
export LDFLAGS="-L$PREFIX/lib"
export PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig"
export EM_PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig"   # emconfigure overrides PKG_CONFIG_PATH with this
export JOBS="${JOBS:-$(sysctl -n hw.ncpu 2>/dev/null || nproc)}"
HOST=wasm32-unknown-emscripten
unpack() { # unpack <tarball-name> <dir-name>
  rm -rf "$BLD/$2"; mkdir -p "$BLD/$2"
  tar -xf "$SRC/$1" -C "$BLD/$2" --strip-components=1
}
