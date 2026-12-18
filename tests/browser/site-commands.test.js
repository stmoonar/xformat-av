// Every command shape xFormat.space builds for its compatibility engine (src/utils/ffmpegArgs.js and the
// media components), run by this engine and by the host's ffmpeg command-line program on the same fixture.
// The results must agree on streams, codecs, sizes, sample rates and duration.
import { describe, expect, it } from "vitest";
import { commands } from "vitest/browser";
import { engine, fixture, probeOnHost, streamsOf } from "./helpers.js";

const X264 = ["-c:v", "h264", "-preset", "veryfast", "-pix_fmt", "yuv420p"];
const VP8 = ["-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "5"];
const SCALE_144 = "scale=w=if(gt(iw\\,ih)\\,-2\\,trunc(min(iw\\,144)/2)*2):h=if(gt(iw\\,ih)\\,trunc(min(ih\\,144)/2)*2\\,-2)";

async function compare(args, inputNames, outName, { durationTol = 0.15, packetsTol = 2, checkPackets = true } = {}) {
  const e = await engine();
  const inputs = await Promise.all(inputNames.map(fixture));
  const { file } = await e.exec(args, { inputs });
  const got = await probeOnHost(new File([file], outName));
  const ref = await commands.ffmpegRef(args, outName);
  const kinds = (info) => info.streams.map((s) => s.codec_type).join(",");
  expect(kinds(got), "stream types").toBe(kinds(ref));
  ref.streams.forEach((r, i) => {
    const g = got.streams[i];
    expect(g.codec_name, `stream ${i} codec`).toBe(r.codec_name);
    if (r.codec_type === "video") {
      expect([g.width, g.height], `stream ${i} size`).toEqual([r.width, r.height]);
      if (checkPackets) expect(Math.abs(Number(g.nb_read_packets) - Number(r.nb_read_packets)), `stream ${i} frames ${g.nb_read_packets} vs ${r.nb_read_packets}`).toBeLessThanOrEqual(packetsTol);
    }
    if (r.codec_type === "audio") {
      expect(Number(g.sample_rate), `stream ${i} rate`).toBe(Number(r.sample_rate));
      expect(g.channels, `stream ${i} channels`).toBe(r.channels);
    }
  });
  if (ref.format.duration) {
    expect(Math.abs(Number(got.format.duration) - Number(ref.format.duration)), `duration ${got.format.duration} vs ${ref.format.duration}`).toBeLessThanOrEqual(durationTol);
  }
  await e.release(file);
  return { got, ref, file };
}

describe("format conversion (FormatConverter)", () => {
  const base = (f) => ["-i", f, "-map_metadata", "0", "-sn", "-dn"];
  it("mp4 → mov, stream copy", () => compare([...base("apollo11-clip.mp4"), "-c", "copy", "-movflags", "+faststart", "out.mov"], ["apollo11-clip.mp4"], "out.mov"));
  it("mov → mkv, stream copy", () => compare([...base("apollo11-clip.mov"), "-c", "copy", "out.mkv"], ["apollo11-clip.mov"], "out.mkv"));
  it("mov → mp4, H.264 + AAC", () =>
    compare([...base("apollo11-clip.mov"), ...X264, "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "out.mp4"], ["apollo11-clip.mov"], "out.mp4"));
  it("mp4 → webm, VP8 + Vorbis", () => compare([...base("apollo11-clip.mp4"), ...VP8, "-b:v", "1M", "-c:a", "libvorbis", "-q:a", "6", "out.webm"], ["apollo11-clip.mp4"], "out.webm"));
  it("mp4 → avi, H.264 + MP3", () => compare([...base("apollo11-clip.mp4"), ...X264, "-c:a", "libmp3lame", "-b:a", "192k", "out.avi"], ["apollo11-clip.mp4"], "out.avi"));
  it("mp4 → flv, H.264 + AAC 44.1 kHz", () => compare([...base("apollo11-clip.mp4"), ...X264, "-c:a", "aac", "-ar", "44100", "-b:a", "192k", "out.flv"], ["apollo11-clip.mp4"], "out.flv"));
  it("mp4 → mkv, H.264 + AAC", () => compare([...base("apollo11-clip.mp4"), ...X264, "-c:a", "aac", "-b:a", "192k", "out.mkv"], ["apollo11-clip.mp4"], "out.mkv"));
  for (const [ext, audio] of [
    ["mp3", ["-c:a", "libmp3lame", "-id3v2_version", "3", "-b:a", "192k"]],
    ["m4a", ["-c:a", "aac", "-b:a", "192k", "-f", "mp4", "-movflags", "+faststart"]],
    ["wav", ["-c:a", "pcm_s16le"]],
    ["ogg", ["-c:a", "libvorbis", "-q:a", "6"]],
    ["opus", ["-c:a", "libopus", "-b:a", "128k"]],
    ["flac", ["-c:a", "flac"]],
    ["aac", ["-c:a", "aac", "-b:a", "192k"]],
  ]) {
    it(`mp4 → ${ext} (audio only)`, () => compare([...base("apollo11-clip.mp4"), "-vn", ...audio, `out.${ext}`], ["apollo11-clip.mp4"], `out.${ext}`));
  }
});

describe("video compression (VideoCompressor)", () => {
  it("bitrate + short side 144, AAC", () =>
    compare(["-i", "apollo11-clip.mp4", ...X264, "-b:v", "300k", "-maxrate", "300k", "-bufsize", "600k", "-vf", SCALE_144, "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", "compressed.mp4"], ["apollo11-clip.mp4"], "compressed.mp4"));
  it("bitrate, audio copied", () =>
    compare(["-i", "apollo11-clip.mp4", ...X264, "-b:v", "200k", "-maxrate", "200k", "-bufsize", "400k", "-c:a", "copy", "-movflags", "+faststart", "compressed.mp4"], ["apollo11-clip.mp4"], "compressed.mp4"));
  // AVI keeps only decode times: the frames a B-frame decoder returns at the end have no timestamp
  it("HEVC AVI (B-frames) → MP4", () =>
    compare(["-i", "apollo11-clip-hevc.avi", ...X264, "-b:v", "300k", "-maxrate", "300k", "-bufsize", "600k", "-c:a", "copy", "-movflags", "+faststart", "compressed.mp4"], ["apollo11-clip-hevc.avi"], "compressed.mp4"));
  it("webm, no audio", () => compare(["-i", "apollo11-clip.mp4", ...VP8, "-b:v", "200k", "-maxrate", "200k", "-bufsize", "400k", "-an", "compressed.webm"], ["apollo11-clip.mp4"], "compressed.webm"));
});

describe("trim / rotate / crop / resize / speed (MediaTrimmer and friends)", () => {
  it("precise trim 2–5 s", () =>
    compare(["-ss", "2", "-i", "apollo11-clip.mp4", "-t", "3", "-map", "0:v:0", ...X264, "-map", "0:a:0?", "-c:a", "aac", "-movflags", "+faststart", "trimmed.mp4"], ["apollo11-clip.mp4"], "trimmed.mp4"));
  it("fast trim (stream copy)", () =>
    compare(["-ss", "2", "-i", "apollo11-clip.mp4", "-t", "3", "-map", "0:v:0", "-c:v", "copy", "-map", "0:a:0?", "-c:a", "copy", "-movflags", "+faststart", "trimmed.mp4"], ["apollo11-clip.mp4"], "trimmed.mp4"));
  it("audio trim, stream copy", () => compare(["-ss", "1", "-i", "apollo11-clip.mp3", "-t", "4", "-c", "copy", "trimmed.mp3"], ["apollo11-clip.mp3"], "trimmed.mp3", { durationTol: 0.1 }));
  it("rotate 90 + flip", () =>
    compare(["-i", "apollo11-clip.mp4", "-map", "0:v:0", "-map", "0:a:0?", "-vf", "transpose=1,hflip", "-metadata:s:v:0", "rotate=0", ...X264, "-c:a", "copy", "-movflags", "+faststart", "rotated.mp4"], ["apollo11-clip.mp4"], "rotated.mp4"));
  it("crop preview: one PNG frame, container guessed from .png", () =>
    compare(["-ss", "1", "-i", "apollo11-clip.mp4", "-frames:v", "1", "-an", "-c:v", "png", "crop-frame.png"], ["apollo11-clip.mp4"], "crop-frame.png"));
  it("crop to a square", () =>
    compare(["-i", "apollo11-clip.mp4", "-map", "0:v:0", "-map", "0:a:0?", "-vf", "crop=180:180:70:0", ...X264, "-c:a", "copy", "-movflags", "+faststart", "cropped.mp4"], ["apollo11-clip.mp4"], "cropped.mp4"));
  it("resize short side 144", () =>
    compare(["-i", "apollo11-clip.mp4", "-map", "0:v:0", "-map", "0:a:0?", "-vf", SCALE_144, ...X264, "-c:a", "copy", "-movflags", "+faststart", "resized.mp4"], ["apollo11-clip.mp4"], "resized.mp4"));
  it("speed ×2 with sound", () =>
    compare(["-i", "apollo11-clip.mp4", "-map", "0:v:0", "-filter:v", "setpts=PTS/2", "-map", "0:a:0?", "-filter:a", "atempo=2", "-c:a", "aac", "-b:a", "192k", ...X264, "-movflags", "+faststart", "fast.mp4"], ["apollo11-clip.mp4"], "fast.mp4", { checkPackets: false }));
  it("speed ×0.5, audio only (atempo)", () =>
    compare(["-i", "apollo11-clip.mp4", "-map", "0:a:0", "-vn", "-filter:a", "atempo=0.5", "-c:a", "libmp3lame", "-id3v2_version", "3", "-b:a", "192k", "slow.mp3"], ["apollo11-clip.mp4"], "slow.mp3", { durationTol: 0.2 }));
  it("mute (video stream copy)", () => compare(["-i", "apollo11-clip.mp4", "-map", "0:v:0", "-c:v", "copy", "-an", "-sn", "-dn", "muted.mp4"], ["apollo11-clip.mp4"], "muted.mp4"));
});

describe("GIF / frames", () => {
  it("video → GIF with a two-pass palette", () =>
    compare(["-ss", "1.00", "-t", "3.00", "-i", "apollo11-clip.mp4", "-vf", "fps=10,scale='min(240,iw)':-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5", "-loop", "0", "out.gif"], ["apollo11-clip.mp4"], "out.gif", { durationTol: 0.2 }));
  it("GIF → MP4 (CRF, looped twice)", () =>
    compare(["-stream_loop", "1", "-i", "apollo11-clip.gif", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", "output.mp4"], ["apollo11-clip.gif"], "output.mp4", { durationTol: 0.25 }));
  it("one frame as PNG", async () => {
    const e = await engine();
    const input = await fixture("apollo11-clip.mp4");
    const { file } = await e.exec(["-ss", "1.5", "-i", input.name, "-frames:v", "1", "-an", "-f", "image2pipe", "-c:v", "png", "frames.png"], { inputs: [input] });
    const bytes = new Uint8Array(await file.arrayBuffer());
    expect([...bytes.subarray(1, 4)].map((c) => String.fromCharCode(c)).join("")).toBe("PNG");
    const bmp = await createImageBitmap(file);
    expect([bmp.width, bmp.height]).toEqual([320, 180]);
  });
  it("one frame every 2 s as a PNG stream", async () => {
    const e = await engine();
    const input = await fixture("apollo11-clip.mp4");
    const { file } = await e.exec(
      ["-i", input.name, "-vf", "select='isnan(prev_selected_t)+gte(t-prev_selected_t\\,2)'", "-fps_mode", "vfr", "-frames:v", "4", "-an", "-f", "image2pipe", "-c:v", "png", "frames.png"],
      { inputs: [input] }
    );
    const bytes = new Uint8Array(await file.arrayBuffer());
    let count = 0;
    for (let i = 0; i + 8 <= bytes.length; i++) if (bytes[i] === 0x89 && bytes[i + 1] === 0x50 && bytes[i + 2] === 0x4e && bytes[i + 3] === 0x47) count++;
    expect(count).toBe(4);
  });
});

describe("audio adjustments", () => {
  it("volume ×2 with limiter", () =>
    compare(["-i", "apollo11-clip.mp3", "-map", "0:a:0", "-vn", "-filter:a", "volume=2,alimiter=limit=0.89:level=false", "-c:a", "libmp3lame", "-id3v2_version", "3", "-b:a", "192k", "louder.mp3"], ["apollo11-clip.mp3"], "louder.mp3", { durationTol: 0.1 }));
  it("fade in / out with unknown length (areverse)", () =>
    compare(["-i", "apollo11-clip.mp3", "-map", "0:a:0", "-vn", "-filter:a", "afade=t=in:st=0:d=1,areverse,afade=t=in:st=0:d=2,areverse", "-c:a", "libmp3lame", "-id3v2_version", "3", "-b:a", "192k", "faded.mp3"], ["apollo11-clip.mp3"], "faded.mp3", { durationTol: 0.1 }));
  it("volume on a video, video copied", () =>
    compare(["-i", "apollo11-clip.mp4", "-map", "0:v:0", "-map", "0:a:0", "-c:v", "copy", "-filter:a", "volume=1.5", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "louder.mp4"], ["apollo11-clip.mp4"], "louder.mp4"));
  it("pitch −3 semitones (asetrate + atempo)", () =>
    compare(["-i", "apollo11-clip.mp3", "-map", "0:a:0", "-vn", "-filter:a", "aresample=44100,asetrate=37084,aresample=44100,atempo=1.1892", "-c:a", "libmp3lame", "-id3v2_version", "3", "-b:a", "192k", "pitch.mp3"], ["apollo11-clip.mp3"], "pitch.mp3", { durationTol: 0.15 }));
  it("extract audio to M4A", () =>
    compare(["-i", "apollo11-clip.mp4", "-vn", "-map_metadata", "0", "-c:a", "aac", "-b:a", "128k", "-f", "mp4", "-movflags", "+faststart", "audio.m4a"], ["apollo11-clip.mp4"], "audio.m4a"));
});

describe("merging (filter_complex)", () => {
  it("two audio files with a 1 s gap", () =>
    compare(
      ["-i", "apollo11-clip.mp3", "-i", "apollo11-clip.mp4", "-filter_complex",
        "[0:a:0]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[a0];aevalsrc=0:c=stereo:s=44100:d=1[g0];[1:a:0]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[a1];[a0][g0][a1]concat=n=3:v=0:a=1[out]",
        "-map", "[out]", "-c:a", "libmp3lame", "-id3v2_version", "3", "-b:a", "192k", "merged.mp3"],
      ["apollo11-clip.mp3", "apollo11-clip.mp4"], "merged.mp3", { durationTol: 0.15 }
    ));
  it("two videos of different sizes, one padded", () =>
    compare(
      ["-i", "apollo11-clip.mp4", "-i", "apollo11-clip-portrait.mp4", "-filter_complex",
        "[0:v:0]scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[v0];[0:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a0];[1:v:0]scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[v1];anullsrc=r=48000:cl=stereo,atrim=duration=4.000[a1];[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][a]",
        "-map", "[v]", "-map", "[a]", ...X264, "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "merged.mp4"],
      ["apollo11-clip.mp4", "apollo11-clip-portrait.mp4"], "merged.mp4", { durationTol: 0.2, packetsTol: 4 }
    ));
});

describe("picture + audio, tags", () => {
  // The host command-line program is not a stable reference here: its multithreaded -shortest overshoots
  // by a varying amount (40–66 frames for 8 s of audio). Check the intended result instead.
  it("still picture + audio → MP4 (-loop 1, -shortest)", async () => {
    const e = await engine();
    const inputs = await Promise.all(["cake-small.png", "apollo11-clip.mp3"].map(fixture));
    const { file } = await e.exec(
      ["-loop", "1", "-framerate", "5", "-i", "cake-small.png", "-i", "apollo11-clip.mp3", "-map", "0:v:0", "-map", "1:a:0", ...X264, "-tune", "stillimage", "-r", "5", "-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart", "video.mp4"],
      { inputs }
    );
    const info = await probeOnHost(new File([file], "video.mp4"));
    const [v] = streamsOf(info, "video");
    const [a] = streamsOf(info, "audio");
    expect([v.codec_name, v.width, v.height]).toEqual(["h264", 320, 318]);
    expect(a.codec_name).toBe("aac");
    expect(Math.abs(Number(v.duration) - Number(a.duration))).toBeLessThanOrEqual(0.3);
    expect(Number(info.format.duration)).toBeCloseTo(8, 0);
    await e.release(file);
  });
  it("MP3 tags + cover art (stream copy)", async () => {
    const { got } = await compare(
      ["-i", "apollo11-clip.mp3", "-i", "cake-small.png", "-map", "0", "-map", "-0:v?", "-map", "-0:d?", "-map", "1:0", "-c", "copy", "-disposition:v", "attached_pic", "-metadata", "title=Apollo 11", "-metadata", "artist=NASA", "-id3v2_version", "3", "tagged.mp3"],
      ["apollo11-clip.mp3", "cake-small.png"], "tagged.mp3", { durationTol: 0.1, checkPackets: false }
    );
    expect(got.format.tags.title).toBe("Apollo 11");
    expect(got.streams[1].disposition.attached_pic).toBe(1);
  });
});
