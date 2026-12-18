import { expect } from "vitest";
import { commands } from "vitest/browser";
import { createEngine } from "../../dist/index.js";

let enginePromise = null;
export const engine = () => (enginePromise ||= createEngine());

export async function fixture(name) {
  // The dev server would compile a .ts (MPEG-TS) file as TypeScript: read those through the test runner
  if (name.endsWith(".ts")) {
    const b64 = await commands.readFile(`tests/fixtures/${name}`, "base64");
    return new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], name);
  }
  const resp = await fetch(`/tests/fixtures/${name}`);
  if (!resp.ok) throw new Error(`fixture ${name}: HTTP ${resp.status}`);
  return new File([await resp.blob()], name);
}

export const toBase64 = async (blob) => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

/** ffprobe on the host: { format, streams } */
export async function probeOnHost(file, extra = []) {
  return commands.ffprobe(await toBase64(file), file.name, extra);
}

export const streamsOf = (info, type) => info.streams.filter((s) => s.codec_type === type);

/**
 * Runs `args` with this engine and with the host's ffmpeg command-line program on the same fixtures and
 * checks that the results agree: stream types, codecs, video size and packet count, audio rate and channels,
 * duration (with `streamTimes` also each stream's start time and duration; `"start"`: start time only;
 * `audioPackets: n` the timestamps of the first n packets of each audio stream; `tags` the codec tags).
 * `refArgs`: different arguments for the host, where the engine does on its own what the host must be told. With `hostMayFail`, a command the host refuses (or whose result the host cannot read back) must fail the
 * same way with the engine.
 */
export async function compare(
  args, inputNames, outName,
  { durationTol = 0.15, packetsTol = 2, checkPackets = true, hostMayFail = false, streamTimes = false, audioPackets = 0, tags = false, refArgs = args } = {}
) {
  const e = await engine();
  const inputs = await Promise.all(inputNames.map(fixture));
  const extra = audioPackets ? ["-show_packets"] : [];
  let ref, refError;
  try {
    ref = await commands.ffmpegRef(refArgs, outName, extra);
  } catch (err) {
    if (!hostMayFail) throw err;
    refError = err;
  }
  let file;
  try {
    ({ file } = await e.exec(args, { inputs }));
  } catch (err) {
    if (refError) return { refused: true };
    const tail = (err.logs || []).slice(-12).join("\n");
    throw new Error(`engine failed (${err.code}): ${err.message}\n--- engine log ---\n${tail}`);
  }
  if (refError) {
    // The host refused the command or wrote a file its own ffprobe cannot read: the engine's file must be unreadable too
    const readable = await probeOnHost(new File([file], outName)).then(() => true, () => false);
    await e.release(file);
    if (!readable) return { refused: true };
    throw new Error(`the host failed on this command but the engine wrote a readable ${file.size}-byte file\n--- host ---\n${String(refError.message).slice(0, 600)}`);
  }
  const got = await probeOnHost(new File([file], outName), extra);
  const kinds = (info) => info.streams.map((s) => s.codec_type).join(",");
  expect(kinds(got), "stream types").toBe(kinds(ref));
  ref.streams.forEach((r, i) => {
    const g = got.streams[i];
    expect(g.codec_name, `stream ${i} codec`).toBe(r.codec_name);
    if (tags) expect(g.codec_tag_string, `stream ${i} codec tag`).toBe(r.codec_tag_string);
    // timestamps of the first audio packets (the video encoders differ, the audio ones do not)
    if (audioPackets && r.codec_type === "audio") {
      const times = (info) => info.packets.filter((p) => p.stream_index === i).slice(0, audioPackets).map((p) => `${p.pts_time}/${p.dts_time}`);
      expect(times(got), `stream ${i} first packet times (pts/dts)`).toEqual(times(ref));
    }
    if (r.codec_type === "video") {
      expect([g.width, g.height], `stream ${i} size`).toEqual([r.width, r.height]);
      if (checkPackets) expect(Math.abs(Number(g.nb_read_packets) - Number(r.nb_read_packets)), `stream ${i} frames ${g.nb_read_packets} vs ${r.nb_read_packets}`).toBeLessThanOrEqual(packetsTol);
    }
    if (r.codec_type === "audio") {
      expect(Number(g.sample_rate), `stream ${i} rate`).toBe(Number(r.sample_rate));
      expect(g.channels, `stream ${i} channels`).toBe(r.channels);
    }
    // where each stream starts and how long it is (A/V sync), when the container states it
    if (streamTimes) {
      for (const k of streamTimes === "start" ? ["start_time"] : ["start_time", "duration"]) {
        if (r[k] === undefined || r[k] === "N/A") continue;
        expect(Math.abs(Number(g[k]) - Number(r[k])), `stream ${i} ${k} ${g[k]} vs ${r[k]}`).toBeLessThanOrEqual(durationTol);
      }
    }
  });
  if (ref.format.duration) {
    expect(Math.abs(Number(got.format.duration) - Number(ref.format.duration)), `duration ${got.format.duration} vs ${ref.format.duration}`).toBeLessThanOrEqual(durationTol);
  }
  await e.release(file);
  return { got, ref, file };
}
