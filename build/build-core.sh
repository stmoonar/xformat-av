#!/usr/bin/env bash
# Compile the processing loop and link everything into dist/core.js + dist/core.wasm.
set -euo pipefail
source "$(dirname "$0")/env.sh"
OUT="$ROOT/dist"; mkdir -p "$OUT"
EXPORTS='["_xf_open","_xf_step","_xf_close","_xf_error","_xf_set_log_level","_xf_event_ost","_xf_frame_data","_xf_frame_size","_xf_frame_width","_xf_frame_height","_xf_frame_pts_us","_xf_frame_duration_us","_xf_out_time_us","_xf_ost_info","_xf_free","_xf_set_extradata","_xf_push_packet","_xf_probe","_xf_ist_info","_xf_ist_extradata","_xf_set_js_decoder","_xf_packet_data","_xf_packet_size","_xf_packet_pts_us","_xf_packet_duration_us","_xf_push_audio","_xf_js_decoder_done","_malloc","_free"]'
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
ls -la "$OUT"/core.*
