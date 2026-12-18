// Benchmark: a large real video through the engine in desktop Chrome, sampling the memory of every
// Chrome process (resident set size) every 0.5 s. Writes the results as JSON lines to stdout.
//   node bench/run.mjs <video> [case ...]     cases: remux-mkv remux-mp4 to-mp3 to-h264 old-remux-mkv
import { createServer } from "node:http";
import { createReadStream, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("..", import.meta.url));
const [video, ...wanted] = process.argv.slice(2);
if (!video || !existsSync(video)) throw new Error("usage: node bench/run.mjs <video> [case ...]");
const OLD_PKG = process.env.OLD_FFMPEG_PKG; // folder of @ffmpeg/ffmpeg 0.12 for the old-* cases

const CASES = {
  "remux-mkv": { engine: "new", args: (n) => ["-i", n, "-c", "copy", "out.mkv"] },
  "remux-mp4": { engine: "new", args: (n) => ["-i", n, "-c", "copy", "-movflags", "+faststart", "out.mp4"] },
  "to-mp3": { engine: "new", args: (n) => ["-i", n, "-vn", "-c:a", "libmp3lame", "-b:a", "192k", "out.mp3"] },
  "to-h264": { engine: "new", args: (n) => ["-i", n, "-c:v", "h264", "-b:v", "6M", "-c:a", "aac", "-b:a", "160k", "out.mp4"] },
  "old-remux-mkv": { engine: "old", args: (n) => ["-i", n, "-c", "copy", "out.mkv"] },
};
const MIME = { ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".html": "text/html" };

const server = createServer((req, res) => {
  let path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  let file = path.startsWith("/old/ffmpeg/") && OLD_PKG ? join(OLD_PKG, path.slice("/old/ffmpeg/".length)) : join(root, path);
  if (path === "/") file = join(root, "bench/page.html");
  if (!file.startsWith(root) && !(OLD_PKG && file.startsWith(resolve(OLD_PKG)))) return res.writeHead(403).end();
  if (!existsSync(file) || statSync(file).isDirectory()) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": MIME[extname(file)] || "application/octet-stream" });
  createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;

// all processes under the browser's main process
const tree = (rootPid) => {
  const rows = execFileSync("ps", ["-ax", "-o", "pid=,ppid=,rss=,command="], { encoding: "utf8" }).trim().split("\n");
  const procs = rows.map((l) => {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    return { pid: +m[1], ppid: +m[2], rss: +m[3] * 1024, cmd: m[4] };
  });
  const keep = new Set([rootPid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of procs) if (!keep.has(p.pid) && keep.has(p.ppid)) keep.add(p.pid), (grew = true);
  }
  return procs.filter((p) => keep.has(p.pid));
};
const kind = (cmd) => (/--type=renderer/.test(cmd) ? "renderer" : /--type=gpu/.test(cmd) ? "gpu" : /--type=utility/.test(cmd) ? "utility" : /--type=/.test(cmd) ? "other" : "browser");

for (const name of wanted.length ? wanted : ["remux-mkv", "remux-mp4", "to-mp3", "to-h264"]) {
  const c = CASES[name];
  const profile = mkdtempSync(join(tmpdir(), "xfav-bench-"));
  const context = await chromium.launchPersistentContext(profile, { channel: "chrome", headless: true });
  const page = context.pages()[0] || (await context.newPage());
  await page.goto(origin);
  await page.waitForFunction(() => window.ready);
  await page.locator("#file").setInputFiles(video);
  const browserPid = +execFileSync("pgrep", ["-f", `user-data-dir=${profile}`], { encoding: "utf8" }).trim().split("\n")[0];
  const idle = tree(browserPid).reduce((n, p) => n + p.rss, 0);
  const peak = { total: 0, renderer: 0, browser: 0, gpu: 0 };
  let crashed = false;
  page.on("crash", () => (crashed = true));
  // the old engine's worker can die without rejecting its promise: give up after 60 s of a quiet, small tab
  let quietSince = Date.now(), ticks = 0, gaveUp;
  const stalled = new Promise((resolve) => (gaveUp = resolve));
  const timer = setInterval(() => {
    try {
      const ps = tree(browserPid);
      const total = ps.reduce((n, p) => n + p.rss, 0);
      peak.total = Math.max(peak.total, total);
      if (++ticks % 10 === 0) console.error(`[${name}] ${Math.round((Date.now() - t0) / 1000)} s: total ${Math.round(total / 1e6)} MB, peak ${Math.round(peak.total / 1e6)} MB`);
      if (total > idle + 150e6) quietSince = Date.now();
      else if (Date.now() - quietSince > 60e3) gaveUp("stopped: the tab went back to idle memory without finishing (worker crashed?)");
      for (const p of ps) {
        const k = kind(p.cmd);
        if (k in peak) peak[k] = Math.max(peak[k], p.rss);
      }
      if (total > 9e9) {
        console.error(`[${name}] over 9 GB, stopping to protect the machine`);
        execFileSync("kill", ["-9", String(browserPid)]);
      }
    } catch {}
  }, 500);
  const t0 = Date.now();
  let result, error;
  try {
    result = await Promise.race([
      page.evaluate(([fn, src]) => window[fn](new Function(`return ${src}`)()), [c.engine === "old" ? "runOld" : "runNew", c.args.toString()]),
      stalled.then((msg) => Promise.reject(new Error(msg))),
    ]);
  } catch (e) {
    error = crashed ? "tab crashed" : String(e.message || e).split("\n")[0];
  }
  clearInterval(timer);
  const mb = (n) => Math.round(n / 1e6);
  console.log(JSON.stringify({
    case: name, input: statSync(video).size, wallSeconds: (Date.now() - t0) / 1000, ...(result || {}), error,
    idleMB: mb(idle), peakTotalMB: mb(peak.total), peakRendererMB: mb(peak.renderer), peakBrowserMB: mb(peak.browser), peakGpuMB: mb(peak.gpu),
  }));
  await context.close().catch(() => {});
  rmSync(profile, { recursive: true, force: true });
}
server.close();
