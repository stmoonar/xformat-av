# xformat-av

Convert, cut and filter audio and video in the browser with a small WebAssembly engine.

- **Single-threaded.** Needs no `SharedArrayBuffer`, so no COOP/COEP headers: it works on pages with ads, embeds and other cross-origin content.
- **Writes the output to disk, not to memory.** Results go straight into the Origin Private File System (OPFS) by position, from a Worker. Inputs are read from the `File` as needed. A multi-gigabyte video is processed with a few hundred MB of memory (see [Benchmark](#benchmark)).
- **H.264 is encoded by the browser.** The engine hands frames to the browser's own encoder (WebCodecs `VideoEncoder`, usually hardware-accelerated). It ships no H.264 encoder.
- **AAC is decoded by the browser** when it can (`AudioDecoder`), with a built-in decoder as fallback.
- **9.5 MB of wasm (2.5 MB with brotli)**, loaded on first use and cached by the browser.
- LGPL-2.1-or-later. No GPL components.

It was built for [xFormat.space](https://xformat.space), which uses it when the browser cannot read a file itself (AVI, WMV, FLV, old codecs) and for operations the browser has no API for.

## Install

```sh
npm install xformat-av
```

## Quick start

```js
import { createEngine } from "xformat-av";

const engine = await createEngine({
  onDownloadProgress: (loaded, total) => console.log(`engine ${loaded}/${total}`),
});

// `file` is a File from <input type="file"> or drag and drop.
const task = engine.exec(
  ["-i", file.name, "-c:v", "h264", "-b:v", "4M", "-c:a", "aac", "-b:a", "192k", "out.mp4"],
  { inputs: [file], duration: 120, onProgress: ({ ratio }) => console.log(Math.round(ratio * 100) + "%") },
);
// task.cancel() stops it; an AbortSignal works too ({ signal }).

const { file: result } = await task;   // a File backed by OPFS
const url = URL.createObjectURL(result);
// ... download or play it, then:
URL.revokeObjectURL(url);
await engine.release(result);          // deletes the temporary file
```

Call `engine.sweep()` once when your page starts. It deletes results left behind by tabs that were closed before `release()` (by default those older than 6 hours).

### Hosting the files

`createEngine()` starts the worker with `new Worker(new URL("./worker.js", import.meta.url))` and loads `new URL("./core.wasm", import.meta.url)`. Vite, webpack 5 and Parcel recognise both and copy the files into your build. If your setup does not, serve these files from one folder and pass their URLs:

```
dist/worker.js  dist/core.js  dist/opfsfs.js  dist/core.wasm
```

```js
createEngine({ workerURL: "/av/worker.js", wasmURL: "/av/core.wasm" });
```

Serve `core.wasm` as `application/wasm` with compression (brotli or gzip).

## API

TypeScript types are in [index.d.ts](index.d.ts).

| | |
|---|---|
| `createEngine(options)` | Starts a module Worker and compiles the engine. |
| `engine.exec(args, options)` | Runs a job given as command-line style arguments. The input names in `args` refer to `options.inputs` by `File.name`. The last argument is the output name; its extension picks the container. Returns a promise of `{ file, files, logs, onDisk }`, with `.cancel()`. |
| `engine.run(spec, options)` | Runs a job description (`JobSpec`) built in code. |
| `engine.probe(files)` | Container, duration and streams of each file, without converting. |
| `engine.release(file)` | Deletes the OPFS file behind a result. |
| `engine.sweep({ olderThanMs })` | Deletes old results. |
| `engine.canEncodeH264({ width, height })` | Whether this browser can encode H.264 at that size. |
| `engine.terminate()` | Stops the worker. |

Errors are `EngineError` with a `code`:

| code | meaning |
|---|---|
| `exit` | The job failed (unreadable input, unsupported codec, bad filter). `logs` has the details. |
| `aborted` | Cancelled. The partial output is already deleted. |
| `no-space` | The disk quota filled up while writing. The partial output is deleted. |
| `no-h264-encoder` | The job encodes H.264 and the browser has no encoder for it. |
| `unsupported-arg` | An argument the engine does not support (`arg` names it). Nothing is run. |
| `load-failed` | `core.wasm` could not be loaded. |

### Without OPFS

When the browser has no OPFS sync access handles (very old browsers), the output is kept in memory and `onDisk` is `false`. Inputs are still read from disk. Keep outputs small (a few hundred MB) in that case.

## What it can do

**Read** (containers): MP4 / MOV / M4A / 3GP, Matroska / WebM, AVI, FLV, ASF (WMV / WMA), MPEG-TS, MPEG-PS, raw MPEG video, Ogg, MP3, AAC (ADTS), AC-3 / E-AC-3, DTS, WAV / W64, AIFF, CAF, FLAC, AMR, GIF, PNG.

**Decode**: H.264, HEVC, MPEG-4 Part 2 (incl. MS-MPEG4 / DivX / Xvid), H.263, FLV1, VP6, VP8, VP9, MPEG-1/2, WMV1/2/3, VC-1, Theora, ProRes, MJPEG, DV, SVQ1/3, Cinepak, MS Video 1, QuickTime RLE, raw video, PNG, GIF, BMP, WebP; AAC (incl. HE-AAC), MP1/2/3, AC-3, E-AC-3, DTS, WMA v1/v2/Pro, Vorbis, Opus, FLAC, ALAC, AMR-NB/WB, PCM, IMA / MS ADPCM.

**Encode**: H.264 (by the browser), VP8, AAC-LC, MP3, Vorbis, Opus, FLAC, PCM, PNG, GIF.

**Write**: MP4, MOV, M4A, Matroska / WebM, AVI, FLV, MP3, AAC (ADTS), WAV, Ogg, Opus, FLAC, GIF, PNG image stream.

**Filters**: `scale crop pad setsar fps format transpose hflip vflip setpts select split palettegen paletteuse concat trim null aresample aformat anullsrc aevalsrc atrim atempo asetrate volume alimiter afade areverse anull asetpts asplit`. Rotated phone videos are turned upright automatically, and `-c copy` keeps the rotation tag.

### Supported arguments

Anything not listed here is rejected with `unsupported-arg`, so a missing feature never gives a silently different result.

| | |
|---|---|
| Inputs | `-i`, `-ss` (before `-i`), `-t`, `-f`, `-loop 1`, `-framerate`, `-stream_loop` |
| Streams | `-map` (incl. `[label]`, `0:v:0`, `-0:s`, `?`), `-an -vn -sn -dn`, `-shortest`, `-frames:v` / `-vframes` |
| Codecs | `-c` / `-codec`, `-c:v` / `-vcodec`, `-c:a` / `-acodec`, `-c:s`, `-c:d`, `copy` |
| Video | `-b:v`, `-maxrate`, `-bufsize`, `-crf`, `-g`, `-r`, `-pix_fmt`, `-tag:v`, `-vf` / `-filter:v`, `-fps_mode` / `-vsync`, `-color_primaries`, `-color_trc`, `-colorspace`, `-deadline`, `-cpu-used`, `-tune stillimage` |
| Audio | `-b:a`, `-q:a`, `-ar`, `-af` / `-filter:a` |
| Graph | `-filter_complex` / `-lavfi` |
| Output | `-t`, `-f`, `-movflags`, `-id3v2_version`, `-map_metadata`, `-metadata[:s:…]`, `-disposition` |
| Ignored | `-y -n -hide_banner -nostdin -nostats -loglevel -threads`; `-preset` gives a warning |

For H.264 use `-c:v h264` (`libx264` is accepted as an alias). `-crf` with H.264 asks the browser for constant-quality mode when it supports it, otherwise a bitrate is chosen from the frame size.

## Browser support

Chrome / Edge 102+, Firefox 114+, Safari 16.4+ (module Workers and OPFS sync access handles). H.264 output also needs a WebCodecs `VideoEncoder` for H.264: Chrome / Edge 94+, Safari 16.4+, Firefox 130+ on desktop. Check with `engine.canEncodeH264()`.

## Benchmark

A 2.71 GB, 14.5-minute 1080p video in desktop Chrome (Apple M4), memory of all Chrome processes together (about 600 MB of it is Chrome itself):

| Job | Time | Peak memory |
|---|---|---|
| Remux MP4 → MKV | 13 s | 813 MB |
| Remux MP4 → MP4 with `+faststart` | 17 s | 879 MB |
| Audio → MP3 | 10 s | 811 MB |
| Re-encode to H.264 (browser encoder) + AAC | 8 min 14 s | 891 MB |
| Same remux with an earlier engine that keeps the output in wasm memory | no result after 29 min | 4.1 GB, then its worker stopped |

Method and raw numbers: [docs/benchmark.md](docs/benchmark.md).

## How it works

The engine is a C processing loop (`src/c/xfav.c`) over the libavformat / libavcodec / libavfilter libraries, compiled with Emscripten without threads. JavaScript calls it one step at a time from a Worker: each step reads a packet, decodes, filters, encodes and writes. When a frame must go to the browser's H.264 encoder, or an AAC packet to the browser's decoder, the step returns and the Worker does that and feeds the result back. Cancel is checked between steps.

The output file system (`src/js/opfsfs.js`) writes to pre-opened OPFS `FileSystemSyncAccessHandle`s at the file position the muxer asks for, so moving the MP4 index to the front (`-movflags +faststart`) also works without memory.

## License

This package is licensed under the **GNU Lesser General Public License v2.1 or later** ([LICENSE](LICENSE)).

`core.wasm` is built from the FFmpeg libraries (libavcodec, libavformat, libavfilter, libavutil, libswscale, libswresample; LGPL-2.1-or-later, configured without `--enable-gpl` or `--enable-nonfree`) and from LAME (LGPL), libvpx, Opus, libogg, libvorbis (BSD), zlib (zlib license) and cJSON (MIT). Their license texts are in [LICENSES/](LICENSES). The exact versions, download URLs, checksums and build steps are in [SOURCES.md](SOURCES.md): you can rebuild `core.wasm` from source and use your own build with `createEngine({ wasmURL })`.

### Patents

Some formats this package reads or writes may be covered by patents in some countries (for example the AAC and HEVC decoders, and the AAC-LC encoder). The LGPL gives no patent license. Whether you need one depends on your country and on how you distribute your product; check before shipping commercially. H.264 encoding is done by the browser and is not part of this package.
