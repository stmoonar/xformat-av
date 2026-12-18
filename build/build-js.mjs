// Copy the JavaScript sources next to core.js / core.wasm in dist/.
// worker.js gets the size of the built core.wasm, for download progress when the server compresses it
// (Content-Length is then the compressed size).
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("..", import.meta.url));
mkdirSync(`${root}dist`, { recursive: true });
for (const f of readdirSync(`${root}src/js`)) if (f.endsWith(".js")) copyFileSync(`${root}src/js/${f}`, `${root}dist/${f}`);
const size = statSync(`${root}dist/core.wasm`).size;
const worker = readFileSync(`${root}dist/worker.js`, "utf8");
const marker = "const CORE_WASM_BYTES = 0;";
if (!worker.includes(marker)) throw new Error("worker.js: CORE_WASM_BYTES marker missing");
writeFileSync(`${root}dist/worker.js`, worker.replace(marker, `const CORE_WASM_BYTES = ${size};`));
console.log("js ok");
