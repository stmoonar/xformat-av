// unit: Node, pure logic (argument translation).
// browser: the real engine in the system Google Chrome (Playwright's Chromium has no H.264 encoder).
// Results are checked with the host's ffprobe through a browser command, independent of the engine.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

function ffprobe(_ctx, base64, name = "out.bin") {
  const dir = mkdtempSync(join(tmpdir(), "xfav-"));
  const path = join(dir, name);
  try {
    writeFileSync(path, Buffer.from(base64, "base64"));
    const json = execFileSync("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-count_packets", "-of", "json", path], { encoding: "utf8" });
    return JSON.parse(json);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Reference result: the same arguments run by the host's ffmpeg command-line program on the same fixtures.
// Only a test oracle; the host ffmpeg is never shipped. libx264 / libopenh264 names are left as they are.
function ffmpegRef(_ctx, args, outName) {
  const dir = mkdtempSync(join(tmpdir(), "xfav-ref-"));
  const fixtures = join(process.cwd(), "tests/fixtures");
  try {
    const mapped = args.map((a, i) => (args[i - 1] === "-i" ? join(fixtures, a) : a === outName ? join(dir, outName) : a));
    execFileSync("ffmpeg", ["-v", "error", "-y", ...mapped], { encoding: "utf8" });
    const json = execFileSync("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-count_packets", "-of", "json", join(dir, outName)], { encoding: "utf8" });
    return JSON.parse(json);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
          browser: {
            enabled: true,
            headless: true,
            screenshotFailures: false,
            provider: playwright({ launchOptions: { channel: "chrome" } }),
            instances: [{ browser: "chromium" }],
            commands: { ffprobe, ffmpegRef },
          },
        },
      },
    ],
  },
});
