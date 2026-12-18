// xformat-av main-thread API. See index.d.ts for the types and README.md for usage.
import { argsToSpec, ArgsError } from "./args.js";

export { argsToSpec, ArgsError };

export class EngineError extends Error {
  /**
   * @param {string} code exit | aborted | no-space | no-h264-encoder | unsupported-arg | load-failed
   * @param {string} message
   * @param {{ exitCode?: number, logs?: string[], arg?: string }} [extra]
   */
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "EngineError";
    this.code = code;
    this.exitCode = extra.exitCode;
    this.logs = extra.logs || [];
    this.arg = extra.arg;
  }
}

const DEFAULT_OPFS_DIR = "xf-av-tmp";
let seq = 0;

const newJobId = () => `${Date.now().toString(36)}-${(++seq).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const jobTime = (name) => parseInt(String(name).split("-")[0], 36);

/**
 * @param {import('../../index').EngineOptions} [options]
 * @returns {Promise<import('../../index').Engine>}
 */
export async function createEngine(options = {}) {
  const wasmURL = String(options.wasmURL || new URL("./core.wasm", import.meta.url));
  const opfsDir = options.opfsDir || DEFAULT_OPFS_DIR;
  const testHooks = options.testHooks || {};
  const pending = new Map(); // id -> { resolve, reject, onProgress, onLog, duration }
  const owners = new WeakMap(); // File -> job id
  let worker = null;
  let ready = null;

  const start = () => {
    // Written out literally so bundlers (Vite, webpack 5, Parcel) see the worker and bundle it with core.js
    worker = options.workerURL
      ? new Worker(options.workerURL, { type: "module", name: "xformat-av" })
      : new Worker(new URL("./worker.js", import.meta.url), { type: "module", name: "xformat-av" });
    ready = new Promise((resolve, reject) => {
      const onMessage = (e) => {
        const m = e.data;
        if (m.type === "download") options.onDownloadProgress?.(m.loaded, m.total);
        else if (m.type === "ready") resolve();
        else if (m.type === "load-error") reject(new EngineError("load-failed", m.message));
      };
      worker.addEventListener("message", onMessage);
      worker.addEventListener("error", (e) => reject(new EngineError("load-failed", e.message || "Worker failed to start")), { once: true });
    });
    worker.addEventListener("message", (e) => {
      const m = e.data;
      const job = pending.get(m.id);
      if (!job) return;
      if (m.type === "progress") {
        const timeUs = m.timeUs || 0;
        // no duration given: the engine's estimate (longest used input after -ss / -t)
        const duration = job.duration > 0 ? job.duration : (m.expectedUs || 0) / 1e6;
        const ratio = duration > 0 ? Math.min(1, timeUs / 1e6 / duration) : 0;
        job.onProgress?.({ time: timeUs / 1e6, ratio });
      } else if (m.type === "log") {
        job.onLog?.(m.line, m.level);
      } else if (m.type === "done") {
        pending.delete(m.id);
        for (const f of Object.values(m.files)) if (m.onDisk) owners.set(f, m.id);
        job.resolve({ files: m.files, logs: m.logs, onDisk: m.onDisk });
      } else if (m.type === "probed") {
        pending.delete(m.id);
        job.resolve(m.result);
      } else if (m.type === "error") {
        pending.delete(m.id);
        job.reject(new EngineError(m.code, m.message, { exitCode: m.exitCode, logs: m.logs }));
      }
    });
    worker.postMessage({ type: "init", wasmURL, testHooks });
    return ready;
  };

  await start();

  /** Hard stop: the worker is not answering (a single long step), so terminate it and start a new one. */
  const restart = async (reason) => {
    worker?.terminate();
    for (const [, job] of pending) job.reject(new EngineError(reason, reason === "aborted" ? "Cancelled" : "Engine restarted"));
    pending.clear();
    await start();
  };

  // After terminate() the worker's file locks are released a moment later: retry a few times.
  const removeJobDir = async (id, attempts = 1) => {
    for (let i = 0; i < attempts; i++) {
      try {
        const root = await navigator.storage.getDirectory();
        const base = await root.getDirectoryHandle(opfsDir);
        await base.removeEntry(id, { recursive: true });
        return;
      } catch (e) {
        if (e?.name === "NotFoundError") return;
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  };

  /**
   * @param {object} spec job description
   * @param {import('../../index').RunOptions & { outputs: string[] }} opts
   */
  const run = (spec, opts) => {
    const id = newJobId();
    const { inputs = [], outputs, signal, onProgress, onLog, duration } = opts;
    let cancelTimer = null;
    const promise = new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new EngineError("aborted", "Cancelled"));
      pending.set(id, { resolve, reject, onProgress, onLog, duration });
      worker.postMessage({ type: "run", id, spec, inputs, outputs, opfsDir, wantLogs: !!onLog });
    });
    const cancel = () => {
      if (!pending.has(id)) return;
      worker.postMessage({ type: "cancel", id });
      // a single step can take long (e.g. moving the index to the front of a large MP4); give it 3 s
      cancelTimer = setTimeout(async () => {
        if (!pending.has(id)) return;
        await restart("aborted");
        await removeJobDir(id, 10);
      }, 3000);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    const done = promise.finally(() => {
      clearTimeout(cancelTimer);
      signal?.removeEventListener("abort", cancel);
    });
    return Object.assign(done, { cancel, id });
  };

  return {
    /**
     * FFmpeg-style arguments. Input names in the arguments refer to `inputs` by File.name.
     */
    exec(args, opts = {}) {
      const inputs = opts.inputs || [];
      let parsed;
      try {
        parsed = argsToSpec(args, { inputs: inputs.map((f) => f.name) });
      } catch (e) {
        const err = e instanceof ArgsError ? new EngineError("unsupported-arg", e.message, { arg: e.arg }) : e;
        return Object.assign(Promise.reject(err), { cancel() {}, id: null });
      }
      for (const w of parsed.warnings) opts.onLog?.(`warning: ${w}`, 24);
      const task = run(parsed.spec, {
        ...opts,
        // mounted in the caller's order: spec paths use the index into `inputs` ("/in/<index>/<name>")
        inputs,
        outputs: [parsed.output],
      });
      const output = parsed.output;
      const mapped = task.then((r) => ({ file: r.files[output], files: r.files, logs: r.logs, onDisk: r.onDisk }));
      return Object.assign(mapped, { cancel: task.cancel, id: task.id });
    },

    /** Run a job description directly (see JobSpec). Output paths must be "/out/<name>". */
    run(spec, opts = {}) {
      const outputs = opts.outputs || [String(spec.output?.path || "").replace(/^\/out\//, "")];
      const task = run(spec, { ...opts, outputs });
      const mapped = task.then((r) => ({ file: r.files[outputs[0]], files: r.files, logs: r.logs, onDisk: r.onDisk }));
      return Object.assign(mapped, { cancel: task.cancel, id: task.id });
    },

    /** Stream information, without converting. */
    probe(files, { signal } = {}) {
      const id = newJobId();
      return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new EngineError("aborted", "Cancelled"));
        pending.set(id, { resolve, reject });
        worker.postMessage({ type: "probe", id, inputs: files });
      });
    },

    /** Delete the temporary file behind a result. */
    async release(file) {
      const id = file && owners.get(file);
      if (!id) return;
      owners.delete(file);
      await removeJobDir(id);
    },

    /** Delete temporary results older than `olderThanMs` (default 6 hours), e.g. left by a closed tab. */
    async sweep({ olderThanMs = 6 * 3600e3 } = {}) {
      try {
        const root = await navigator.storage.getDirectory();
        const base = await root.getDirectoryHandle(opfsDir, { create: true });
        const now = Date.now();
        for await (const [name] of base.entries()) {
          const t = jobTime(name);
          if (!Number.isFinite(t) || now - t > olderThanMs) await base.removeEntry(name, { recursive: true }).catch(() => {});
        }
      } catch {
        // OPFS unavailable
      }
    },

    /** Whether the browser can encode H.264 at this size (the engine never encodes H.264 itself). */
    async canEncodeH264({ width = 1920, height = 1080, framerate = 30 } = {}) {
      if (typeof VideoEncoder === "undefined") return false;
      for (const profile of ["640028", "4d0028", "42001f"]) {
        try {
          const { supported } = await VideoEncoder.isConfigSupported({ codec: `avc1.${profile}`, width, height, framerate, avc: { format: "avc" } });
          if (supported) return true;
        } catch {
          // next
        }
      }
      return false;
    },

    /** Stop the worker. The engine cannot be used afterwards. */
    terminate() {
      worker?.terminate();
      worker = null;
      for (const [, job] of pending) job.reject(new EngineError("aborted", "Engine terminated"));
      pending.clear();
    },
  };
}
