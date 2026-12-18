// Worker side of xformat-av: owns the wasm module, mounts inputs (WORKERFS) and outputs (OPFSFS),
// and drives the processing loop step by step. H.264 frames go to the browser's VideoEncoder.
import createCore from "./core.js";
import { createOPFSFS } from "./opfsfs.js";

const XF_AGAIN = 0;
const XF_VIDEO_FRAME = 1;
const XF_ENCODER_CONFIG = 2;
const XF_VIDEO_FLUSH = 3;
const XF_DONE = 4;
const XF_DECODER_QUERY = 5;
const XF_AUDIO_PACKET = 6;
const XF_AUDIO_EOF = 7;
const DECODER_QUEUE_MAX = 16;

const ENCODER_QUEUE_MAX = 4;
const YIELD_MS = 30;
const PROGRESS_MS = 100;
const LOG_KEEP = 60;

let wasmModule = null;
let wasmURL = null;
const cancelled = new Set();
let testHooks = {};

const post = (msg, transfer) => self.postMessage(msg, transfer || []);

class JobError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

// ---- loading -------------------------------------------------------------------------------

// Size of the published core.wasm (filled in by build/build-js.mjs).
const CORE_WASM_BYTES = 0;

async function loadModule(url) {
  if (wasmModule) return;
  wasmURL = url;
  const resp = await fetch(url);
  if (!resp.ok) throw new JobError("load-failed", `Failed to download the engine (HTTP ${resp.status})`);
  // Content-Length is the compressed size when the server compresses (Content-Encoding, visible
  // same-origin); the body stream gives uncompressed bytes. Then the built size is the better total.
  const length = Number(resp.headers.get("Content-Length")) || 0;
  const encoded = !!resp.headers.get("Content-Encoding");
  let total = !encoded && length ? length : CORE_WASM_BYTES || length;
  const reader = resp.body?.getReader();
  let bytes;
  if (!reader) {
    bytes = new Uint8Array(await resp.arrayBuffer());
  } else {
    const chunks = [];
    let loaded = 0;
    let last = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.length;
      if (total && loaded > total) total = 0; // a different build than expected: unknown total
      const now = performance.now();
      if (now - last > 100) {
        last = now;
        post({ type: "download", loaded, total });
      }
    }
    bytes = new Uint8Array(loaded);
    let o = 0;
    for (const c of chunks) {
      bytes.set(c, o);
      o += c.length;
    }
    post({ type: "download", loaded, total: Math.max(total, loaded) });
  }
  wasmModule = await WebAssembly.compile(bytes);
}

async function instantiate(onLog) {
  return createCore({
    instantiateWasm(imports, done) {
      WebAssembly.instantiate(wasmModule, imports).then((instance) => done(instance, wasmModule));
      return {};
    },
    locateFile: (p) => (p.endsWith(".wasm") ? wasmURL : p),
    onLog,
    print: () => {},
    printErr: () => {},
  });
}

// ---- helpers -------------------------------------------------------------------------------

// Yield with an ordinary task so that queued messages (cancel) run first.
// (scheduler.yield() would resume this loop ahead of them.)
const yieldChannel = new MessageChannel();
const yieldWaiters = [];
yieldChannel.port1.onmessage = () => yieldWaiters.shift()?.();
const yieldNow = () =>
  new Promise((r) => {
    yieldWaiters.push(r);
    yieldChannel.port2.postMessage(0);
  });

function errorText(core) {
  return core.UTF8ToString(core._xf_error());
}

function readJSON(core, ptr) {
  if (!ptr) return null;
  const s = core.UTF8ToString(ptr);
  core._xf_free(ptr);
  return JSON.parse(s);
}

/** Copy bytes into wasm memory; caller frees. */
function toHeap(core, bytes) {
  const ptr = core._malloc(bytes.byteLength || 1);
  core.HEAPU8.set(bytes, ptr);
  return ptr;
}

// H.264 levels: [level_idc, max macroblocks per second, max frame size in macroblocks]
const LEVELS = [
  [0x1e, 40500, 1620], [0x1f, 108000, 3600], [0x20, 216000, 5120], [0x28, 245760, 8192],
  [0x2a, 522240, 8704], [0x32, 589824, 22080], [0x33, 983040, 36864], [0x34, 2073600, 36864],
  [0x3c, 4177920, 139264], [0x3d, 8355840, 139264], [0x3e, 16711680, 139264],
];

export function avcCodecString(profile, width, height, fps) {
  const mbs = Math.ceil(width / 16) * Math.ceil(height / 16);
  const rate = mbs * (fps || 30);
  const level = (LEVELS.find(([, maxRate, maxFs]) => mbs <= maxFs && rate <= maxRate) || LEVELS[LEVELS.length - 1])[0];
  const prof = { high: "6400", main: "4d00", baseline: "4200" }[profile];
  return `avc1.${prof}${level.toString(16).padStart(2, "0")}`;
}

async function pickEncoderConfig(info) {
  const conf = info.conf || {};
  const width = info.width;
  const height = info.height;
  const fps = info.framerate && info.framerate < 1000 ? info.framerate : 30;
  const crf = Number.isFinite(conf.crf) ? conf.crf : null;
  // no bitrate given: about 0.1 bit per pixel per frame (x264 CRF 23 lands in this range for typical video)
  const fallbackBitrate = Math.max(300_000, Math.round(width * height * fps * 0.1));
  // AVI (and raw streams) carry H.264 with start codes; MP4 / MOV / MKV / FLV use length prefixes + avcC
  const annexb = /^(avi|h264|mpegts)$/.test(info.format || "");
  const base = { width, height, framerate: fps, avc: { format: annexb ? "annexb" : "avc" }, latencyMode: "quality" };
  const candidates = [];
  for (const profile of ["high", "main", "baseline"]) {
    for (const hardwareAcceleration of ["no-preference", "prefer-software"]) {
      const codec = avcCodecString(profile, width, height, fps);
      if (crf !== null && !conf.bitrate) {
        candidates.push({ ...base, codec, hardwareAcceleration, bitrateMode: "quantizer" });
      }
      candidates.push({
        ...base,
        codec,
        hardwareAcceleration,
        bitrate: conf.bitrate || fallbackBitrate,
        bitrateMode: conf.bitrate && conf.maxrate && conf.maxrate <= conf.bitrate ? "constant" : "variable",
      });
    }
  }
  if (typeof VideoEncoder === "undefined" || testHooks.noH264) {
    throw new JobError("no-h264-encoder", "This browser cannot encode H.264");
  }
  for (const c of candidates) {
    try {
      const { supported } = await VideoEncoder.isConfigSupported(c);
      if (supported) return { config: c, crf, keyintUs: (conf.keyint_sec || 5) * 1e6, gop: conf.gop || 0 };
    } catch {
      // try the next one
    }
  }
  throw new JobError("no-h264-encoder", `This browser cannot encode H.264 at ${width}x${height}`);
}

// ---- jobs ----------------------------------------------------------------------------------

async function openOutputs(opfsDir, jobId, names, spares) {
  const root = await navigator.storage.getDirectory();
  const base = await root.getDirectoryHandle(opfsDir, { create: true });
  const dir = await base.getDirectoryHandle(jobId, { create: true });
  const entries = [];
  const all = [...names.map((n) => ({ n, declared: true })), ...Array.from({ length: spares }, (_, i) => ({ n: `.spare-${i}`, declared: false }))];
  for (const { n, declared } of all) {
    const fileHandle = await dir.getFileHandle(n, { create: true });
    const handle = await fileHandle.createSyncAccessHandle();
    handle.truncate(0);
    entries.push({ name: n, fileHandle, handle, declared });
  }
  return { base, dir, entries };
}

async function closeOutputs(out, keepNames) {
  const files = {};
  for (const e of out.entries) {
    try {
      e.handle.flush();
      e.handle.close();
    } catch {
      // already closed
    }
  }
  if (!keepNames) {
    await out.base.removeEntry(out.dir.name, { recursive: true }).catch(() => {});
    return files;
  }
  for (const e of out.entries) {
    const name = e.currentName;
    if (keepNames.has(e.name) && name === e.name) {
      files[e.name] = await e.fileHandle.getFile();
    } else {
      await out.dir.removeEntry(e.name).catch(() => {});
    }
  }
  return files;
}

async function runJob(msg) {
  const { id, spec, inputs, outputs, opfsDir, wantLogs } = msg;
  const logs = [];
  const onLog = (level, line) => {
    logs.push(line);
    if (logs.length > LOG_KEEP) logs.shift();
    if (wantLogs) post({ type: "log", id, level, line });
  };
  const core = await instantiate(onLog);
  const FS = core.FS;
  let out = null;
  let opened = false;
  let noSpace = false;
  const encoders = new Map(); // ost -> { encoder, keyintUs, lastKeyUs, crf, error, frames }
  const decoders = new Map(); // input stream -> AudioDecoder
  try {
    // inputs: one directory per input so equal names do not collide
    FS.mkdir("/in");
    inputs.forEach((file, i) => {
      FS.mkdir(`/in/${i}`);
      FS.mount(core.WORKERFS, { files: [file] }, `/in/${i}`);
    });
    const opfsOK = typeof FileSystemFileHandle !== "undefined" && "createSyncAccessHandle" in FileSystemFileHandle.prototype && !testHooks.noOPFS;
    if (opfsOK) {
      out = await openOutputs(opfsDir, id, outputs, 2);
      const OPFSFS = createOPFSFS(FS, { onQuotaExceeded: () => (noSpace = true), positionOffset: testHooks.positionOffset });
      FS.mkdir("/out");
      FS.mount(OPFSFS, { entries: out.entries }, "/out");
      if (testHooks.quotaAfterBytes) {
        // test hook: simulate a full disk after N bytes
        for (const e of out.entries) {
          const write = e.handle.write.bind(e.handle);
          e.handle.write = (buf, opts) => {
            if ((opts?.at || 0) + buf.byteLength > testHooks.quotaAfterBytes) {
              throw new DOMException("quota", "QuotaExceededError");
            }
            return write(buf, opts);
          };
        }
      }
    } else {
      FS.mkdir("/out"); // MEMFS fallback
    }

    // AAC is decoded by the browser when it can (patent licences are the browser vendor's; see README)
    const browserDecoders = typeof AudioDecoder !== "undefined" && !testHooks.noBrowserDecoders ? ["aac"] : [];
    const specPtr = core.stringToNewUTF8(JSON.stringify({ ...spec, browser_decoders: browserDecoders }));
    const ret = core._xf_open(specPtr);
    core._free(specPtr);
    opened = true;
    if (ret < 0) throw new JobError("exit", errorText(core), { exitCode: ret });

    let lastYield = performance.now();
    let lastProgress = 0;
    let pendingError = null;
    const fail = (e) => {
      pendingError ||= e;
    };

    const encoderFor = async (ost) => {
      const info = readJSON(core, core._xf_ost_info(ost));
      const picked = await pickEncoderConfig(info);
      const state = { ...picked, lastKeyUs: -Infinity, error: null, frames: 0 };
      state.encoder = new VideoEncoder({
        output(chunk, meta) {
          try {
            const desc = meta?.decoderConfig?.description;
            if (desc && state.config.avc.format === "avc") {
              const bytes = desc instanceof ArrayBuffer ? new Uint8Array(desc) : new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength);
              const p = toHeap(core, bytes);
              const r = core._xf_set_extradata(ost, p, bytes.byteLength);
              core._free(p);
              if (r < 0) return fail(new JobError("exit", errorText(core), { exitCode: r }));
            }
            const size = chunk.byteLength;
            const p = core._malloc(size || 1);
            chunk.copyTo(core.HEAPU8.subarray(p, p + size));
            const r = core._xf_push_packet(ost, p, size, chunk.timestamp, chunk.duration || 0, chunk.type === "key" ? 1 : 0);
            core._free(p);
            if (r < 0) fail(new JobError(noSpace ? "no-space" : "exit", errorText(core), { exitCode: r }));
          } catch (e) {
            fail(e);
          }
        },
        error(e) {
          fail(new JobError("exit", `H.264 encoder error: ${e.message}`));
        },
      });
      state.encoder.configure(state.config);
      encoders.set(ost, state);
      if (state.config.avc.format === "annexb") {
        const r = core._xf_set_extradata(ost, 0, 0);
        if (r < 0) throw new JobError("exit", errorText(core), { exitCode: r });
      }
    };

    const setupDecoder = async (ist) => {
      const info = readJSON(core, core._xf_ist_info(ist));
      const size = info.extradataSize;
      const ptr = core._xf_ist_extradata(ist);
      const config = { codec: "mp4a.40.2", sampleRate: info.sampleRate, numberOfChannels: info.channels };
      if (size > 0 && ptr) config.description = core.HEAPU8.slice(ptr, ptr + size);
      let ok = false;
      try {
        ok = !!(await AudioDecoder.isConfigSupported(config)).supported;
      } catch {
        ok = false;
      }
      if (ok) {
        const decoder = new AudioDecoder({
          output(data) {
            try {
              const frames = data.numberOfFrames;
              const channels = data.numberOfChannels;
              const bytes = frames * channels * 4;
              const p = core._malloc(bytes || 4);
              for (let c = 0; c < channels; c++) {
                const view = new Float32Array(core.HEAPU8.buffer, p + c * frames * 4, frames);
                data.copyTo(view, { planeIndex: c, format: "f32-planar" });
              }
              const r = core._xf_push_audio(ist, p, frames, channels, data.sampleRate, data.timestamp);
              core._free(p);
              if (r < 0) fail(new JobError("exit", errorText(core), { exitCode: r }));
            } catch (e) {
              fail(e);
            } finally {
              data.close();
            }
          },
          error(e) {
            fail(new JobError("exit", `Audio decoder error: ${e.message}`));
          },
        });
        decoder.configure(config);
        decoders.set(ist, decoder);
      }
      core._xf_set_js_decoder(ist, ok ? 1 : 0);
    };

    for (;;) {
      if (cancelled.has(id)) throw new JobError("aborted", "Cancelled");
      if (pendingError) throw pendingError;
      const ev = core._xf_step();
      if (ev < 0) throw new JobError(noSpace ? "no-space" : "exit", noSpace ? "Not enough storage space for the output" : errorText(core), { exitCode: ev });
      if (ev === XF_DONE) break;
      if (ev === XF_ENCODER_CONFIG) {
        await encoderFor(core._xf_event_ost());
      } else if (ev === XF_VIDEO_FRAME) {
        const st = encoders.get(core._xf_event_ost());
        const ptr = core._xf_frame_data();
        const size = core._xf_frame_size();
        const dur = Math.round(core._xf_frame_duration_us());
        // a frame without a timestamp (NaN) follows the previous one
        const pts = core._xf_frame_pts_us();
        const ts = Number.isFinite(pts) ? Math.round(pts) : st.nextUs ?? 0;
        st.nextUs = ts + (dur > 0 ? dur : st.lastDurUs ?? 0);
        if (dur > 0) st.lastDurUs = dur;
        const frame = new VideoFrame(core.HEAPU8.subarray(ptr, ptr + size), {
          format: "I420",
          codedWidth: core._xf_frame_width(),
          codedHeight: core._xf_frame_height(),
          timestamp: ts,
          ...(dur > 0 ? { duration: dur } : {}),
        });
        let keyFrame = st.frames === 0 || ts - st.lastKeyUs >= st.keyintUs;
        if (st.gop > 0 && st.frames % st.gop === 0) keyFrame = true;
        if (keyFrame) st.lastKeyUs = ts;
        const opts = { keyFrame };
        if (st.config.bitrateMode === "quantizer") opts.avc = { quantizer: Math.max(0, Math.min(51, Math.round(st.crf))) };
        st.encoder.encode(frame, opts);
        frame.close();
        st.frames++;
        if (st.encoder.encodeQueueSize > ENCODER_QUEUE_MAX) {
          await new Promise((r) => st.encoder.addEventListener("dequeue", r, { once: true }));
          lastYield = performance.now();
        }
      } else if (ev === XF_DECODER_QUERY) {
        await setupDecoder(core._xf_event_ost());
      } else if (ev === XF_AUDIO_PACKET) {
        const decoder = decoders.get(core._xf_event_ost());
        const ptr = core._xf_packet_data();
        const size = core._xf_packet_size();
        const pts = core._xf_packet_pts_us();
        const dur = core._xf_packet_duration_us();
        decoder.decode(
          new EncodedAudioChunk({
            type: "key",
            timestamp: Number.isFinite(pts) ? Math.round(pts) : 0,
            ...(dur > 0 ? { duration: Math.round(dur) } : {}),
            data: core.HEAPU8.slice(ptr, ptr + size),
          })
        );
        if (decoder.decodeQueueSize > DECODER_QUEUE_MAX) {
          await new Promise((r) => decoder.addEventListener("dequeue", r, { once: true }));
          lastYield = performance.now();
        }
      } else if (ev === XF_AUDIO_EOF) {
        const ist = core._xf_event_ost();
        await decoders.get(ist)?.flush();
        if (pendingError) throw pendingError;
        const r = core._xf_js_decoder_done(ist);
        if (r < 0) throw new JobError("exit", errorText(core), { exitCode: r });
        lastYield = performance.now();
      } else if (ev === XF_VIDEO_FLUSH) {
        const st = encoders.get(core._xf_event_ost());
        if (st) await st.encoder.flush();
        lastYield = performance.now();
      }
      const now = performance.now();
      if (now - lastProgress > PROGRESS_MS) {
        lastProgress = now;
        post({ type: "progress", id, timeUs: core._xf_out_time_us(), expectedUs: core._xf_expected_us() });
      }
      if (now - lastYield > YIELD_MS) {
        await yieldNow();
        lastYield = performance.now();
      }
    }
    if (pendingError) throw pendingError;
    post({ type: "progress", id, timeUs: core._xf_out_time_us(), expectedUs: core._xf_expected_us() });
    for (const st of encoders.values()) st.encoder.close();
    for (const d of decoders.values()) d.close();
    core._xf_close();
    opened = false;

    let files;
    if (out) {
      files = await closeOutputs(out, new Set(outputs));
      out = null;
    } else {
      files = {};
      for (const name of outputs) {
        const data = FS.readFile(`/out/${name}`);
        files[name] = new File([data], name);
      }
    }
    for (const name of outputs) {
      if (!files[name] || !files[name].size) throw new JobError("exit", `The output ${name} is empty`);
    }
    post({ type: "done", id, files, logs, onDisk: !!opfsOK });
  } catch (e) {
    for (const d of decoders.values()) {
      try {
        d.close();
      } catch {
        // already closed
      }
    }
    for (const st of encoders.values()) {
      try {
        st.encoder.close();
      } catch {
        // already closed
      }
    }
    if (opened) core._xf_close();
    if (out) await closeOutputs(out, null);
    const code = e instanceof JobError ? e.code : noSpace ? "no-space" : "exit";
    post({ type: "error", id, code, message: e?.message || String(e), exitCode: e?.exitCode, logs });
  } finally {
    cancelled.delete(id);
  }
}

async function probe(msg) {
  const { id, inputs } = msg;
  const logs = [];
  const core = await instantiate((l, line) => {
    logs.push(line);
    if (logs.length > LOG_KEEP) logs.shift();
  });
  const FS = core.FS;
  FS.mkdir("/in");
  const paths = inputs.map((file, i) => {
    FS.mkdir(`/in/${i}`);
    FS.mount(core.WORKERFS, { files: [file] }, `/in/${i}`);
    return `/in/${i}/${file.name}`;
  });
  const p = core.stringToNewUTF8(JSON.stringify(paths));
  const res = readJSON(core, core._xf_probe(p));
  core._free(p);
  post({ type: "probed", id, result: res, logs });
}

// Jobs run one at a time; messages (cancel) are still handled between steps.
let queue = Promise.resolve();

self.onmessage = (e) => {
  const msg = e.data;
  switch (msg.type) {
    case "init":
      testHooks = msg.testHooks || {};
      loadModule(msg.wasmURL).then(
        () => post({ type: "ready" }),
        (err) => post({ type: "load-error", message: err?.message || String(err) })
      );
      break;
    case "run":
      queue = queue.then(() => runJob(msg));
      break;
    case "probe":
      queue = queue.then(() =>
        probe(msg).catch((err) => post({ type: "error", id: msg.id, code: "exit", message: err?.message || String(err), logs: [] }))
      );
      break;
    case "cancel":
      cancelled.add(msg.id);
      break;
    case "hooks":
      testHooks = msg.testHooks || {};
      break;
  }
};
