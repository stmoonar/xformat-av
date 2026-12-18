// Copy the JavaScript sources next to core.js / core.wasm in dist/.
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("..", import.meta.url));
mkdirSync(`${root}dist`, { recursive: true });
for (const f of readdirSync(`${root}src/js`)) if (f.endsWith(".js")) copyFileSync(`${root}src/js/${f}`, `${root}dist/${f}`);
console.log("js ok");
