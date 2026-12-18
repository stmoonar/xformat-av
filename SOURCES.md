# Sources and how to rebuild core.wasm

`dist/core.wasm` and `dist/core.js` are built from the sources below with the scripts in [build/](build). Nothing else goes into them. The engine's own source (`src/`) and the build scripts (`build/`) are included in the npm package; the third-party sources are downloaded by `build/fetch.sh` from the URLs below and checked against the SHA-256. Versions are pinned in [build/versions.env](build/versions.env) and every download is checked against [build/sources.sha256](build/sources.sha256).

| Component | Version | License | Source | SHA-256 |
|---|---|---|---|---|
| FFmpeg libraries | 9.1 | LGPL-2.1-or-later | https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz | `1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433` |
| libvpx | 1.17.0 | BSD-3-Clause (+ patent grant) | https://github.com/webmproject/libvpx/archive/refs/tags/v1.17.0.tar.gz | `1020f184046187baa2985dbde38e0691f49c44088bca7a1842b0236c6081dc0a` |
| LAME | 3.100 | LGPL-2.0-or-later | https://downloads.sourceforge.net/project/lame/lame/3.100/lame-3.100.tar.gz | `ddfe36cab873794038ae2c1210557ad34857a4b6bdc515785d1da9e175b1da1e` |
| libogg | 1.3.6 | BSD-3-Clause | https://downloads.xiph.org/releases/ogg/libogg-1.3.6.tar.xz | `5c8253428e181840cd20d41f3ca16557a9cc04bad4a3d04cce84808677fa1061` |
| libvorbis | 1.3.7 | BSD-3-Clause | https://downloads.xiph.org/releases/vorbis/libvorbis-1.3.7.tar.xz | `b33cc4934322bcbf6efcbacf49e3ca01aadbea4114ec9589d1b1e9d20f72954b` |
| Opus | 1.6.1 | BSD-3-Clause | https://downloads.xiph.org/releases/opus/opus-1.6.1.tar.gz | `6ffcb593207be92584df15b32466ed64bbec99109f007c82205f0194572411a1` |
| zlib | 1.4 | Zlib | https://github.com/madler/zlib/archive/refs/tags/v1.4.tar.gz | `4331355048e286908260fdbeaa0b8cf75ceaf2907c75855a093a6487c7032aaa` |
| cJSON | 1.7.19 | MIT | https://github.com/DaveGamble/cJSON/archive/refs/tags/v1.7.19.tar.gz | `7fa616e3046edfa7a28a32d5f9eacfd23f92900fe1f8ccd988c1662f30454562` |

The engine's own code is [src/c/xfav.c](src/c/xfav.c) (the processing loop) and [src/js/](src/js) (Worker, file system, argument translation), under LGPL-2.1-or-later like the rest of this package.

## Build configuration

- Compiler: Emscripten 7.0.5, `-O3 -msimd128`, no threads, then `wasm-opt -Oz` on the linked module.
- FFmpeg libraries are configured with `--disable-everything` and only the components listed in [build/components.sh](build/components.sh). The build stops unless FFmpeg's configure reports `License: LGPL version 2.1 or later`; `--enable-gpl`, `--enable-nonfree`, x264, x265 and OpenH264 are never used.
- libvpx: VP8 encoder only. LAME: encoder only. Opus, libvorbis: used for encoding. zlib: PNG. cJSON: job descriptions.
- Full flags: [build/build-libs.sh](build/build-libs.sh), [build/build-ffmpeg.sh](build/build-ffmpeg.sh), [build/build-core.sh](build/build-core.sh). The FFmpeg configure output of the published build is in [docs/ffmpeg-configure.txt](docs/ffmpeg-configure.txt).

## Rebuild

On macOS or Linux with git, curl, make, pkg-config, Python 3 and Node 20+:

```sh
npm pack xformat-av && tar xzf xformat-av-*.tgz && cd package   # or a clone of the repository
bash build/setup-emsdk.sh   # installs Emscripten 7.0.5 into .toolchain/
npm run build               # download + verify sources, build libraries, link core.wasm
```

The result is in `dist/`. To use your own build in place of the published one, serve your `core.wasm` and pass its URL: `createEngine({ wasmURL })`. The JavaScript side does not need to change as long as the exported functions are the same.

If a download URL stops working, the same files are available from each project's release archive; the SHA-256 above identifies the exact file.
