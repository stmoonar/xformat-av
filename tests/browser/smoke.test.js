import { describe, expect, it } from "vitest";
import { engine, fixture, probeOnHost, streamsOf } from "./helpers.js";

describe("smoke", () => {
  it("remuxes MP4 to MKV without re-encoding", async () => {
    const e = await engine();
    const input = await fixture("apollo11-clip.mp4");
    const { file } = await e.exec(["-i", input.name, "-c", "copy", "out.mkv"], { inputs: [input] });
    const info = await probeOnHost(file);
    expect(info.format.format_name).toContain("matroska");
    expect(streamsOf(info, "video")[0].codec_name).toBe("h264");
    expect(streamsOf(info, "audio")[0].codec_name).toBe("aac");
    // same as the command-line program: MKV keeps the 0.6 s pre-roll the MP4 edit list hid
    expect(Number(info.format.duration)).toBeCloseTo(9.33, 1);
    await e.release(file);
  });

  it("encodes VP8 + Vorbis WebM", async () => {
    const e = await engine();
    const input = await fixture("apollo11-clip.mp4");
    const { file } = await e.exec(
      ["-i", input.name, "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "5", "-b:v", "1M", "-c:a", "libvorbis", "out.webm"],
      { inputs: [input] }
    );
    const info = await probeOnHost(file);
    expect(streamsOf(info, "video")[0].codec_name).toBe("vp8");
    expect(streamsOf(info, "audio")[0].codec_name).toBe("vorbis");
    expect(Number(info.format.duration)).toBeCloseTo(8, 0);
  });

  it("encodes H.264 with the browser encoder + AAC into MP4", async () => {
    const e = await engine();
    const input = await fixture("apollo11-clip.mov");
    const { file } = await e.exec(
      ["-i", input.name, "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "out.mp4"],
      { inputs: [input] }
    );
    const info = await probeOnHost(file);
    const v = streamsOf(info, "video")[0];
    expect(v.codec_name).toBe("h264");
    expect(v.width).toBe(320);
    expect(Number(v.nb_read_packets)).toBe(120); // 8 s at 15 fps; the edit list drops the pre-roll frames
    expect(streamsOf(info, "audio")[0].codec_name).toBe("aac");
    expect(Number(info.format.duration)).toBeCloseTo(8, 0);
  });
});
