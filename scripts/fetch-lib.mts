// Downloads one Geofabrik extract and its boundary polygon. Shared by
// fetch-extracts.mts (a CLI, the whole list first) and build.mts (`--fetch`,
// one region at a time, so the work dir never holds more than one extract).

import { createWriteStream, mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** Geofabrik's download host (https://download.geofabrik.de/, the source the
 *  index is built from). */
const GEOFABRIK = "https://download.geofabrik.de/";

async function downloadOnce(url: string, to: string): Promise<{ lastModified: string | null; bytes: number }> {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`${url}: HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), createWriteStream(to));
  return { lastModified: res.headers.get("last-modified"), bytes: statSync(to).size };
}

/** Tries per file: a continental build downloads about 19 GB and one dropped
 *  connection should not end it (judgement). */
const ATTEMPTS = 3;

async function download(url: string, to: string): Promise<{ lastModified: string | null; bytes: number }> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await downloadOnce(url, to);
    } catch (err) {
      if (attempt >= ATTEMPTS) throw err;
      console.log(`${url}: attempt ${attempt} failed (${err instanceof Error ? err.message : String(err)}), trying again`);
    }
  }
}

/** Fetches `path` (e.g. europe/switzerland) into <workDir>/extracts as
 *  <name>.osm.pbf, <name>.poly and <name>.json (source URL, Last-Modified,
 *  bytes). */
export async function fetchExtract(workDir: string, path: string): Promise<string> {
  const dir = join(workDir, "extracts");
  mkdirSync(dir, { recursive: true });
  const name = basename(path);
  const pbfUrl = `${GEOFABRIK}${path}-latest.osm.pbf`;
  const started = Date.now();
  const pbf = await download(pbfUrl, join(dir, `${name}.osm.pbf`));
  await download(`${GEOFABRIK}${path}.poly`, join(dir, `${name}.poly`));
  writeFileSync(join(dir, `${name}.json`), JSON.stringify({ name, url: pbfUrl, ...pbf }, null, 1));
  const s = (Date.now() - started) / 1000;
  console.log(`${name}: ${pbf.bytes} bytes, Last-Modified ${pbf.lastModified}, ${s.toFixed(0)} s (${(pbf.bytes / 1e6 / s).toFixed(2)} MB/s)`);
  return name;
}
