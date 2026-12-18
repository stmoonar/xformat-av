# Test fixtures

Real public-domain / CC0 material only (copied from the xFormat.space test fixtures). No generated or synthetic media.

| File | Source | License | Notes |
| --- | --- | --- | --- |
| `apollo11-clip.mp4` | [NASA Image and Video Library: Apollo_11_Intro_720p](https://images.nasa.gov/details/Apollo_11_Intro_720p) (`~mobile.mp4`), 8 s from 0:20, stream copy | Public domain (NASA) | H.264 320×180 + AAC 22.05 kHz stereo |
| `apollo11-clip.mov` | `apollo11-clip.mp4` remuxed (stream copy) | Public domain (NASA) | Same streams in a MOV container |
| `apollo11-clip.mp3` | Audio of `apollo11-clip.mp4`, MP3 96 kb/s | Public domain (NASA) | |
| `apollo11-clip-portrait.mp4` | `apollo11-clip.mp4` cropped to 100×180, 4 s, re-encoded | Public domain (NASA) | Different size, for concat tests |
| `apollo11-clip-rot90.mp4` | `apollo11-clip.mp4` with a 90° display rotation tag (`-display_rotation 90 -c copy`), pixels unchanged | Public domain (NASA) | Rotated phone video: autorotate and tag copy |
| `cake-small.png` | Derived from [Wikimedia Commons: "25 Jahre Wikipedia"-Torte.jpg](https://commons.wikimedia.org/wiki/File:%2225_Jahre_Wikipedia%22-Torte.jpg), resized to 320 px | CC0 | Still picture for picture + audio → video |
| `apollo11-clip.gif` | `apollo11-clip.mp4`: `ffmpeg -ss 1 -t 2 -i … -vf "fps=10,scale=160:-1:flags=lanczos"` | Public domain (NASA) | 160×90, 2 s animated GIF, for GIF → MP4 |
| `apollo11-clip-hevc.avi` | `apollo11-clip.mp4` re-encoded: `-c:v libx265 -x265-params bframes=4 -tag:v HEVC -crf 30 -c:a libmp3lame -b:a 96k` | Public domain (NASA) | HEVC with B-frames in AVI: the container keeps only decode times, so the last frames out of the decoder have no timestamp |

## Input-format matrix (`mx-*`)

Made by [`make-matrix.sh`](make-matrix.sh) (commands for every file are there) from `apollo11-clip.mp4`, 2–3 s from 0:02, with the host's ffmpeg (Homebrew 9.1). Public domain (NASA), like the source. Used by `tests/browser/input-matrix.test.js`. 60 files, about 3.3 MB.

Not made (no encoder in the host ffmpeg): Theora, AMR-NB/WB, VP6, WMV3 / VC-1, SVQ3, WMA Pro. DV: left out on purpose (25 Mbit/s at 720×480, about 3.6 MB a second).

| File | Container: codecs | Edge case | KB |
| --- | --- | --- | --- |
| `mx-mpeg4-xvid-mp3.avi` | AVI: MPEG-4 Part 2 (XVID) + MP3 | B-frames, decode times only | 63 |
| `mx-msmpeg4v3-ac3.avi` | AVI: MS-MPEG4v3 (DIV3) + AC-3 48 kHz | audio time base = one AC-3 frame (4/125) | 67 |
| `mx-mjpeg-pcm.avi` | AVI: MJPEG 160×90 + PCM s16le 8 kHz mono | full-range YUV; channel layout not stated | 112 |
| `mx-h264-mp3.avi` | AVI: H.264 + MP3 | B-frames, decode times only | 45 |
| `mx-msmpeg4v2-adpcm.avi` | AVI: MS-MPEG4v2 + IMA ADPCM 11.025 kHz mono | | 60 |
| `mx-msvideo1-u8.avi` | AVI: MS Video 1 160×88 + PCM u8 8 kHz mono | RGB555 source | 51 |
| `mx-flv1-mp3.flv` | FLV: Sorenson H.263 + MP3 | | 57 |
| `mx-h264-aac.flv` | FLV: H.264 + AAC 44.1 kHz | B-frames (composition offsets) | 35 |
| `mx-wmv2-wmav2.wmv` | ASF: WMV2 + WMA v2 | video starts at 46 ms | 60 |
| `mx-wmv1-wmav1.asf` | ASF: WMV1 + WMA v1 11.025 kHz mono | | 47 |
| `mx-h264-aac.ts` | MPEG-TS: H.264 + AAC | B-frames; starts at 1.4 s | 49 |
| `mx-hevc-ac3.ts` | MPEG-TS: HEVC + AC-3 | open GOP | 58 |
| `mx-mpeg2-mp2.ts` | MPEG-TS: MPEG-2 + MP2 48 kHz | B-frames, open GOP | 91 |
| `mx-h264-aac-wrap.ts` | MPEG-TS: H.264 + AAC | timestamps wrap around 2^33 about 1.5 s in | 49 |
| `mx-h264-midgop.ts` | MPEG-TS: H.264 + AAC | stream copy cut: starts on a non-key frame, no SPS/PPS until the key frame 1 s in | 46 |
| `mx-mpeg1-mp2.mpg` | MPEG-PS: MPEG-1 25 fps + MP2 | B-frames | 98 |
| `mx-mpeg2-ac3.vob` | MPEG-PS (VOB): MPEG-2 + AC-3 | B-frames, open GOP | 76 |
| `mx-mpeg2.m2v` | raw MPEG-2 video | no container timestamps | 49 |
| `mx-mpeg4.m4v` | raw MPEG-4 Part 2 video | B-frames, no container timestamps | 31 |
| `mx-vp8-vorbis.webm` | WebM: VP8 + Vorbis | | 92 |
| `mx-vp9-opus.webm` | WebM: VP9 + Opus | | 63 |
| `mx-h264-flac-12fps.mkv` | MKV: H.264 12 fps + FLAC mono | B-frames, odd frame rate | 135 |
| `mx-hevc-eac3.mkv` | MKV: HEVC + E-AC-3 | open GOP | 39 |
| `mx-h264-dts.mkv` | MKV: H.264 + DTS (2 s) | | 92 |
| `mx-h264-opus-delay.mkv` | MKV: H.264 + Opus | audio starts 0.5 s after the video | 26 |
| `mx-h264-cut.mkv` | MKV: H.264 + AAC | stream copy cut of a B-frame file | 46 |
| `mx-h264-aac51.mp4` | MP4: H.264 + AAC 5.1 48 kHz | 6 channels (upmixed from stereo) | 39 |
| `mx-h264-2997fps.mp4` | MP4: H.264 29.97 fps + AAC 11.025 kHz mono | NTSC frame rate | 27 |
| `mx-h264-vfr.mp4` | MP4: H.264 + AAC | variable frame rate (15 fps, then 5 fps) | 33 |
| `mx-h264-editlist.mp4` | MP4: H.264 + AAC | stream copy cut: edit list, negative decode times | 48 |
| `mx-prores-pcm.mov` | MOV: ProRes Proxy 128×72 + PCM s16le 8 kHz mono (2 s) | | 81 |
| `mx-mjpeg-alac.mov` | MOV: MJPEG 160×90 + ALAC mono (2 s) | | 125 |
| `mx-qtrle-s24.mov` | MOV: QuickTime RLE 64×36 5 fps + PCM s24be 8 kHz (2 s) | RGB source | 108 |
| `mx-svq1-ima.mov` | MOV: SVQ1 160×90 + IMA ADPCM QT (2 s) | 4:1:0 chroma | 117 |
| `mx-cinepak-ulaw.mov` | MOV: Cinepak 128×72 + µ-law 8 kHz (2 s) | | 133 |
| `mx-h263-aac.3gp` | 3GP: H.263 176×144 + AAC 8 kHz mono | codec SAR 12:11, container SAR 1:1 | 24 |
| `mx-h264-444-odd.mp4` | MP4: H.264 4:4:4 161×91 + AAC | odd width and height (H.264 4:2:0 output needs even) | 27 |
| `mx-h264-422-oddh.mp4` | MP4: H.264 4:2:2 160×91 (2 s) | odd height | 6 |
| `mx-hevc-hvc1.mp4` | MP4: HEVC tagged `hvc1` + AAC | stream copy must keep the tag | 36 |
| `mx-s16-11k.wav` | WAV: PCM s16le 11.025 kHz mono | channel layout not stated | 64 |
| `mx-f32.wav` | WAV: PCM float 8 kHz mono | | 93 |
| `mx-ulaw.wav` | WAV: µ-law 8 kHz mono | | 23 |
| `mx-ima-adpcm.wav` | WAV: IMA ADPCM 22.05 kHz mono | | 33 |
| `mx-ms-adpcm.wav` | WAV: MS ADPCM 22.05 kHz stereo | | 66 |
| `mx-s24.w64` | W64: PCM s24le 8 kHz mono | | 70 |
| `mx-s16be.aiff` | AIFF: PCM s16be 11.025 kHz mono | | 64 |
| `mx-alac.caf` | CAF: ALAC 11.025 kHz mono | | 70 |
| `mx-flac24.flac` | FLAC 24-bit 11.025 kHz mono | | 79 |
| `mx-vorbis.ogg` | Ogg: Vorbis | | 17 |
| `mx-opus.opus` | Ogg: Opus | | 11 |
| `mx-ac3-51.ac3` | raw AC-3 5.1 | 6 channels | 70 |
| `mx-eac3.eac3` | raw E-AC-3 | | 23 |
| `mx-dts.dts` | raw DTS (2 s) | | 78 |
| `mx-aac-lc.aac` | ADTS: AAC-LC 22.05 kHz | | 18 |
| `mx-he-aac.aac` | ADTS: HE-AAC (SBR) 22.05 kHz | copied from the source, not re-encoded | 28 |
| `mx-he-aac-v2.m4a` | M4A: HE-AAC v2 (SBR + PS) 44.1 kHz | | 13 |
| `mx-wmav2.wma` | ASF: WMA v2 | | 22 |
| `mx-alac.m4a` | M4A: ALAC 11.025 kHz mono | | 70 |
| `mx-mp3-8k.mp3` | MP3: MPEG-2.5 8 kHz mono | | 6 |
| `mx-mp2.mp2` | MPEG audio layer II | | 23 |
