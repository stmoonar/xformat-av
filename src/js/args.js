// Translate a limited set of FFmpeg-style command-line arguments into a job description (JSON spec)
// for the engine's processing loop. Only the options listed in README "Supported arguments" are accepted;
// anything else throws, so a missing feature shows up as an error instead of a silently different result.

export class ArgsError extends Error {
  constructor(message, arg) {
    super(message);
    this.name = "ArgsError";
    this.arg = arg;
  }
}

const H264_NAMES = new Set(["h264", "libx264", "libopenh264", "h264_webcodecs"]);
const IGNORED_FLAGS = new Set(["-y", "-n", "-hide_banner", "-nostdin", "-nostats", "-stats"]);
const IGNORED_WITH_VALUE = new Set(["-loglevel", "-v", "-threads", "-stats_period"]);

/** "1500k" / "1.5M" / "192000" -> bits */
export function parseBitrate(v, arg) {
  const m = /^(\d+(?:\.\d+)?)([kKmMgG]?)$/.exec(String(v).trim());
  if (!m) throw new ArgsError(`Bad value for ${arg}: ${v}`, arg);
  const mult = { "": 1, k: 1e3, K: 1e3, m: 1e6, M: 1e6, g: 1e9, G: 1e9 }[m[2]];
  return Math.round(Number(m[1]) * mult);
}

/** "12.5" / "00:01:02.5" / "1:02" -> seconds */
export function parseTime(v, arg) {
  const s = String(v).trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  const m = /^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(s);
  if (!m) throw new ArgsError(`Bad time for ${arg}: ${v}`, arg);
  return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/** "-map" value -> map entry */
export function parseMap(v) {
  let s = String(v);
  if (/^\[.*\]$/.test(s)) return { label: s.slice(1, -1) };
  const entry = {};
  if (s.startsWith("-")) {
    entry.exclude = true;
    s = s.slice(1);
  }
  if (s.endsWith("?")) {
    entry.optional = true;
    s = s.slice(0, -1);
  }
  const parts = s.split(":");
  const input = Number(parts[0]);
  if (!Number.isInteger(input) || input < 0) throw new ArgsError(`Bad -map value: ${v}`, "-map");
  entry.input = input;
  if (parts.length > 1) {
    if (/^[vasdt]$/.test(parts[1])) {
      entry.type = parts[1];
      if (parts.length > 2) entry.index = Number(parts[2]);
    } else if (/^\d+$/.test(parts[1])) {
      entry.index = Number(parts[1]);
    } else {
      throw new ArgsError(`Unsupported -map stream specifier: ${v}`, "-map");
    }
    if (parts.length > 3 || (entry.index !== undefined && !Number.isInteger(entry.index))) {
      throw new ArgsError(`Unsupported -map stream specifier: ${v}`, "-map");
    }
  }
  return entry;
}

/** "-metadata:s:v:0" -> { type: "v", index: 0 } */
function streamSpecifier(opt) {
  const parts = opt.split(":").slice(1); // ["s","v","0"]
  if (parts[0] !== "s") throw new ArgsError(`Unsupported specifier in ${opt}`, opt);
  const out = {};
  if (parts[1] && /^[vasdt]$/.test(parts[1])) out.type = parts[1];
  if (parts[2] !== undefined) out.index = Number(parts[2]);
  return out;
}

function splitKeyValue(v, arg) {
  const i = String(v).indexOf("=");
  if (i <= 0) throw new ArgsError(`Expected key=value for ${arg}: ${v}`, arg);
  return [v.slice(0, i), v.slice(i + 1)];
}

/**
 * @param {string[]} args the arguments, without the program name
 * @param {{ inputs: string[], inputDir?: (index: number, name: string) => string, outputDir?: string }} ctx
 *   inputs: names of the files available to "-i"; returned paths are `${inputDir(i)}/${name}`
 * @returns {{ spec: object, inputs: number[], output: string, warnings: string[] }}
 *   inputs: for each spec input, the index into ctx.inputs; output: the output file name
 */
export function argsToSpec(args, ctx) {
  const inputDir = ctx.inputDir || ((i) => `/in/${i}`);
  const outputDir = ctx.outputDir || "/out";
  const warnings = [];
  const spec = { inputs: [], output: {} };
  const used = [];
  const out = spec.output;
  const video = {};
  const audio = {};
  let pending = {}; // options waiting for the next -i
  let outputName = null;
  let outputT = null;

  const take = (i) => {
    if (i + 1 >= args.length) throw new ArgsError(`Missing value for ${args[i]}`, args[i]);
    return String(args[i + 1]);
  };
  const setCodec = (target, v) => {
    target.codec = H264_NAMES.has(v) ? "h264" : v;
  };

  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (IGNORED_FLAGS.has(a)) continue;
    if (IGNORED_WITH_VALUE.has(a)) {
      i++;
      continue;
    }
    if (!a.startsWith("-") || a === "-") {
      if (outputName !== null) throw new ArgsError(`Only one output is supported (got ${outputName} and ${a})`, a);
      outputName = a;
      continue;
    }
    const v = () => take(i++);
    switch (a) {
      case "-i": {
        const name = v();
        // two files with the same name (e.g. merging clip.mp4 from two folders): the n-th "-i clip.mp4"
        // is the n-th such file; naming one file more often than provided reads it again
        let idx = ctx.inputs.findIndex((n, i) => n === name && !used.includes(i));
        if (idx < 0) idx = ctx.inputs.indexOf(name);
        if (idx < 0) throw new ArgsError(`Input ${name} was not provided`, a);
        const input = { path: `${inputDir(idx)}/${name}` };
        if (pending.ss !== undefined) input.ss = pending.ss;
        if (pending.t !== undefined) input.t = pending.t;
        if (pending.loop) input.loop = 1;
        if (pending.framerate) input.framerate = pending.framerate;
        if (pending.format) input.format = pending.format;
        if (pending.stream_loop) input.stream_loop = pending.stream_loop;
        spec.inputs.push(input);
        used.push(idx);
        pending = {};
        break;
      }
      case "-ss":
        if (!args.slice(i + 2).includes("-i")) throw new ArgsError("-ss is only supported before -i", a);
        pending.ss = parseTime(v(), a);
        break;
      case "-t": {
        const t = parseTime(v(), a);
        // before an -i: input option; after all inputs: limits the output
        if (args.slice(i + 1).includes("-i")) pending.t = t;
        else outputT = t;
        break;
      }
      case "-to":
        throw new ArgsError("-to is not supported; use -t", a);
      case "-loop": {
        const val = v();
        if (args.slice(i + 1).includes("-i")) pending.loop = val !== "0" && val !== "-1" ? 1 : 0;
        else (out.muxer_options ||= {}).loop = val;
        break;
      }
      case "-stream_loop":
        pending.stream_loop = Number(v());
        break;
      case "-framerate":
        pending.framerate = v();
        break;
      case "-f": {
        const val = v();
        if (args.slice(i + 1).includes("-i")) pending.format = val;
        else out.format = val;
        break;
      }
      case "-c":
      case "-codec":
        out.codec = v();
        if (H264_NAMES.has(out.codec)) out.codec = "h264";
        break;
      case "-c:v":
      case "-vcodec":
      case "-codec:v":
        setCodec(video, v());
        break;
      case "-c:a":
      case "-acodec":
      case "-codec:a":
        setCodec(audio, v());
        break;
      case "-c:s":
      case "-c:d":
        (out.other ||= {}).codec = v();
        break;
      case "-map":
        (out.maps ||= []).push(parseMap(v()));
        break;
      case "-vf":
      case "-filter:v":
        video.filters = v();
        break;
      case "-af":
      case "-filter:a":
        audio.filters = v();
        break;
      case "-filter_complex":
      case "-lavfi":
        spec.filter_complex = v();
        break;
      case "-b:v":
        video.bitrate = parseBitrate(v(), a);
        break;
      case "-maxrate":
      case "-maxrate:v":
        video.maxrate = parseBitrate(v(), a);
        break;
      case "-bufsize":
      case "-bufsize:v":
        video.bufsize = parseBitrate(v(), a);
        break;
      case "-b:a":
        audio.bitrate = parseBitrate(v(), a);
        break;
      case "-q:a":
      case "-qscale:a":
        audio.quality = Number(v());
        break;
      case "-ar":
        audio.sample_rate = Number(v());
        break;
      case "-r":
        video.rate = v();
        break;
      case "-pix_fmt":
        video.pix_fmt = v();
        break;
      case "-an":
        out.no_audio = true;
        break;
      case "-vn":
        out.no_video = true;
        break;
      case "-sn":
        out.no_subtitles = true;
        break;
      case "-dn":
        out.no_data = true;
        break;
      case "-tag:v":
        video.tag = v();
        break;
      case "-map_metadata":
        out.map_metadata = Number(v());
        break;
      case "-movflags":
      case "-id3v2_version":
        (out.muxer_options ||= {})[a.slice(1)] = v();
        break;
      case "-shortest":
        out.shortest = true;
        break;
      case "-frames:v":
      case "-vframes":
        out.frames_video = Number(v());
        break;
      case "-fps_mode":
      case "-vsync": {
        const val = v();
        if (val !== "passthrough" && val !== "vfr" && val !== "0" && val !== "auto") {
          warnings.push(`${a} ${val} is treated as passthrough`);
        }
        break;
      }
      case "-color_primaries":
      case "-color_trc":
      case "-colorspace":
        video[a.slice(1)] = v();
        break;
      case "-deadline":
      case "-cpu-used":
        (video.options ||= {})[a.slice(1)] = v();
        break;
      case "-preset": {
        const val = v();
        warnings.push(`-preset ${val} is ignored (the browser chooses the H.264 encoder speed)`);
        break;
      }
      case "-tune": {
        const val = v();
        if (val === "stillimage") video.keyint_sec = 10;
        else warnings.push(`-tune ${val} is ignored`);
        break;
      }
      case "-crf":
        video.crf = Number(v());
        break;
      case "-g":
        video.gop = Number(v());
        break;
      default: {
        if (a.startsWith("-metadata:s")) {
          const [key, value] = splitKeyValue(v(), a);
          (out.stream_metadata ||= []).push({ ...streamSpecifier(a), key, value });
        } else if (a === "-metadata") {
          const [key, value] = splitKeyValue(v(), a);
          (out.metadata ||= {})[key] = value;
        } else if (a.startsWith("-disposition")) {
          const type = a.split(":")[1];
          (out.dispositions ||= []).push({ type: type || "", value: v() });
        } else {
          throw new ArgsError(`Unsupported argument: ${a}`, a);
        }
      }
    }
  }
  if (!spec.inputs.length) throw new ArgsError("No input (-i)", "-i");
  if (outputName === null) throw new ArgsError("No output file name", "");
  if (Object.keys(pending).length) throw new ArgsError(`Options after the last -i must come before the output (${Object.keys(pending).join(", ")})`, "");
  if (outputT !== null) for (const input of spec.inputs) if (input.t === undefined) input.t = outputT;
  if (Object.keys(video).length) out.video = video;
  if (Object.keys(audio).length) out.audio = audio;
  out.path = `${outputDir}/${outputName}`;
  return { spec, inputs: used, output: outputName, warnings };
}
