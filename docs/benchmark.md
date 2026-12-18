# Benchmark: a 2.7 GB video

Measured 2026-12-18 with [bench/run.mjs](../bench/run.mjs). Raw results: [bench/results-2026-12-18.jsonl](../bench/results-2026-12-18.jsonl).

**Machine:** Apple M4, 16 GB RAM, macOS 15; Google Chrome (stable), headless, a fresh profile per job.
**Input:** 2.71 GB MP4, 14 min 30 s, 1920×1080 30 fps H.264 (25 Mbit/s) + AAC-LC stereo. Made from a public-domain NASA Apollo 11 clip (`tests/fixtures/apollo11-clip.mp4`), looped, scaled up and with film grain added so it does not compress away:

```sh
ffmpeg -stream_loop -1 -i tests/fixtures/apollo11-clip.mp4 -t 870 \
  -vf "scale=1920:1080:flags=bicubic,noise=alls=12:allf=t,format=yuv420p" -r 30 \
  -c:v h264_videotoolbox -b:v 36M -maxrate 36M -bufsize 72M -profile:v high \
  -c:a aac -b:a 192k -movflags +faststart apollo11-1080p.mp4
```

**Memory** is the resident memory of all Chrome processes together (browser, renderer with the page and the engine's worker, GPU, utilities), sampled every 0.5 s. An idle Chrome with the page open uses about 600 MB of that.

| Job | Arguments | Time | Peak memory (all Chrome) | Peak renderer |
|---|---|---|---|---|
| Remux to MKV | `-c copy out.mkv` | 13 s | 813 MB | 353 MB |
| Remux to MP4, index moved to the front | `-c copy -movflags +faststart out.mp4` | 17 s | 879 MB | 371 MB |
| Extract audio to MP3 | `-vn -c:a libmp3lame -b:a 192k out.mp3` | 10 s | 811 MB | 297 MB |
| Re-encode to H.264 (browser encoder) + AAC | `-c:v h264 -b:v 6M -c:a aac -b:a 160k out.mp4` | 8 min 14 s (53 fps) | 891 MB | 364 MB |
| **Before:** remux to MKV with ffmpeg.wasm 0.12 (single-threaded core, output in wasm memory) | `-c copy out.mkv` | no result after 29 min | 4.1 GB, then its worker stopped (memory fell back to idle, no output, no error) | 3.97 GB |

Outputs were checked in the page with `engine.probe()`: durations and streams match the input. (The MP3 is 798 s long because the input's audio track is: the source clip has slightly less audio than video per loop.)

With xformat-av, memory does not grow with the file: the output is written to disk (OPFS) by position and the input is read from the `File` as needed. With the earlier engine, the whole output is kept in wasm memory, which can never exceed 4 GB and in practice crashes long before.

Reproduce:

```sh
npm install && npx playwright install chrome   # if Chrome is not installed
node bench/run.mjs apollo11-1080p.mp4 remux-mkv remux-mp4 to-mp3 to-h264
# the comparison needs @ffmpeg/ffmpeg 0.12 unpacked somewhere:
OLD_FFMPEG_PKG=path/to/node_modules/@ffmpeg/ffmpeg node bench/run.mjs apollo11-1080p.mp4 old-remux-mkv
```
