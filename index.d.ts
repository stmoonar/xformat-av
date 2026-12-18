// Types for xformat-av. The engine runs in a module Worker; everything here is called on the main thread.

export type EngineErrorCode =
  /** The job failed (bad input, unsupported codec, invalid filter...). `logs` has the details. */
  | "exit"
  /** Cancelled through `cancel()`, an AbortSignal or `terminate()`. */
  | "aborted"
  /** The disk (origin storage quota) filled up while writing the output. */
  | "no-space"
  /** The job needs an H.264 encoder and the browser has none (the engine does not ship one). */
  | "no-h264-encoder"
  /** An argument the engine does not understand. `arg` names it. */
  | "unsupported-arg"
  /** The wasm file could not be downloaded or compiled. */
  | "load-failed";

export class EngineError extends Error {
  name: "EngineError";
  code: EngineErrorCode;
  exitCode?: number;
  /** Engine log lines up to the failure. */
  logs: string[];
  /** For "unsupported-arg": the argument. */
  arg?: string;
}

export class ArgsError extends Error {
  arg?: string;
}

export interface EngineOptions {
  /** Where to load core.wasm from. Default: next to index.js (`new URL("./core.wasm", import.meta.url)`). */
  wasmURL?: string | URL;
  /** Where to load worker.js from. Default: next to index.js. */
  workerURL?: string | URL;
  /** OPFS directory for results. Default "xf-av-tmp". */
  opfsDir?: string;
  /** Download progress of core.wasm (total is 0 when the server sends no length). */
  onDownloadProgress?(loaded: number, total: number): void;
  /** For tests only. */
  testHooks?: {
    noH264?: boolean;
    noOPFS?: boolean;
    noBrowserDecoders?: boolean;
    quotaAfterBytes?: number;
    positionOffset?: number;
  };
}

export interface Progress {
  /** Seconds of output written so far. */
  time: number;
  /** time / duration, between 0 and 1; 0 when the length is unknown. */
  ratio: number;
}

export interface RunOptions {
  /** Input files. In `exec`, an argument like `-i clip.mov` refers to the input whose `name` is "clip.mov". */
  inputs?: File[];
  /** Expected output length in seconds; used only to compute `Progress.ratio`. Default: the longest input used, after -ss / -t. */
  duration?: number;
  onProgress?(progress: Progress): void;
  /** Engine log lines; `level` uses the libav scale (16 error, 24 warning, 32 info). */
  onLog?(line: string, level: number): void;
  signal?: AbortSignal;
}

export interface Result {
  /** The output. When `onDisk` is true it is backed by a file in OPFS: call `release(file)` when done with it. */
  file: File;
  /** All outputs by name (one for `exec`). */
  files: Record<string, File>;
  logs: string[];
  /** true: the output was written to OPFS; false: the browser has no OPFS and the output is in memory. */
  onDisk: boolean;
}

export interface Task extends Promise<Result> {
  /** Stops the job. The promise rejects with code "aborted" and the partial output is deleted. */
  cancel(): void;
  id: string | null;
}

export interface StreamInfo {
  index: number;
  type: "video" | "audio" | "subtitle" | "data" | "attachment" | "unknown";
  codec: string;
  duration?: number;
  bitRate?: number;
  width?: number;
  height?: number;
  frameRate?: number;
  pixelFormat?: string;
  /** Display rotation in degrees from the container's display matrix. */
  rotation?: number;
  /** A cover picture stored as a video stream. */
  attachedPic?: boolean;
  sampleRate?: number;
  channels?: number;
  profile?: string;
}

export interface ProbeResult {
  /** Set when the file could not be opened; the other fields are then missing. */
  error?: string;
  format?: string;
  duration?: number;
  bitRate?: number;
  streams?: StreamInfo[];
}

/**
 * A job description: what `exec` builds from arguments. Use it through `run` when you build jobs in code.
 * Inputs are mounted at "/in/<n>/<file name>", outputs are written to "/out/<name>".
 */
export interface JobSpec {
  inputs: Array<{
    path: string;
    format?: string;
    /** Seconds to skip at the start (like -ss before -i). */
    ss?: number;
    /** Seconds to read (like -t). */
    t?: number;
    loop?: boolean;
    framerate?: string;
    stream_loop?: number;
  }>;
  filter_complex?: string;
  output: {
    path: string;
    format?: string;
    maps?: Array<{ label: string } | { input: number; type?: "v" | "a" | "s" | "d"; index?: number; exclude?: boolean; optional?: boolean }>;
    no_video?: boolean;
    no_audio?: boolean;
    no_subtitles?: boolean;
    no_data?: boolean;
    video?: StreamSpec;
    audio?: StreamSpec;
    other?: { codec?: string };
    frames_video?: number;
    map_metadata?: number;
    metadata?: Record<string, string>;
    muxer_options?: Record<string, string>;
    shortest?: boolean;
    [key: string]: unknown;
  };
  /** libav log level for this job (default 32). */
  log_level?: number;
  [key: string]: unknown;
}

export interface StreamSpec {
  /** Encoder name, "copy", or "h264" (encoded by the browser). */
  codec?: string;
  filters?: string;
  rate?: string;
  pix_fmt?: string;
  bitrate?: number;
  maxrate?: number;
  bufsize?: number;
  quality?: number;
  crf?: number;
  gop?: number;
  keyint_sec?: number;
  tag?: string;
  options?: Record<string, string>;
  [key: string]: unknown;
}

export interface Engine {
  /**
   * Run a job given as command-line style arguments, e.g.
   * `exec(["-i", file.name, "-c:v", "h264", "-c:a", "aac", "out.mp4"], { inputs: [file] })`.
   * The last argument is the output name; its extension picks the container unless `-f` is given.
   */
  exec(args: string[], options?: RunOptions): Task;
  /** Run a job description directly. */
  run(spec: JobSpec, options?: RunOptions & { outputs?: string[] }): Task;
  /** Container and stream information, without converting. One result per file, in order. */
  probe(files: File[], options?: { signal?: AbortSignal }): Promise<ProbeResult[]>;
  /** Delete the OPFS file behind a result. Do this once the result has been saved or is no longer shown. */
  release(file: File): Promise<void>;
  /** Delete results older than `olderThanMs` (default 6 hours), e.g. left behind by a closed tab. */
  sweep(options?: { olderThanMs?: number }): Promise<void>;
  /** Whether the browser can encode H.264 at this size. */
  canEncodeH264(options?: { width?: number; height?: number; framerate?: number }): Promise<boolean>;
  /** Stop the worker; pending jobs reject with "aborted". The engine cannot be used afterwards. */
  terminate(): void;
}

/** Start the worker and load the engine (downloads core.wasm the first time; the browser caches it). */
export function createEngine(options?: EngineOptions): Promise<Engine>;

/** Translate arguments into a JobSpec without running anything. Throws ArgsError on an unsupported argument. */
export function argsToSpec(
  args: string[],
  context: { inputs: string[] },
): { spec: JobSpec; inputs: number[]; output: string; warnings: string[] };
