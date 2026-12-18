// Engine behaviour: progress, cancellation, errors, storage edge cases. Real NASA fixtures only.
import { describe, expect, it } from "vitest";
import { createEngine } from "../../dist/index.js";
import { engine, fixture, probeOnHost, streamsOf } from "./helpers.js";

const OPFS_DIR = "xf-av-tmp";

async function jobDirs(dir = OPFS_DIR) {
  const root = await navigator.storage.getDirectory();
  const base = await root.getDirectoryHandle(dir, { create: true });
  const names = [];
  for await (const [name] of base.entries()) names.push(name);
  return names;
}

// About 40 s of VP8 encoding at 320×180: long enough to cancel in the middle
const LONG_JOB = (name) => ["-stream_loop", "4", "-i", name, "-c:v", "libvpx", "-deadline", "good", "-cpu-used", "0", "-b:v", "2M", "-an", "long.webm"];

describe("engine", () => {
  it("reports monotonic progress that reaches the end", async () => {
    const e = await engine();
    const input = await fixture("apollo11-clip.mp4");
    const seen = [];
    const { file } = await e.exec(["-i", input.name, "-c:v", "libvpx", "-b:v", "500k", "-c:a", "libopus", "out.webm"], {
      inputs: [input],
      duration: 8,
      onProgress: (p) => seen.push(p.ratio),
    });
    expect(seen.length).toBeGreaterThan(1);
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]);
    expect(seen[seen.length - 1]).toBeGreaterThan(0.95);
    await e.release(file);
  });

  it("estimates the length for progress when none is given (-ss / -t applied)", async () => {
    const e = await engine();
    const input = await fixture("apollo11-clip.mp4");
    const seen = [];
    const { file } = await e.exec(["-ss", "2", "-i", input.name, "-t", "3", "-c:v", "libvpx", "-b:v", "300k", "-an", "cut.webm"], {
      inputs: [input],
      onProgress: (p) => seen.push(p),
    });
    const last = seen[seen.length - 1];
    expect(last.ratio).toBeGreaterThan(0.95);
    expect(last.time).toBeLessThan(3.2);
    await e.release(file);
  });

  it("cancels between steps, removes the temporary output and stays usable", async () => {
    const e = await engine();
    const input = await fixture("apollo11-clip.mp4");
    const before = await jobDirs();
    const controller = new AbortController();
    const task = e.exec(LONG_JOB(input.name), {
      inputs: [input],
      signal: controller.signal,
      onProgress: (p) => {
        if (p.time > 1) controller.abort();
      },
    });
    const err = await task.then(() => null, (x) => x);
    expect(err?.code).toBe("aborted");
    await new Promise((r) => setTimeout(r, 200));
    expect((await jobDirs()).filter((n) => !before.includes(n))).toEqual([]);
    const { file } = await e.exec(["-i", input.name, "-c", "copy", "again.mkv"], { inputs: [input] });
    expect(file.size).toBeGreaterThan(100_000);
    await e.release(file);
  });

  it("release() deletes the result's temporary file and sweep() old ones", async () => {
    const e = await engine();
    const input = await fixture("apollo11-clip.mp4");
    const { file } = await e.exec(["-i", input.name, "-c", "copy", "r.mkv"], { inputs: [input] });
    const withResult = await jobDirs();
    await e.release(file);
    const after = await jobDirs();
    expect(after.length).toBe(withResult.length - 1);
    const root = await navigator.storage.getDirectory();
    const base = await root.getDirectoryHandle(OPFS_DIR);
    await base.getDirectoryHandle("1-old-job", { create: true }); // timestamp 1 = 1970
    await e.sweep({ olderThanMs: 60_000 });
    expect(await jobDirs()).not.toContain("1-old-job");
  });

  it("fails with no-h264-encoder when the browser cannot encode H.264", async () => {
    const e = await createEngine({ testHooks: { noH264: true } });
    const input = await fixture("apollo11-clip.mp4");
    const err = await e.exec(["-i", input.name, "-c:v", "libx264", "-an", "x.mp4"], { inputs: [input] }).then(() => null, (x) => x);
    expect(err?.code).toBe("no-h264-encoder");
    e.terminate();
  });

  it("fails with no-space when storage runs out, and cleans up", async () => {
    const before = await jobDirs();
    const e = await createEngine({ testHooks: { quotaAfterBytes: 200_000 } });
    const input = await fixture("apollo11-clip.mp4");
    const err = await e.exec(["-i", input.name, "-c", "copy", "big.mkv"], { inputs: [input] }).then(() => null, (x) => x);
    expect(err?.code).toBe("no-space");
    expect((await jobDirs()).filter((n) => !before.includes(n))).toEqual([]);
    e.terminate();
  });

  it("writes at file positions beyond 4 GB", async () => {
    const offset = 4.5 * 2 ** 30;
    const e = await createEngine({ testHooks: { positionOffset: offset } });
    const input = await fixture("apollo11-clip.mp4");
    const { file } = await e.exec(["-i", input.name, "-c", "copy", "-movflags", "+faststart", "far.mp4"], { inputs: [input] });
    expect(file.size).toBeGreaterThan(offset);
    const tail = new File([file.slice(offset)], "far.mp4");
    const info = await probeOnHost(tail);
    expect(streamsOf(info, "video")[0].codec_name).toBe("h264");
    expect(Number(info.format.duration)).toBeCloseTo(8, 0);
    await e.release(file);
    e.terminate();
  });

  it("falls back to memory when OPFS is not available", async () => {
    const e = await createEngine({ testHooks: { noOPFS: true } });
    const input = await fixture("apollo11-clip.mp4");
    const r = await e.exec(["-i", input.name, "-c", "copy", "mem.mkv"], { inputs: [input] });
    expect(r.onDisk).toBe(false);
    const info = await probeOnHost(new File([r.file], "mem.mkv"));
    expect(streamsOf(info, "audio")[0].codec_name).toBe("aac");
    e.terminate();
  });

  it("rejects unsupported arguments before starting", async () => {
    const e = await engine();
    const input = await fixture("apollo11-clip.mp4");
    const err = await e.exec(["-i", input.name, "-bsf:v", "h264_mp4toannexb", "x.ts"], { inputs: [input] }).then(() => null, (x) => x);
    expect(err?.code).toBe("unsupported-arg");
    expect(err?.arg).toBe("-bsf:v");
  });

  it("reports a readable error with logs for a broken input", async () => {
    const e = await engine();
    const real = await fixture("apollo11-clip.mp4");
    const broken = new File([real.slice(0, 2000)], "broken.mp4"); // truncated real file
    const err = await e.exec(["-i", broken.name, "-c", "copy", "x.mkv"], { inputs: [broken] }).then(() => null, (x) => x);
    expect(err?.code).toBe("exit");
    expect(err.message).toMatch(/input/i);
    expect(err.logs.length).toBeGreaterThan(0);
  });

  it("probes streams without converting", async () => {
    const e = await engine();
    const [mp4, mp3] = await Promise.all([fixture("apollo11-clip.mp4"), fixture("apollo11-clip.mp3")]);
    const [a, b] = await e.probe([mp4, mp3]);
    expect(a.duration).toBeCloseTo(8, 0);
    expect(a.streams.map((s) => s.type)).toEqual(["video", "audio"]);
    expect(a.streams[0]).toMatchObject({ codec: "h264", width: 320, height: 180 });
    expect(b.streams[0]).toMatchObject({ type: "audio", codec: "mp3" });
  });

  it("runs a job description directly", async () => {
    const e = await engine();
    const input = await fixture("apollo11-clip.mp4");
    const { file } = await e.run(
      {
        inputs: [{ path: `/in/0/${input.name}`, ss: 1, t: 2 }],
        output: { path: "/out/clip.mp3", audio: { codec: "libmp3lame", bitrate: 128000 }, no_video: true },
      },
      { inputs: [input] }
    );
    const info = await probeOnHost(new File([file], "clip.mp3"));
    expect(Number(info.format.duration)).toBeCloseTo(2, 1);
    await e.release(file);
  });

  it("decodes AAC with the browser, keeping the source length (edit list applied)", async () => {
    const e = await engine();
    const input = await fixture("apollo11-clip.mp4"); // HE-AAC 22.05 kHz, 0.6 s pre-roll hidden by an edit list
    const lines = [];
    const { file } = await e.exec(["-i", input.name, "-vn", "-c:a", "pcm_s16le", "a.wav"], { inputs: [input], onLog: (l) => lines.push(l) });
    expect(lines.join("\n")).toMatch(/decoded by the browser/);
    const info = await probeOnHost(new File([file], "a.wav"));
    expect(Number(info.format.duration)).toBeCloseTo(8.006, 1);
    await e.release(file);
  });

  it("falls back to the built-in AAC decoder", async () => {
    const e = await createEngine({ testHooks: { noBrowserDecoders: true } });
    const input = await fixture("apollo11-clip.mp4");
    const lines = [];
    const { file } = await e.exec(["-i", input.name, "-vn", "-c:a", "pcm_s16le", "a.wav"], { inputs: [input], onLog: (l) => lines.push(l) });
    expect(lines.join("\n")).not.toMatch(/decoded by the browser/);
    const info = await probeOnHost(new File([file], "a.wav"));
    expect(Number(info.format.duration)).toBeCloseTo(8.006, 1);
    await e.release(file);
    e.terminate();
  });

  it("turns a rotation-tagged video upright when re-encoding, and keeps the tag on stream copy", async () => {
    const e = await engine();
    const input = await fixture("apollo11-clip-rot90.mp4"); // 320×180 pixels, rotation 90
    const enc = await e.exec(["-i", input.name, "-c:v", "libvpx", "-b:v", "500k", "-an", "up.webm"], { inputs: [input] });
    const v1 = streamsOf(await probeOnHost(new File([enc.file], "up.webm")), "video")[0];
    expect([v1.width, v1.height]).toEqual([180, 320]);
    await e.release(enc.file);
    const copy = await e.exec(["-i", input.name, "-c", "copy", "same.mp4"], { inputs: [input] });
    const v2 = streamsOf(await probeOnHost(new File([copy.file], "same.mp4")), "video")[0];
    expect([v2.width, v2.height]).toEqual([320, 180]);
    expect(Math.abs(v2.side_data_list?.find((d) => "rotation" in d)?.rotation)).toBe(90);
    await e.release(copy.file);
  });

  it("resolves -i names whatever the order of the inputs list, and same-named files in turn", async () => {
    const e = await engine();
    const mp4 = await fixture("apollo11-clip.mp4");
    const mp3 = await fixture("apollo11-clip.mp3");
    const r1 = await e.exec(["-i", mp4.name, "-i", mp3.name, "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-shortest", "mix.mkv"], { inputs: [mp3, mp4] });
    const s1 = (await probeOnHost(new File([r1.file], "mix.mkv"))).streams.map((s) => s.codec_name);
    expect(s1).toEqual(["h264", "mp3"]);
    await e.release(r1.file);
    const portrait = await fixture("apollo11-clip-portrait.mp4");
    const twin = new File([portrait], mp4.name, { type: "video/mp4" }); // same name, different file
    const r2 = await e.exec(["-i", mp4.name, "-i", mp4.name, "-map", "1:v:0", "-c", "copy", "second.mp4"], { inputs: [mp4, twin] });
    const v = streamsOf(await probeOnHost(new File([r2.file], "second.mp4")), "video")[0];
    expect([v.width, v.height]).toEqual([100, 180]);
    await e.release(r2.file);
  });
});
