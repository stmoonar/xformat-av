// Input-format matrix: every container the engine reads × the codecs usually found in it, plus timestamp edge
// cases (B-frames in containers that keep only decode times, open GOP, start on a non-key frame, negative and
// wrapping timestamps, variable / odd frame rates, odd sample rates and channel counts).
// Fixtures are made by tests/fixtures/make-matrix.sh from apollo11-clip.mp4.
// Each file runs the commands xFormat.space really builds (FormatConverter / AudioExtractor) through this
// engine and through the host's ffmpeg, and the results must agree (compare() in helpers.js).
// Adding a fixture = one line in VIDEO or AUDIO.
import { describe, it } from "vitest";
import { compare } from "./helpers.js";

const X264 = ["-c:v", "h264", "-preset", "veryfast", "-pix_fmt", "yuv420p"];
const BT709 = ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709"];
const base = (f) => ["-i", f, "-map_metadata", "0", "-sn", "-dn"];

// [file, what it covers, { noAudio, ...compare options }]
const VIDEO = [
  ["apollo11-clip-hevc.avi", "AVI: HEVC with B-frames + MP3 (decode times only)"],
  ["mx-mpeg4-xvid-mp3.avi", "AVI: MPEG-4 Part 2 (XVID) with B-frames + MP3"],
  ["mx-msmpeg4v3-ac3.avi", "AVI: MS-MPEG4v3 (DIV3) + AC-3 48 kHz"],
  ["mx-mjpeg-pcm.avi", "AVI: MJPEG (full range) + PCM 8 kHz mono"],
  ["mx-h264-mp3.avi", "AVI: H.264 with B-frames + MP3"],
  ["mx-msmpeg4v2-adpcm.avi", "AVI: MS-MPEG4v2 + IMA ADPCM 11.025 kHz mono"],
  ["mx-msvideo1-u8.avi", "AVI: MS Video 1 + PCM u8 8 kHz mono"],
  ["mx-flv1-mp3.flv", "FLV: Sorenson H.263 (FLV1) + MP3"],
  ["mx-h264-aac.flv", "FLV: H.264 with B-frames + AAC 44.1 kHz"],
  ["mx-wmv2-wmav2.wmv", "ASF: WMV2 + WMA v2"],
  ["mx-wmv1-wmav1.asf", "ASF: WMV1 + WMA v1 11.025 kHz mono"],
  ["mx-h264-aac.ts", "MPEG-TS: H.264 with B-frames + AAC, starts at 1.4 s"],
  ["mx-hevc-ac3.ts", "MPEG-TS: HEVC (open GOP) + AC-3"],
  ["mx-mpeg2-mp2.ts", "MPEG-TS: MPEG-2 with B-frames (open GOP) + MP2"],
  ["mx-h264-aac-wrap.ts", "MPEG-TS: timestamps wrap around 2^33 in the middle"],
  ["mx-h264-midgop.ts", "MPEG-TS: stream copy cut starting on a non-key frame (no SPS/PPS until the next key frame)"],
  ["mx-mpeg1-mp2.mpg", "MPEG-PS: MPEG-1 with B-frames 25 fps + MP2"],
  ["mx-mpeg2-ac3.vob", "MPEG-PS (VOB): MPEG-2 with B-frames + AC-3"],
  ["mx-mpeg2.m2v", "raw MPEG-2 video: no container timestamps", { noAudio: true }],
  ["mx-mpeg4.m4v", "raw MPEG-4 Part 2 video with B-frames: no container timestamps", { noAudio: true }],
  ["mx-vp8-vorbis.webm", "WebM: VP8 + Vorbis"],
  ["mx-vp9-opus.webm", "WebM: VP9 + Opus"],
  ["mx-h264-flac-12fps.mkv", "MKV: H.264 with B-frames at 12 fps + FLAC mono"],
  ["mx-hevc-eac3.mkv", "MKV: HEVC + E-AC-3"],
  ["mx-h264-dts.mkv", "MKV: H.264 + DTS"],
  ["mx-h264-opus-delay.mkv", "MKV: audio starts 0.5 s after the video"],
  ["mx-h264-cut.mkv", "MKV: stream copy cut of a B-frame file (no DTS, mid-GOP start)"],
  ["mx-h264-aac51.mp4", "MP4: H.264 + AAC 5.1 48 kHz"],
  ["mx-h264-2997fps.mp4", "MP4: H.264 29.97 fps + AAC 11.025 kHz mono"],
  // The host writes the last frame of this VFR stream shorter (video stream ends at 2.73 s although the last frame
  // is shown at 2.8 s for 0.2 s); the engine ends it at 3.0 s. The file durations agree, so compare start times only.
  ["mx-h264-vfr.mp4", "MP4: variable frame rate (15 fps, then 5 fps)", { streamTimes: "start" }],
  ["mx-h264-editlist.mp4", "MP4: stream copy cut, edit list, negative decode times"],
  ["mx-prores-pcm.mov", "MOV: ProRes Proxy + PCM s16le 8 kHz mono"],
  ["mx-mjpeg-alac.mov", "MOV: MJPEG + ALAC mono"],
  ["mx-qtrle-s24.mov", "MOV: QuickTime RLE 5 fps + PCM s24be 8 kHz"],
  ["mx-svq1-ima.mov", "MOV: Sorenson Video 1 + IMA ADPCM (QuickTime)"],
  ["mx-cinepak-ulaw.mov", "MOV: Cinepak + µ-law 8 kHz"],
  ["mx-h263-aac.3gp", "3GP: H.263 QCIF + AAC 8 kHz mono, codec SAR 12:11 vs container 1:1"],
  // the host's encoder refuses odd sizes; the engine drops the last row / column itself, so the host is told to
  ["mx-h264-444-odd.mp4", "MP4: H.264 4:4:4 161×91", { evenCrop: true }],
  ["mx-h264-422-oddh.mp4", "MP4: H.264 4:2:2 160×91", { evenCrop: true, noAudio: true }],
  ["mx-hevc-hvc1.mp4", "MP4: HEVC tagged hvc1 + AAC"],
];

const AUDIO = [
  ["mx-s16-11k.wav", "WAV: PCM s16le 11.025 kHz mono"],
  ["mx-f32.wav", "WAV: PCM float 8 kHz mono"],
  ["mx-ulaw.wav", "WAV: µ-law 8 kHz mono"],
  ["mx-ima-adpcm.wav", "WAV: IMA ADPCM 22.05 kHz mono"],
  ["mx-ms-adpcm.wav", "WAV: MS ADPCM 22.05 kHz stereo"],
  ["mx-s24.w64", "W64: PCM s24le 8 kHz mono"],
  ["mx-s16be.aiff", "AIFF: PCM s16be 11.025 kHz mono"],
  ["mx-alac.caf", "CAF: ALAC 11.025 kHz mono"],
  ["mx-flac24.flac", "FLAC: 24-bit 11.025 kHz mono"],
  ["mx-vorbis.ogg", "Ogg: Vorbis"],
  ["mx-opus.opus", "Ogg: Opus"],
  ["mx-ac3-51.ac3", "raw AC-3 5.1"],
  ["mx-eac3.eac3", "raw E-AC-3"],
  ["mx-dts.dts", "raw DTS"],
  ["mx-aac-lc.aac", "ADTS: AAC-LC 22.05 kHz"],
  ["mx-he-aac.aac", "ADTS: HE-AAC (SBR) 22.05 kHz"],
  ["mx-he-aac-v2.m4a", "M4A: HE-AAC v2 (SBR + PS)"],
  ["mx-wmav2.wma", "ASF: WMA v2"],
  ["mx-alac.m4a", "M4A: ALAC 11.025 kHz mono"],
  ["mx-mp3-8k.mp3", "MP3: MPEG-2.5 8 kHz mono"],
  ["mx-mp2.mp2", "MP2 (MPEG audio layer II)"],
];

const EVEN_CROP = ["-vf", "crop=trunc(iw/2)*2:trunc(ih/2)*2"];

describe.each(VIDEO)("%s", (f, what, { noAudio, evenCrop, ...rest } = {}) => {
  const opts = { streamTimes: true, ...rest };
  it(`→ MP4, H.264 + AAC (${what})`, () => {
    const args = [...base(f), ...X264, ...BT709, "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "converted.mp4"];
    const refArgs = evenCrop ? [...args.slice(0, -1), ...EVEN_CROP, "converted.mp4"] : args;
    return compare(args, [f], "converted.mp4", { ...opts, refArgs });
  });
  // Stream copy into Matroska: a codec Matroska cannot hold must be refused by both. Copied audio keeps its
  // packet times, and the codec tags are chosen as the host chooses them.
  it("→ MKV, stream copy", () =>
    compare([...base(f), "-c", "copy", "converted.mkv"], [f], "converted.mkv", { ...opts, hostMayFail: true, audioPackets: noAudio ? 0 : 10, tags: true }));
  if (!noAudio) {
    it("→ MP3, extract audio", () =>
      compare(["-i", f, "-vn", "-map_metadata", "0", "-c:a", "libmp3lame", "-id3v2_version", "3", "-b:a", "192k", "audio.mp3"], [f], "audio.mp3", opts));
  }
});

describe.each(AUDIO)("%s", (f, what, rest = {}) => {
  const opts = { streamTimes: true, ...rest };
  it(`→ MP3 (${what})`, () =>
    compare([...base(f), "-vn", "-c:a", "libmp3lame", "-id3v2_version", "3", "-b:a", "192k", "converted.mp3"], [f], "converted.mp3", opts));
  it("→ M4A, AAC", () =>
    compare([...base(f), "-vn", "-c:a", "aac", "-b:a", "192k", "-f", "mp4", "-movflags", "+faststart", "converted.m4a"], [f], "converted.m4a", opts));
});

// MP4 ↔ MOV stream copy (FormatConverter tries it first): the input's codec tag stays where the output accepts it
describe("stream copy keeps codec tags", () => {
  it("HEVC hvc1 MP4 → MOV", () =>
    compare([...base("mx-hevc-hvc1.mp4"), "-c", "copy", "-movflags", "+faststart", "converted.mov"], ["mx-hevc-hvc1.mp4"], "converted.mov", { streamTimes: true, tags: true, audioPackets: 10 }));
  it("HEVC hvc1 MP4 → MP4", () =>
    compare([...base("mx-hevc-hvc1.mp4"), "-c", "copy", "-movflags", "+faststart", "converted.mp4"], ["mx-hevc-hvc1.mp4"], "converted.mp4", { streamTimes: true, tags: true, audioPackets: 10 }));
});
