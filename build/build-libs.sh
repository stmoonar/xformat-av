#!/usr/bin/env bash
# Build the third-party codec libraries (all non-GPL) as static wasm libraries into build/work/prefix.
set -euo pipefail
source "$(dirname "$0")/env.sh"
log() { echo "== $*"; }
# Older tarballs ship a config.sub that does not know the emscripten target: use libogg's newer copy.
fresh_config() { cp "$BLD/libogg/config.sub" "$BLD/libogg/config.guess" "$BLD/$1/"; }

log zlib $ZLIB_VERSION
unpack zlib-$ZLIB_VERSION.tar.gz zlib
(cd "$BLD/zlib" && CHOST=$HOST emconfigure ./configure --static --prefix="$PREFIX" >/dev/null && emmake make -j"$JOBS" install >/dev/null)

log libogg $LIBOGG_VERSION
unpack libogg-$LIBOGG_VERSION.tar.xz libogg
(cd "$BLD/libogg" && emconfigure ./configure --host=$HOST --prefix="$PREFIX" --disable-shared --enable-static >/dev/null \
  && emmake make -j"$JOBS" install >/dev/null)

log libvorbis $LIBVORBIS_VERSION
unpack libvorbis-$LIBVORBIS_VERSION.tar.xz libvorbis
fresh_config libvorbis
(cd "$BLD/libvorbis" && emconfigure ./configure --host=$HOST --prefix="$PREFIX" --disable-shared --enable-static \
  --with-ogg="$PREFIX" --disable-oggtest --disable-docs --disable-examples >/dev/null \
  && emmake make -j"$JOBS" install >/dev/null)

log opus $OPUS_VERSION
unpack opus-$OPUS_VERSION.tar.gz opus
(cd "$BLD/opus" && emconfigure ./configure --host=$HOST --prefix="$PREFIX" --disable-shared --enable-static \
  --disable-doc --disable-extra-programs --disable-rtcd --disable-intrinsics --disable-asm --disable-stack-protector >/dev/null \
  && emmake make -j"$JOBS" install >/dev/null)

log lame $LAME_VERSION
unpack lame-$LAME_VERSION.tar.gz lame
fresh_config lame
(cd "$BLD/lame" && emconfigure ./configure --host=$HOST --prefix="$PREFIX" --disable-shared --enable-static \
  --disable-frontend --disable-decoder --disable-analyzer-hooks --disable-gtktest --disable-cpml >/dev/null \
  && emmake make -j"$JOBS" install >/dev/null)

log libvpx $LIBVPX_VERSION "(VP8 encoder only)"
unpack libvpx-$LIBVPX_VERSION.tar.gz libvpx
(cd "$BLD/libvpx" && emconfigure ./configure --target=generic-gnu --prefix="$PREFIX" \
  --disable-shared --enable-static --disable-examples --disable-tools --disable-docs --disable-unit-tests \
  --disable-install-bins --disable-install-docs --disable-webm-io --disable-libyuv \
  --disable-vp9 --disable-vp8-decoder --enable-vp8-encoder \
  --disable-multithread --disable-runtime-cpu-detect --size-limit=16384x16384 >/dev/null \
  && sed -i.bak "s#$ROOT/##g" vpx_config.c \
  && emmake make -j"$JOBS" >/dev/null && emmake make install >/dev/null)

log cJSON $CJSON_VERSION
unpack cJSON-$CJSON_VERSION.tar.gz cjson
mkdir -p "$PREFIX/include/cjson"
cp "$BLD/cjson/cJSON.h" "$PREFIX/include/cjson/"
(cd "$BLD/cjson" && emcc $CFLAGS -c cJSON.c -o cJSON.o && emar rcs "$PREFIX/lib/libcjson.a" cJSON.o)

log done; ls -la "$PREFIX/lib"/*.a
