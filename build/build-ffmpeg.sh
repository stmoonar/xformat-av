#!/usr/bin/env bash
# Configure + build the FFmpeg libraries (no programs, no threads, LGPL only) into build/work/prefix.
set -euo pipefail
source "$(dirname "$0")/env.sh"
source "$HERE/components.sh"

en() { local kind=$1; shift; for n in $*; do printf -- "--enable-%s=%s " "$kind" "$n"; done; }

unpack ffmpeg-$FFMPEG_VERSION.tar.xz ffmpeg
cd "$BLD/ffmpeg"

# shellcheck disable=SC2046
emconfigure ./configure \
  --prefix="$PREFIX" \
  --target-os=none --arch=x86_32 --enable-cross-compile \
  --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm --objcc=emcc --dep-cc=emcc \
  --pkg-config=pkg-config --pkg-config-flags=--static \
  --extra-cflags="$CFLAGS" --extra-cxxflags="$CXXFLAGS" --extra-ldflags="$LDFLAGS" \
  --disable-everything --disable-autodetect --disable-programs --disable-doc --disable-debug \
  --disable-asm --disable-inline-asm --disable-x86asm --disable-runtime-cpudetect \
  --disable-pthreads --disable-w32threads --disable-os2threads --disable-network \
  --disable-avdevice --disable-stripping \
  --enable-avcodec --enable-avformat --enable-avfilter --enable-swscale --enable-swresample \
  --enable-zlib --enable-libvpx --enable-libmp3lame --enable-libvorbis --enable-libopus \
  $(en decoder $DECODERS) $(en encoder $ENCODERS) $(en demuxer $DEMUXERS) $(en muxer $MUXERS) \
  $(en parser $PARSERS) $(en bsf $BSFS) $(en filter $FILTERS) $(en protocol $PROTOCOLS) \
  | tee "$BLD/ffmpeg-configure.txt" >/dev/null

# Licence gate: the whole package must stay LGPL. Never ship a GPL / nonfree build.
# keep a copy without local paths in the repository (SOURCES.md links to it)
mkdir -p "$ROOT/docs" && sed "s#$ROOT/##g" "$BLD/ffmpeg-configure.txt" > "$ROOT/docs/ffmpeg-configure.txt"
grep -q "^License: LGPL version 2.1 or later" "$BLD/ffmpeg-configure.txt" || {
  echo "FFmpeg configure did not report LGPL-2.1+:"; grep "^License" "$BLD/ffmpeg-configure.txt"; exit 1; }

# Every whitelisted component must really be enabled (configure silently drops ones whose deps are missing).
missing=0
check() { local title=$1; shift; for n in $*; do
  awk -v t="$title" 'index($0,t)==1{f=1;next} f&&/^[A-Za-z].*:$/{f=0} f' "$BLD/ffmpeg-configure.txt" \
    | tr -s ' \t' '\n' | grep -qx "$n" || { echo "not enabled: $title $n"; missing=1; }; done; }
check "Enabled decoders:" $DECODERS; check "Enabled encoders:" $ENCODERS
check "Enabled demuxers:" $DEMUXERS; check "Enabled muxers:" $MUXERS
check "Enabled filters:" $FILTERS
[[ $missing == 0 ]] || exit 1

emmake make -j"$JOBS" >/dev/null
emmake make install >/dev/null
echo "ffmpeg ok"; ls -la "$PREFIX"/lib/libav*.a "$PREFIX"/lib/libsw*.a
