#!/usr/bin/env bash
# Input-format matrix fixtures (mx-*): one small file per container × codec combination the engine reads,
# all derived from apollo11-clip.mp4 (public domain, NASA) with the host's ffmpeg. No synthetic sources.
# Used by tests/browser/input-matrix.test.js. Run from anywhere: bash tests/fixtures/make-matrix.sh
#
# Not made, because the host ffmpeg (Homebrew 9.1) has no encoder for them: Theora (no libtheora), AMR-NB/WB
# (no libopencore-amr), VP6, WMV3 / VC-1, SVQ3, WMA Pro. DV is left out on purpose: DV25 is a fixed
# 25 Mbit/s at 720×480, so even one second is about 3.6 MB.
set -euo pipefail
cd "$(dirname "$0")"
SRC=apollo11-clip.mp4
FF=(ffmpeg -hide_banner -loglevel error -y)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# 3 s of the clip from 2 s (moving picture + speech), no metadata
cut() { "${FF[@]}" -ss 2 -t "${T:-3}" -i "$SRC" -map_metadata -1 "$@"; }
SMALL=(-vf scale=160:90)

# ---- AVI: decode times only (no PTS), so B-frames need the decoder to make up timestamps
cut -c:v mpeg4 -vtag xvid -bf 2 -g 30 -q:v 8 -c:a libmp3lame -b:a 48k mx-mpeg4-xvid-mp3.avi
cut -c:v msmpeg4 -q:v 8 -c:a ac3 -ar 48000 -b:a 64k mx-msmpeg4v3-ac3.avi
cut "${SMALL[@]}" -c:v mjpeg -q:v 12 -c:a pcm_s16le -ar 8000 -ac 1 mx-mjpeg-pcm.avi
cut -c:v libx264 -bf 3 -crf 32 -c:a libmp3lame -b:a 48k mx-h264-mp3.avi
cut -c:v msmpeg4v2 -q:v 8 -c:a adpcm_ima_wav -ar 11025 -ac 1 mx-msmpeg4v2-adpcm.avi
T=2 cut -vf scale=160:88 -c:v msvideo1 -c:a pcm_u8 -ar 8000 -ac 1 mx-msvideo1-u8.avi

# ---- FLV
cut -c:v flv -q:v 8 -c:a libmp3lame -ar 22050 -b:a 48k mx-flv1-mp3.flv
cut -c:v libx264 -bf 3 -crf 32 -c:a aac -ar 44100 -b:a 48k mx-h264-aac.flv

# ---- ASF
cut -c:v wmv2 -q:v 8 -c:a wmav2 -b:a 48k mx-wmv2-wmav2.wmv
cut -c:v wmv1 -q:v 8 -c:a wmav1 -ar 11025 -ac 1 -b:a 32k mx-wmv1-wmav1.asf

# ---- MPEG-TS / MPEG-PS / raw MPEG video
cut -c:v libx264 -bf 3 -g 30 -crf 32 -c:a aac -b:a 48k mx-h264-aac.ts
cut -c:v libx265 -crf 32 -x265-params log-level=error -c:a ac3 -ar 48000 -b:a 64k mx-hevc-ac3.ts
cut -c:v mpeg2video -bf 2 -g 15 -q:v 8 -c:a mp2 -ar 48000 -b:a 64k mx-mpeg2-mp2.ts
# timestamps that wrap around 2^33 (95443.7 s) about 1.5 s into the file (the muxer adds 1.4 s of its own)
cut -c:v libx264 -bf 3 -g 30 -crf 32 -c:a aac -b:a 48k -output_ts_offset 95440.8 mx-h264-aac-wrap.ts
# a stream copy cut that starts on a non-key frame (as a capture or a careless cutter leaves it)
# (key frames every 2 s; the TS muxer starts at 1.4 s, so -ss 2.4 is 1 s into the picture)
T=6 cut -c:v libx264 -bf 3 -g 30 -sc_threshold 0 -crf 32 -c:a aac -b:a 48k "$TMP/long.ts"
"${FF[@]}" -i "$TMP/long.ts" -ss 2.4 -t 3 -c copy -copyinkf mx-h264-midgop.ts
cut -r 25 -c:v mpeg1video -bf 2 -q:v 8 -c:a mp2 -b:a 64k -f mpeg mx-mpeg1-mp2.mpg
cut -c:v mpeg2video -bf 2 -g 15 -q:v 8 -c:a ac3 -ar 48000 -b:a 64k -f vob mx-mpeg2-ac3.vob
cut -an -c:v mpeg2video -bf 2 -g 15 -q:v 8 -f mpeg2video mx-mpeg2.m2v
cut -an -c:v mpeg4 -bf 2 -g 30 -q:v 8 -f m4v mx-mpeg4.m4v

# ---- Matroska / WebM
cut -c:v libvpx -b:v 200k -c:a vorbis -strict -2 -ac 2 -q:a 2 mx-vp8-vorbis.webm
cut -c:v libvpx-vp9 -b:v 150k -deadline realtime -cpu-used 8 -c:a libopus -b:a 32k mx-vp9-opus.webm
cut -c:v libx264 -bf 3 -crf 32 -r 12 -c:a flac -ac 1 mx-h264-flac-12fps.mkv
cut -c:v libx265 -crf 32 -x265-params log-level=error -c:a eac3 -ar 48000 -b:a 64k mx-hevc-eac3.mkv
T=2 cut -c:v libx264 -crf 32 -c:a dca -strict -2 -ar 48000 -b:a 320k mx-h264-dts.mkv
# audio starts 0.5 s after the video
cut -c:v libx264 -crf 32 -c:a libopus -b:a 32k "$TMP/opus.mkv"
"${FF[@]}" -i "$TMP/opus.mkv" -itsoffset 0.5 -i "$TMP/opus.mkv" -map 0:v -map 1:a -c copy mx-h264-opus-delay.mkv

# ---- MP4 / MOV / 3GP
cut -c:v libx264 -crf 32 -c:a aac -ac 6 -ar 48000 -b:a 128k mx-h264-aac51.mp4
cut -c:v libx264 -crf 32 -r 30000/1001 -c:a aac -ar 11025 -ac 1 -b:a 24k mx-h264-2997fps.mp4
# variable frame rate: 15 fps for the first second, then every third frame
cut -vf "select='lt(n\,15)+not(mod(n\,3))'" -fps_mode vfr -c:v libx264 -crf 32 -c:a aac -b:a 48k mx-h264-vfr.mp4
# a stream copy cut of a B-frame file: edit list, first packets before time 0
T=6 cut -c:v libx264 -bf 3 -g 60 -crf 32 -c:a aac -b:a 48k "$TMP/long.mp4"
"${FF[@]}" -ss 1.5 -i "$TMP/long.mp4" -t 3 -c copy mx-h264-editlist.mp4
"${FF[@]}" -ss 1.5 -i "$TMP/long.mp4" -t 3 -c copy mx-h264-cut.mkv
T=2 cut -vf scale=128:72 -c:v prores_ks -profile:v 0 -c:a pcm_s16le -ar 8000 -ac 1 mx-prores-pcm.mov
T=2 cut "${SMALL[@]}" -c:v mjpeg -q:v 12 -c:a alac -ac 1 mx-mjpeg-alac.mov
T=2 cut -vf scale=64:36 -r 5 -c:v qtrle -c:a pcm_s24be -ar 8000 -ac 1 mx-qtrle-s24.mov
T=2 cut "${SMALL[@]}" -c:v svq1 -c:a adpcm_ima_qt -ac 1 mx-svq1-ima.mov
T=2 cut -vf scale=128:72 -c:v cinepak -c:a pcm_mulaw -ar 8000 -ac 1 mx-cinepak-ulaw.mov
# odd picture sizes: H.264 4:2:0 output needs even ones (crop rounds to the chroma grid, so convert first)
cut -vf format=yuv444p,crop=161:91 -c:v libx264 -crf 32 -c:a aac -b:a 48k mx-h264-444-odd.mp4
T=2 cut -an -vf format=yuv422p,crop=160:91 -c:v libx264 -crf 32 mx-h264-422-oddh.mp4
# HEVC tagged hvc1 (as iPhones write it); stream copy must keep the tag
cut -c:v libx265 -tag:v hvc1 -crf 32 -x265-params log-level=error -c:a aac -b:a 48k mx-hevc-hvc1.mp4
cut -vf "scale=176:99,pad=176:144:0:22" -c:v h263 -q:v 8 -c:a aac -ar 8000 -ac 1 -b:a 16k mx-h263-aac.3gp

# ---- audio only
A() { "${FF[@]}" -ss 2 -t "${T:-3}" -i "$SRC" -vn -map_metadata -1 "$@"; }
A -c:a pcm_s16le -ar 11025 -ac 1 mx-s16-11k.wav
A -c:a pcm_f32le -ar 8000 -ac 1 mx-f32.wav
A -c:a pcm_mulaw -ar 8000 -ac 1 mx-ulaw.wav
A -c:a adpcm_ima_wav -ac 1 mx-ima-adpcm.wav
A -c:a adpcm_ms mx-ms-adpcm.wav
A -c:a pcm_s24le -ar 8000 -ac 1 mx-s24.w64
A -c:a pcm_s16be -ar 11025 -ac 1 mx-s16be.aiff
A -c:a alac -ar 11025 -ac 1 mx-alac.caf
A -c:a flac -sample_fmt s32 -bits_per_raw_sample 24 -ar 11025 -ac 1 mx-flac24.flac
A -c:a vorbis -strict -2 -q:a 2 mx-vorbis.ogg
A -c:a libopus -b:a 32k mx-opus.opus
A -c:a ac3 -ac 6 -ar 48000 -b:a 192k mx-ac3-51.ac3
A -c:a eac3 -ar 48000 -b:a 64k mx-eac3.eac3
T=2 A -c:a dca -strict -2 -ar 48000 -b:a 320k mx-dts.dts
A -c:a aac -b:a 48k mx-aac-lc.aac
A -c:a copy mx-he-aac.aac
A -c:a aac_at -profile:a 28 -ar 44100 -b:a 32k mx-he-aac-v2.m4a
A -c:a wmav2 -b:a 48k mx-wmav2.wma
A -c:a alac -ar 11025 -ac 1 mx-alac.m4a
A -c:a libmp3lame -ar 8000 -ac 1 -b:a 16k mx-mp3-8k.mp3
A -c:a mp2 -b:a 64k mx-mp2.mp2

ls -l mx-* | awk '{s+=$5; printf "%8d  %s\n", $5, $9} END {printf "%8d  total\n", s}'
