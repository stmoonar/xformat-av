# 方案：自编译的 LGPL 媒体 wasm 引擎（替换 xFormat.space 的兼容引擎）

状态：草案 v2，等确认后再动手。2026-12-18。

v2 的改动：
- H.264 改由浏览器编码（WebCodecs），包里不带任何 H.264 编码器（不用 x264，也不用 OpenH264）。
- 发现 FFmpeg 6.0 起命令行程序必须用线程（configure 里 `ffmpeg_deps` 含 `threads`；ffmpeg.wasm 因此停在 5.1.4）。所以不编译 FFmpeg 的命令行程序，改为自己写一个处理循环（第 3 节），由 JS 一步步驱动。

## 0. 为什么要换

现在的兼容引擎（`@ffmpeg/core@0.12.10`，jsDelivr）有三个问题：

| 问题 | 原因 |
| --- | --- |
| 2.7 GB 视频换封装，内存涨到约 5.7 GB 后崩溃 | 输出写在 MEMFS（wasm 内存里的文件系统）：输出多大就占多大内存，扩容时还会复制；读出结果再复制一次 |
| 首次下载约 31 MB | 带了全部编解码器与滤镜，站点只用其中一小部分 |
| 许可是 GPL，且自带 H.264 编码器 | core 用 `--enable-gpl` 编进了 x264；H.264 编码器要交专利费，我们自己编译的二进制不在任何授权范围内 |

新引擎：
- 只带站点用到的部分；
- 输出按位置直接写进 OPFS（浏览器给网站的私有磁盘区）；
- 整个包是 LGPL-2.1；
- H.264 编码交给浏览器（浏览器厂商已为自己的编码器付专利费）。

## 1. 仓库与包

- 仓库：`~/Desktop/xformat-av`（与本站仓库平级，独立 git）。
- 包名（待定，见第 8 节）：建议 `xformat-av`（npm 上没人用；带站名，有曝光；不含 FFmpeg / ffmpeg.wasm 字样）。
- 包里的文件：
  - `dist/index.js`：主线程 API（ESM）
  - `dist/worker.js`：Worker 入口（处理循环、WebCodecs 编码、OPFS 文件系统）
  - `dist/core.wasm` + `dist/core.js`：引擎本体与 Emscripten 胶水代码
  - `index.d.ts`：TypeScript 类型
  - `LICENSE`（LGPL-2.1）、`LICENSES/`（各依赖库的许可原文）、`SOURCES.md`（每份源码的版本、下载地址、SHA-256）
- README：名称、标题、logo 都不用 FFmpeg / ffmpeg.wasm 的品牌；只在「许可与源码」一节按 LGPL 的要求写明 "built from FFmpeg libraries, licensed under LGPL-2.1"，并说明怎样取得源码、怎样自己重新编译（这是许可要求写的说明，不是品牌）。

## 2. 编译开关

### 2.1 工具链与版本（全部锁定版本 + SHA-256）

本机没有 emcc，也没有 Docker：用 emsdk（Emscripten 的工具链安装器）装到仓库的 `.toolchain/`（不进 git），版本写死在 `build/versions.env`。

| 组件 | 版本（今天查到的最新稳定版） | 许可 | 用途 |
| --- | --- | --- | --- |
| FFmpeg 的库（libavformat / libavcodec / libavfilter / libswscale / libswresample / libavutil） | n9.1 | LGPL-2.1+ | 读写封装、解码、滤镜 |
| libvpx | v1.17.0（只开 VP8 编码） | BSD-3 | WebM 视频 |
| LAME | 3.100 | LGPL-2.0+ | MP3 编码 |
| libvorbis / libogg | 1.3.7 / 1.3.5 | BSD-3 | Vorbis |
| Opus | v1.6.1 | BSD-3 | Opus |
| zlib | 1.3.x | zlib | PNG 读写 |
| cJSON | 1.7.x | MIT | 解析任务描述 |

**不用**：x264、x265、OpenH264、fdk-aac，以及任何 `--enable-gpl` / `--enable-nonfree` 组件。构建脚本最后检查 configure 的输出必须是 `License: LGPL version 2.1 or later`，否则构建失败。

### 2.2 FFmpeg configure

```
--target-os=none --arch=x86_32 --enable-cross-compile --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib
--disable-everything --disable-autodetect --disable-programs --disable-doc --disable-debug
--disable-asm --disable-inline-asm --disable-x86asm --disable-runtime-cpudetect
--disable-pthreads --disable-w32threads --disable-os2threads --disable-network
--enable-libvpx --enable-libmp3lame --enable-libvorbis --enable-libopus --enable-zlib
--enable-protocol=file
（下面按白名单逐项 --enable-*）
```

FFmpeg 的各个库在没有线程时可以正常工作，只有命令行程序要线程，所以用 `--disable-programs`。

编译参数用 `-O3 -msimd128`（解码速度优先；SIMD 让编译器自动向量化），链接用 `-flto`。如果体积超过 10 MB，再把滤镜 / 封装层改用 `-Oz`。

### 2.3 白名单（从站点代码统计）

来源：`src/utils/ffmpegArgs.js`、`src/utils/audioGain.js` 与 `src/components/media/*.vue` 拼的每条命令。兼容引擎只在浏览器读不了文件时才用，所以**解码器要宽**（旧格式、AC-3 这类浏览器不解的音频），**编码器只要站点输出的那几种**。

- 编码器（wasm 内）：`libvpx`（VP8）、`aac`、`libmp3lame`、`libvorbis`、`libopus`、`flac`、`pcm_s16le`、`png`、`gif`
- 编码器（浏览器）：H.264（WebCodecs `VideoEncoder`），见第 3.3 节
- 解码器：
  - 视频：h264、hevc、mpeg4、msmpeg4v1/2/3、h263、flv（Sorenson）、vp6/vp6f、vp8、vp9、mpeg1video、mpeg2video、wmv1/2/3、vc1、theora、prores、mjpeg、dvvideo、png、gif、bmp、webp
  - 音频：aac、mp3、mp2、ac3、eac3、dca（DTS）、wmav1/wmav2/wmapro、vorbis、opus、flac、alac、amrnb、amrwb、pcm_*（常见几种）、adpcm_*（常见几种）
  - 待定：AV1（dav1d，约 +1.5 MB）。浏览器基本都能解 AV1，默认不带
- 封装（读）：mov（mp4/m4a/3gp）、matroska（mkv/webm）、avi、flv、asf（wmv/wma）、mpegts、mpegps、ogg、mp3、aac、ac3、wav、flac、amr、gif、image2 / png_pipe（mp3-to-mp4 的画面）
- 封装（写）：mp4、mov、ipod、matroska、webm、avi、flv、mp3、adts、wav、ogg、opus、flac、gif、image2pipe
- 解析器（parser）与码流过滤器（bsf）：上面编解码器对应的 parser；aac_adtstoasc、h264_mp4toannexb、hevc_mp4toannexb、extract_extradata、vp9_superframe
- 滤镜：
  - 视频：buffer、buffersink、scale、crop、pad、setsar、fps、format、transpose、hflip、vflip、setpts、select、split、palettegen、paletteuse、concat、trim、null
  - 音频：abuffer、abuffersink、aresample、aformat、anullsrc、aevalsrc、atrim、atempo、asetrate、volume、alimiter、afade、areverse、anull

### 2.4 体积估计

去掉 H.264 编码器后，各部分的典型 wasm 体积相加约 5–8 MB（未压缩），Brotli 压缩后约 2–3 MB。构建脚本每次输出 `size-report.txt`（按库统计），超过 10 MB 即报警。

### 2.5 Emscripten 链接参数

```
-sMODULARIZE -sEXPORT_ES6 -sENVIRONMENT=worker -sINVOKE_RUN=0 -sEXIT_RUNTIME=0
-sALLOW_MEMORY_GROWTH -sINITIAL_MEMORY=64MB -sMAXIMUM_MEMORY=4GB -sSTACK_SIZE=4MB
-sWASM_BIGINT -sFORCE_FILESYSTEM -lworkerfs.js
-sEXPORTED_FUNCTIONS=（第 3.2 节的 xf_* 函数 + _malloc/_free）
-sEXPORTED_RUNTIME_METHODS=FS,WORKERFS,HEAPU8
```

- 不开 pthreads，不需要 SharedArrayBuffer，站点不加 COOP/COEP。
- 不用 Asyncify（会让体积大约多一半、速度变慢）：等待浏览器编码器的事由 JS 在两步之间做（第 3.2 节）。
- 每个任务新建一个 wasm 实例（编译好的 `WebAssembly.Module` 缓存起来，重新实例化只要几十毫秒），避免上一个任务留下的状态影响下一个。

## 3. 处理架构

### 3.1 总体

```
Worker
  ├─ wasm：读封装 → 解码 → 滤镜 → (wasm 内编码 或 交出画面) → 写封装 → OPFS
  └─ JS：循环调用 xf_step()；需要 H.264 时把画面交给 VideoEncoder，
         编好的数据包再交回 wasm 写进封装
```

- 写封装一直在 wasm 里做（libavformat），所以 MP4 / MOV / MKV / AVI / FLV 都能装浏览器编出的 H.264，`+faststart` 也照常可用。
- 包不依赖 Mediabunny，可以单独使用。

### 3.2 由 JS 驱动的处理循环（代替 FFmpeg 的命令行程序）

C 代码（`src/c/xfav.c`，约 1500 行）只用 FFmpeg 各个库的公开 API，导出这些函数：

| 函数 | 作用 |
| --- | --- |
| `xf_open(json)` | 按任务描述打开输入、建滤镜图、建编码器和输出 |
| `xf_step()` | 处理一小步（大约一个数据包），返回状态：继续 / 有画面待编码 / 完成 / 出错 |
| `xf_frame_info()` | 待编码画面的宽高、各平面的指针与行宽、时间戳 |
| `xf_push_packet(...)` | 把浏览器编好的 H.264 数据包交回，写进封装 |
| `xf_set_extradata(...)` | 编码器给出的 avcC（H.264 的参数头），写进输出流 |
| `xf_close()` | 写尾部、释放所有资源 |
| `xf_probe(json)` | 只读流信息（站点的 `probeStreams` 用） |

JS 循环（伪代码）：

```js
while (true) {
  const s = xf_step()
  if (s === FRAME) { encoder.encode(makeFrame()); if (encoder.encodeQueueSize > 4) await dequeued() }
  if (s === DONE) break
  if (aborted) break               // 每一步之间都能取消，不必 terminate Worker
  if (++n % 64 === 0) await yieldToEventLoop()   // 让编码器的结果回调有机会执行、汇报进度
}
await encoder.flush(); xf_close()
```

这样做的好处：
- **控制节奏**：编码器排队超过几帧就先等它，内存里只放少量画面。
- **取消**：每一步之间检查一次，不用终止 Worker，取消后能马上清理临时文件。
- **进度**：用已输出的时间戳 / 预期时长计算，不再从日志文字里解析。

### 3.3 H.264：浏览器编码

- 画面：滤镜链最后加 `format=yuv420p`，直接从 wasm 内存构造 `VideoFrame`（I420 格式，构造时复制一次，1080p 约 3 MB / 帧）。
- 编码器配置：`codec` 按分辨率选 H.264 的 profile / level；`avc: { format: 'avc' }`；码率与码率模式由任务描述给出；没有给码率时（如 GIF 转 MP4）优先用 `bitrateMode: 'quantizer'`，浏览器不支持就按分辨率估一个码率；关键帧间隔按秒给。
- 先用 `VideoEncoder.isConfigSupported()` 检查：硬件不支持该尺寸时试软件编码（`hardwareAcceleration: 'prefer-software'`，这仍然是浏览器自带的编码器）。
- **浏览器没有 H.264 编码器时**：报错码 `no-h264-encoder`；站点在这种情况下改为提示用 WebM（VP8），或者换浏览器。
- 速度预期：硬件编码比单线程 wasm 里的软件编码快很多，最慢的环节是 wasm 里的解码。做出来后实测并写进 benchmark。

### 3.4 AAC：浏览器优先解码

- 需要解码 AAC 音轨时（复制音轨不需要解码），先用 `AudioDecoder.isConfigSupported()` 检查浏览器能否解码（用流的 AudioSpecificConfig 作为 `description`）。
- 能解码：`xf_step()` 返回"有 AAC 数据包待解码"，JS 交给 `AudioDecoder`，解出的 PCM 用 `xf_push_audio(...)` 送回 wasm，进入滤镜图（`abuffer`）；节奏控制与 H.264 相同（解码器队列超过上限就先等）。
- 不能解码：退回 wasm 内的 `aac` 解码器（日志里写一行，便于统计）。
- 顺带解决已知问题：兼容引擎解 HE-AAC v2 少 0.25–0.7 秒音频。

### 3.5 兼容命令行写法的接口

站点现在用 FFmpeg 风格的参数数组拼命令。为了让站点组件基本不改，包里提供 `exec(args)`：在 JS 里把**有限的一组**参数翻译成任务描述（JSON）。只支持站点用到的参数：

`-i`、`-ss`/`-t`（输入侧）、`-loop`/`-framerate`（图片输入）、`-map`（含 `-0:v?` 这类排除与 `?` 可选）、`-c`/`-c:v`/`-c:a`（`copy` 或编码器名；`libx264` / `h264` 都映射到浏览器 H.264）、`-vf`/`-filter:v`/`-af`/`-filter:a`/`-filter_complex`、`-b:v`/`-maxrate`/`-bufsize`/`-b:a`/`-q:a`/`-ar`/`-r`/`-pix_fmt`、`-an`/`-vn`/`-sn`/`-dn`、`-tag:v`、`-metadata`（含流级）、`-map_metadata`、`-disposition`、`-movflags`、`-id3v2_version`、`-f`、`-shortest`、`-frames:v`、`-fps_mode`、`-loop`（GIF 输出）、`-color_primaries`/`-color_trc`/`-colorspace`、`-deadline`/`-cpu-used`（VP8）。

- `-preset`、`-tune`、`-crf` 只对 H.264 有意义：翻译成浏览器编码器的设置（`-crf` → quantizer 模式），不能翻译的忽略并写一条警告。
- 不认识的参数直接报错并说出是哪个参数，不悄悄忽略，测试能发现遗漏。

## 4. 文件系统设计

### 4.1 为什么不用 Emscripten 自带的 OPFS 后端

Emscripten 新文件系统（WasmFS）的 OPFS 后端要求 pthreads（它用一个代理线程把异步的 OPFS 调用变成同步），而 pthreads 要 SharedArrayBuffer，站点不能用。所以自己写一个挂在旧版 JS 文件系统上的后端（和 WORKERFS 同一类）。

### 4.2 目录布局（Worker 内）

| 路径 | 后端 | 内容 |
| --- | --- | --- |
| `/in` | WORKERFS（只读） | 用户的 File；读的时候按需 `slice()`，不整体读入内存 |
| `/out` | **OPFSFS**（新写的） | 输出文件，每个文件对应 OPFS 里一个文件的同步访问句柄 |
| 其它（`/tmp` 等） | MEMFS | 偶尔用到的小文件 |

### 4.3 OPFSFS 怎么工作

难点：`createSyncAccessHandle()` 本身是异步的，而 wasm 里的 `open()` 是同步调用，不能当场去拿句柄。

做法：**在任务开始前先把句柄拿好**。

1. 任务描述里有输出文件名。Worker 在 OPFS 的工作目录（默认 `xf-av-tmp/<任务 id>/`）里为每个输出建文件，`await createSyncAccessHandle()`，另外准备 2 个备用句柄给没声明的文件。
2. 挂载 `/out`：节点操作（lookup / mknod / getattr / setattr / unlink / readdir / rename）只改 JS 里的目录表；mknod 从备用句柄池里取一个。
3. 读写操作直接映射到同步句柄：
   - `write(buf, off, len, pos)` → `handle.write(HEAPU8.subarray(off, off+len), { at: pos })`
   - `read(...)` → `handle.read(subarray, { at: pos })`（`+faststart` 写完后会重新打开输出、把 moov 移到文件前面，需要读回）
   - `llseek` 按 `getSize()` 计算；`setattr(size)` → `truncate()`；`fsync` → `flush()`
   - 文件位置用 JS number，超过 2 GB / 4 GB 都没问题（WORKERFS 读输入同理）
4. 写满磁盘配额时，`handle.write` 抛出 `QuotaExceededError` → 转成 `ENOSPC`，处理循环正常报错退出；JS 侧给出错误码 `no-space`。
5. 任务结束：`flush()` + `close()` 所有句柄，`fileHandle.getFile()` 得到**由磁盘支撑的 File**，postMessage 给主线程（只传引用，不复制内容）。没用到的备用文件立即删除。
6. 写入合并（可选优化）：每次写入一般是 32 KB。先实测；如果同步写调用成为瓶颈，加 1 MB 的写缓冲（遇到读、非连续 seek、取大小时先刷出）。

### 4.4 清理

- 失败 / 取消：删除该任务目录（取消在两步之间发生，Worker 还活着，可以直接关句柄再删）。
- 成功：结果 File 要一直可读（用户可能过一会儿才下载），所以由调用方调用 `release()` 删除；另外 `sweep({ olderThanMs })` 删除旧的任务目录（站点打开时调用，规则和现在的 `diskCollector` 一样）。
- 浏览器不支持同步句柄（部分隐私模式）：退回 MEMFS 输出，同时把文件大小上限降回原值（站点的 `COMPAT_MAX_BYTES`）。

### 4.5 内存预期

wasm 内存 = 64 MB 初始堆 + 解码器 / 滤镜的工作缓冲 + 写封装的索引（几 MB 到几十 MB）；编码器队列只放几帧（1080p 每帧约 3 MB）。输入按块读，输出按块写。目标：2.7 GB 视频处理时，标签页峰值 < 500 MB。

## 5. JS 接口

```ts
import { createEngine } from 'xformat-av'

const engine = await createEngine({
  wasmURL?: string | URL,          // 默认与 dist/ 同目录
  workerURL?: string | URL,
  opfsDir?: string,                // 默认 'xf-av-tmp'
  onDownloadProgress?: (loaded: number, total: number) => void,
})

// 写法一：FFmpeg 风格的参数（第 3.5 节的有限集合）
const task = engine.exec(['-i', 'a.mov', '-c:v', 'h264', '-b:v', '2M', 'a.mp4'], {
  inputs: [file],                  // 按文件名挂到 /in，参数里的输入名自动换成挂载路径
  output: 'a.mp4',
  duration?: number,               // 预期输出时长（秒），进度按它计算
  onProgress?: (p: { ratio: number; time: number; frames: number }) => void,
  onLog?: (line: string) => void,
  signal?: AbortSignal,
})

// 写法二：直接给任务描述（JSON），TypeScript 有完整类型
const task2 = engine.run(jobSpec, { inputs, signal, onProgress })

const { file, logs } = await task  // file：由磁盘支撑的 File
task.cancel()
await engine.release(file)         // 删除结果的临时文件
await engine.sweep({ olderThanMs: 6 * 3600e3 })
const info = await engine.probe([file])     // 只读流信息
const ok = await engine.canEncodeH264({ width: 1920, height: 1080 })
```

错误类型 `EngineError`，带 `code`（`exit` / `aborted` / `no-space` / `no-h264-encoder` / `unsupported-arg` / `load-failed`）和最后几行日志。

## 6. 站点要改的地方

| 位置 | 改动 |
| --- | --- |
| `useFFmpeg.js` | 内部换成新包；`executeFFmpeg` 改为返回 File（不再是 Uint8Array），调用方统一按 Blob 处理；`probeStreams` 走 `engine.probe` |
| `ffmpegArgs.js` | `libx264 -preset veryfast` → `-c:v h264`（浏览器编码）；`-tune stillimage` 去掉（静止画面用低帧率 + 长关键帧间隔，和浏览器路径一样）；码率参数不变 |
| `GifToVideo.vue` | `-crf 20` 保留，由包翻译成 quantizer 模式；浏览器不支持时按尺寸给码率 |
| `no-h264-encoder` 错误 | `MediaRunPanel` 增加一种提示：建议改用 WebM 输出，或换浏览器 |
| `mediaErrors.js` | `COMPAT_MAX_BYTES` 在支持 OPFS 时放宽（具体值按实测定） |
| 引擎文件 | 推荐：随站点自托管在 `/assets/`（`vite.config.js` 的 exclude-large-wasm 加例外），不再请求 jsDelivr；Service Worker 会缓存，兼容引擎也能断网用 |
| 文案 | 下载体积 "约 31 MB" 改成新数字（18 种语言的 i18n、tool-specs、llms）；隐私页去掉兼容引擎走 jsDelivr 的说明（如果自托管）、补上 OPFS 临时目录；About 页致谢换成新包的许可说明 |
| 测试 | `compat.spec.js` 原样要全部通过；`useFFmpeg` 相关的单元测试 / 浏览器测试按新的返回值调整 |

注意：本站仓库现在有未提交的改动（`diskCollector.js`、`useMediaEngine.js` 等）。我会在这些改动之上接入，不动它们。

## 7. 测试方法

素材只用本站 `tests/fixtures/` 里的公有领域素材（NASA Apollo 11 片段等），特殊情况在这些素材上加工得到。

1. **包自身（Vitest 浏览器模式 + 本机 Chrome）**
   - 站点用到的每类命令各跑一次，在 Node 里用本机 ffprobe 检查结果（编码、时长、尺寸）：换封装、H.264（浏览器编码）+ AAC、VP8 + Vorbis、MP3、Opus、FLAC、WAV、GIF（调色板两遍）、PNG 帧流、concat 滤镜、`+faststart`（覆盖"写完再读回"的路径）、静止画面 + 音频、剪切（`-ss`/`-t`）
   - 参数翻译：每个支持的参数都有单元测试；不支持的参数必须报 `unsupported-arg`
   - 进度只增不减并到达 100%；取消后临时目录已删除；坏输入返回 `exit` 错误和可读的日志
   - 编码器节奏：处理过程中编码器队列不超过上限（记录最大值）
   - 没有 H.264 编码器：模拟 `isConfigSupported` 返回 false，应得到 `no-h264-encoder`
   - 磁盘写满：用测试开关模拟 `QuotaExceededError`，应得到 `no-space`，且临时文件已删除
   - 超过 4 GB 的文件位置：用小文件 + 测试开关给写入位置加一个大偏移来覆盖（不必真写 4 GB）
   - 许可检查：构建产物里搜 `x264` / `openh264` / `GPL version` 必须为空；configure 日志里 License 必须是 LGPL
2. **站点**：`npm test`、`npm run test:browser`、`npm run test:e2e`（`compat.spec.js` 全部通过）
3. **2.7 GB 实测**（Playwright + 本机 Chrome，生产构建）
   - 做法：页面加载前删掉 WebCodecs 的**解码**能力（保留 `VideoEncoder`），强制走兼容引擎；换封装（mp4→mkv）与转码（→ H.264 MP4）各跑一次
   - 记录：每 0.5 秒用 `ps` 取 Chrome 渲染进程（Worker 在同一个进程里）的内存，取峰值；Worker 里同时记 wasm 内存大小与编码器队列长度；记总耗时
   - 对照：同一文件在旧引擎上的结果（预期约 5.7 GB 后崩溃）
   - 结果写进包的 `docs/benchmark.md`，README 里放一行摘要

## 8. 已定的事（2026-12-18）

1. 包名 `xformat-av`。
2. 引擎文件随站点自托管（`/assets/`），不再请求 jsDelivr。
3. 2.7 GB 测试视频用 NASA 公有领域素材加工得到。
4. 站点未提交的改动：我在其上接入，提交时再和你确认怎么分。
5. AAC：编码用 wasm 内的 AAC-LC 编码器；解码**浏览器优先**（第 3.4 节），wasm 的 AAC 解码器只作后备。

### AAC 专利核实（2026-12-18）

- Via LA 的 AAC 专利池仍在授权，一份许可覆盖 AAC-LC / HE-AAC / HE-AAC v2 / xHE-AAC。按"编码器 / 解码器产品"收费：每件 $0.98 起（量大降到 $0.10），另有一次性入门费（小公司 $1,000）；没有免费额度；页面写"费用只在出售编码器 / 解码器时产生"，免费软件、网页应用没有写。来源：https://www.via-la.com/licensing-programs/aac/
- AAC-LC：1997 年定稿，基础专利一般认为在 2017 年前后到期；Fedora（Red Hat 法务）2017 年批准发行只开 LC 的 FDK-AAC 编码器（推理未公开）。没有找到逐条列出 LC 专利到期日的权威来源。
- 还没到期的、寿命最长的美国专利池专利，查到的都是 SBR / PS（HE-AAC 用的技术）、多声道、频带扩展：最晚 2028-12-09（US 8311809）。来源：https://github.com/jeffmhopkins/JStream/blob/wave/m3-2/docs/adr/0062-aac-lc-encoder-patent-check.md
- 对本项目的意义：
  - **编码**：FFmpeg 自带的 `aac` 编码器只出 AAC-LC，不用 SBR / PS，风险低。
  - **解码**：FFmpeg 的 AAC 解码器包含 SBR / PS（能解 HE-AAC），涉及 2028 年前仍有效的专利。

## 9. 步骤与工作量（粗估）

| 步骤 | 内容 | 粗估 |
| --- | --- | --- |
| 1 | emsdk + 各库与 FFmpeg 的构建脚本，跑通 `xf_probe` | 1 天 |
| 2 | 处理循环（C）+ JS 驱动 + OPFSFS，wasm 内编码的路径跑通 | 2–3 天 |
| 3 | 浏览器 H.264 编码 + 节奏控制 + 参数翻译 | 2 天 |
| 4 | 包的测试、类型、README、许可文件、`npm pack` | 1 天 |
| 5 | 接入站点、改文案、跑三层测试、2.7 GB 实测 | 1–2 天 |
