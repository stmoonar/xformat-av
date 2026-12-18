import { commands } from "vitest/browser";
import { createEngine } from "../../dist/index.js";

let enginePromise = null;
export const engine = () => (enginePromise ||= createEngine());

export async function fixture(name) {
  const resp = await fetch(`/tests/fixtures/${name}`);
  if (!resp.ok) throw new Error(`fixture ${name}: HTTP ${resp.status}`);
  return new File([await resp.blob()], name);
}

export const toBase64 = async (blob) => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

/** ffprobe on the host: { format, streams } */
export async function probeOnHost(file) {
  return commands.ffprobe(await toBase64(file), file.name);
}

export const streamsOf = (info, type) => info.streams.filter((s) => s.codec_type === type);
