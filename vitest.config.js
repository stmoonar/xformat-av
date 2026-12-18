// unit: Node, pure logic (argument translation).
// browser: the real engine in the system Google Chrome (Playwright's Chromium has no H.264 encoder).
// Results are checked with the host's ffprobe through a browser command, independent of the engine.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

// extra: more ffprobe options, e.g. ["-show_packets"]
function ffprobe(_ctx, base64, name = "out.bin", extra = []) {
  const dir = mkdtempSync(join(tmpdir(), "xfav-"));
  const path = join(dir, name);
  try {
    writeFileSync(path, Buffer.from(base64, "base64"));
    const json = execFileSync("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-count_packets", ...extra, "-of", "json", path], { encoding: "utf8", maxBuffer: 64 << 20 });
    return JSON.parse(json);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Reference result: the same arguments run by the host's ffmpeg command-line program on the same fixtures.
// Only a test oracle; the host ffmpeg is never shipped. libx264 / libopenh264 names are left as they are.
function ffmpegRef(_ctx, args, outName, extra = []) {
  const dir = mkdtempSync(join(tmpdir(), "xfav-ref-"));
  const fixtures = join(process.cwd(), "tests/fixtures");
  try {
    // Homebrew's ffmpeg has no libvorbis: use its built-in Vorbis encoder for the reference
    let mapped = args.map((a, i) => (args[i - 1] === "-i" ? join(fixtures, a) : a === outName ? join(dir, outName) : a === "libvorbis" ? "vorbis" : a));
    if (mapped.includes("vorbis")) mapped.splice(mapped.length - 1, 0, "-strict", "-2");
    execFileSync("ffmpeg", ["-v", "error", "-y", ...mapped], { encoding: "utf8" });
    const json = execFileSync("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-count_packets", ...extra, "-of", "json", join(dir, outName)], { encoding: "utf8", maxBuffer: 64 << 20 });
    return JSON.parse(json);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Debug helper: keep an engine output for inspection (XFAV_DEBUG_DIR must be set)
function saveOutput(_ctx, base64, name) {
  const dir = process.env.XFAV_DEBUG_DIR;
  if (!dir) return null;
  writeFileSync(join(dir, name), Buffer.from(base64, "base64"));
  return join(dir, name);
}

export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: ["tests/unit/**/*.test.js"], environment: "node" } },
      {
        worker: { format: "es" },
        optimizeDeps: { exclude: ["xformat-av"] },
        test: {
          name: "browser",
          include: ["tests/browser/**/*.test.js"],
          testTimeout: 120_000,
          // one browser profile on disk: OPFS in a throwaway (incognito-like) context has a tiny quota
          fileParallelism: false,
          browser: {
            enabled: true,
            headless: true,
            screenshotFailures: false,
            provider: playwright({ launchOptions: { channel: "chrome" }, persistentContext: "./node_modules/.cache/xfav-chrome-profile" }),
            instances: [{ browser: "chromium" }],
            commands: { ffprobe, ffmpegRef, saveOutput },
          },
        },
      },
    ],
  },
});
