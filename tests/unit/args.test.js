import { describe, expect, it } from "vitest";
import { ArgsError, argsToSpec, parseBitrate, parseMap, parseTime } from "../../src/js/args.js";

const ctx = { inputs: ["a.mp4", "b.png"] };

describe("argsToSpec", () => {
  it("maps inputs to mount paths and options to the right file", () => {
    const { spec, inputs, output } = argsToSpec(["-ss", "2", "-i", "a.mp4", "-t", "3", "-c", "copy", "out.mp4"], ctx);
    expect(inputs).toEqual([0]);
    expect(output).toBe("out.mp4");
    expect(spec.inputs).toEqual([{ path: "/in/0/a.mp4", ss: 2, t: 3 }]);
    expect(spec.output).toMatchObject({ path: "/out/out.mp4", codec: "copy" });
  });

  it("treats -t before -i as an input option and -loop / -f by position", () => {
    const { spec } = argsToSpec(["-loop", "1", "-framerate", "5", "-i", "b.png", "-t", "4", "-i", "a.mp4", "-loop", "0", "-f", "gif", "o.gif"], ctx);
    expect(spec.inputs[0]).toEqual({ path: "/in/1/b.png", loop: 1, framerate: "5" });
    expect(spec.inputs[1]).toEqual({ path: "/in/0/a.mp4", t: 4 });
    expect(spec.output.muxer_options).toEqual({ loop: "0" });
    expect(spec.output.format).toBe("gif");
  });

  it("maps every H.264 encoder name to the browser encoder", () => {
    for (const name of ["libx264", "libopenh264", "h264", "h264_webcodecs"]) {
      expect(argsToSpec(["-i", "a.mp4", "-c:v", name, "o.mp4"], ctx).spec.output.video.codec).toBe("h264");
    }
    const { spec, warnings } = argsToSpec(["-i", "a.mp4", "-c:v", "libx264", "-preset", "veryfast", "-tune", "stillimage", "-crf", "20", "o.mp4"], ctx);
    expect(spec.output.video).toMatchObject({ codec: "h264", keyint_sec: 10, crf: 20 });
    expect(warnings.join()).toMatch(/preset/);
  });

  it("parses rates, filters, metadata, dispositions and muxer options", () => {
    const { spec } = argsToSpec(
      ["-i", "a.mp4", "-b:v", "1.5M", "-maxrate", "1500k", "-bufsize", "3000k", "-vf", "scale=-2:720", "-af", "volume=2",
        "-b:a", "192k", "-ar", "44100", "-q:a", "6", "-metadata", "title=X", "-metadata:s:v:0", "rotate=0",
        "-disposition:v", "attached_pic", "-movflags", "+faststart", "-id3v2_version", "3", "-map_metadata", "0", "o.mp4"],
      ctx
    );
    expect(spec.output.video).toMatchObject({ bitrate: 1_500_000, maxrate: 1_500_000, bufsize: 3_000_000, filters: "scale=-2:720" });
    expect(spec.output.audio).toMatchObject({ bitrate: 192_000, sample_rate: 44100, quality: 6, filters: "volume=2" });
    expect(spec.output.metadata).toEqual({ title: "X" });
    expect(spec.output.stream_metadata).toEqual([{ type: "v", index: 0, key: "rotate", value: "0" }]);
    expect(spec.output.dispositions).toEqual([{ type: "v", value: "attached_pic" }]);
    expect(spec.output.muxer_options).toEqual({ movflags: "+faststart", id3v2_version: "3" });
    expect(spec.output.map_metadata).toBe(0);
  });

  it("applies an output -t to every input", () => {
    const { spec } = argsToSpec(["-ss", "1", "-i", "a.mp4", "-t", "2.5", "o.mp4"], ctx);
    expect(spec.inputs[0]).toMatchObject({ ss: 1, t: 2.5 });
  });

  it("rejects unknown arguments, missing inputs and two outputs", () => {
    expect(() => argsToSpec(["-i", "a.mp4", "-bsf:v", "x", "o.ts"], ctx)).toThrow(ArgsError);
    expect(() => argsToSpec(["-i", "missing.mp4", "o.mp4"], ctx)).toThrow(/not provided/);
    expect(() => argsToSpec(["-i", "a.mp4", "o1.mp4", "o2.mp4"], ctx)).toThrow(/one output/);
    expect(() => argsToSpec(["-i", "a.mp4"], ctx)).toThrow(/output/);
    expect(() => argsToSpec(["-i", "a.mp4", "-ss", "3", "o.mp4"], ctx)).toThrow(/-ss/);
  });
});

describe("value parsers", () => {
  it("parseBitrate", () => {
    expect(parseBitrate("192k")).toBe(192000);
    expect(parseBitrate("1.5M")).toBe(1500000);
    expect(parseBitrate("800")).toBe(800);
    expect(() => parseBitrate("fast", "-b:v")).toThrow(ArgsError);
  });
  it("parseTime", () => {
    expect(parseTime("12.5")).toBe(12.5);
    expect(parseTime("01:02")).toBe(62);
    expect(parseTime("1:00:01.5")).toBe(3601.5);
    expect(() => parseTime("abc", "-ss")).toThrow(ArgsError);
  });
  it("parseMap", () => {
    expect(parseMap("0")).toEqual({ input: 0 });
    expect(parseMap("0:v:0")).toEqual({ input: 0, type: "v", index: 0 });
    expect(parseMap("0:a:0?")).toEqual({ input: 0, type: "a", index: 0, optional: true });
    expect(parseMap("-0:v?")).toEqual({ input: 0, type: "v", exclude: true, optional: true });
    expect(parseMap("1:0")).toEqual({ input: 1, index: 0 });
    expect(parseMap("[out]")).toEqual({ label: "out" });
    expect(() => parseMap("0:m:language:eng")).toThrow(ArgsError);
  });
});
