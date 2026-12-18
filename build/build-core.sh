#!/usr/bin/env bash
# Compile the processing loop and link everything into dist/core.js + dist/core.wasm.
set -euo pipefail
source "$(dirname "$0")/env.sh"
OUT="$ROOT/dist"; mkdir -p "$OUT"
EXPORTS='["_xf_open","_xf_step","_xf_close","_xf_error","_xf_set_log_level","_xf_event_ost","_xf_frame_data","_xf_frame_size","_xf_frame_width","_xf_frame_height","_xf_frame_pts_us","_xf_frame_duration_us","_xf_out_time_us","_xf_expected_us","_xf_ost_info","_xf_free","_xf_set_extradata","_xf_push_packet","_xf_probe","_xf_ist_info","_xf_ist_extradata","_xf_set_js_decoder","_xf_packet_data","_xf_packet_size","_xf_packet_pts_us","_xf_packet_duration_us","_xf_push_audio","_xf_js_decoder_done","_malloc","_free"]'
emcc $OPT_FLAGS -Wall -Wno-deprecated-declarations -I"$PREFIX/include" \
  "$ROOT/src/c/xfav.c" \
  -L"$PREFIX/lib" -lavfilter -lavformat -lavcodec -lswscale -lswresample -lavutil \
  -lvpx -lmp3lame -lvorbisenc -lvorbis -logg -lopus -lz -lcjson -lm \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createCore -sENVIRONMENT=worker \
  -sINVOKE_RUN=0 -sEXIT_RUNTIME=0 \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=64MB -sMAXIMUM_MEMORY=4GB -sSTACK_SIZE=4MB \
  -sFORCE_FILESYSTEM=1 -lworkerfs.js \
  -sEXPORTED_FUNCTIONS="$EXPORTS" \
  -sEXPORTED_RUNTIME_METHODS='["FS","WORKERFS","HEAPU8","UTF8ToString","stringToNewUTF8"]' \
  -o "$OUT/core.js"
# The worker always passes the wasm URL (locateFile / instantiateWasm). Drop Emscripten's own
# new URL("core.wasm", import.meta.url) so bundlers do not emit the wasm a second time.
sed -i.bak 's#new URL("core.wasm",import.meta.url)#"core.wasm"#' "$OUT/core.js" && rm "$OUT/core.js.bak"
grep -q 'new URL("core.wasm"' "$OUT/core.js" && { echo "core.js still references core.wasm"; exit 1; }

# Size pass on the linked module. The libraries are compiled with -O3; -Oz here only shrinks the
# wasm (about 6%) and measured no slower (VP8+Vorbis transcode of the test clip: 1.40 s either way).
WASM_OPT="$(dirname "$(command -v emcc)")/../bin/wasm-opt"
[ -x "$WASM_OPT" ] || WASM_OPT="$EMSDK/upstream/bin/wasm-opt"
"$WASM_OPT" -Oz --enable-simd --enable-bulk-memory --enable-bulk-memory-opt --enable-nontrapping-float-to-int \
  --enable-sign-ext --enable-mutable-globals "$OUT/core.wasm" -o "$OUT/core.wasm"
# The published files must not carry paths of the machine that built them.
if grep -a -q -e "$ROOT" -e "$HOME" "$OUT/core.wasm" "$OUT/core.js"; then
  echo "core.wasm / core.js contain a local path ($ROOT or $HOME)"; exit 1
fi
node "$ROOT/build/size-report.mjs"
