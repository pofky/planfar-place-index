// Builds the road-time index (road-codec.ts): for each area of roads.json,
// cut the major roads out of its Geofabrik extracts, merge them, build an OSRM
// router, ask it the drive between every pair of towns up to PAIR_KM apart, and
// drop the router. Then `pack` writes all areas' answers as the shards the
// Worker reads. OpenStreetMap is ODbL 1.0.
//
// Memory is the limit: see roads.json. An area whose roads are too big for
// ROAD_MEMORY (default 8 GB) is refused before the router reads them.
//
// Runs on a Linux host with Docker, nothing installed on it but two images. One
// area at a time; a finished area is skipped, so a stopped
// build is run again with the same command.
//
//   npx tsx road/build.mts areas <work dir> [--only a,b] [--samples]
//   npx tsx road/build.mts pack  <work dir>
//   ... areas <work dir> --area <name>=<geofabrik path>,<path>   one area not in roads.json
//
// Left out on purpose: ferries and car-carrying trains (`route=ferry`,
// `route=shuttle_train`), so every answer is a drive, and a pair only a boat
// joins has none. Kept: motorway to tertiary and their link roads, which is
// what a drive between two towns runs on and what lets a continent fit in
// memory.

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInterface } from "node:readline";
import { inPoly, parsePoly, type Ring } from "../scripts/poly.mts";
import { decodeTown, encodeTown, roadShardKey, townKey, ROAD_SHARD_PRECISION, ROAD_TOWN_KM, type RoadTo } from "./road-codec.ts";
import { packShard } from "../src/tile-codec.ts";
import { encodeGeohash, haversineKm, type GeoPoint as Town } from "../src/geohash.ts";

/** The gazetteer score a town needed to be in towns.json, kept in the manifest. */
const TOWN_IMPORTANCE = 0.3;

/** Pairs this far apart in a straight line or less are asked: the longest hop
 *  drawn overland whatever she asked. */
const PAIR_KM = 400;
/** How far a town may lie from the nearest road kept before it is said to have
 *  none. The router's own limit for a route (road-time.ts) is 10 km; here the
 *  minor roads are cut away, and a village with no major road within 3 km is
 *  not given the drive of a road it is not on (Zermatt, Aguas Calientes). */
const SNAP_MAX_KM = ROAD_TOWN_KM;
const ROADS = ["motorway", "trunk", "primary", "secondary", "tertiary"].flatMap((r) => [r, `${r}_link`]);
const GEOFABRIK = "https://download.geofabrik.de/";
const USER_AGENT = "generic-check/1.0";
const OSRM_IMAGE = "ghcr.io/project-osrm/osrm-backend:v5.27.1";
const OSMIUM_IMAGE = "road-index-osmium";
/** Memory and cores a container may take on a shared 15 GB, 8 core host. */
const MEMORY_GB = Number(process.env.ROAD_MEMORY_GB ?? 8);
const MEMORY = `${MEMORY_GB}g`;
/** The router's peak memory per byte of major roads, and its floor, measured
 *  2026-12-26 (Morocco 18 MB: 1.1 GB; South Korea 31 MB: 1.2 GB; France
 *  215 MB: 5.7 GB). */
const BYTES_PER_ROAD_BYTE = 27;
const BASE_BYTES = 5e8;
/** ROAD_CPUS: cores a container may take, fewer when the build runs beside other
 *  work. */
const FULL_CPUS = 6;
const THREADS = Number(process.env.ROAD_CPUS ?? FULL_CPUS);
/** ROAD_LIGHT_MEMORY_GB: the limit of every step but the extract, which has
 *  MEMORY and every core: it holds the slot, so it should be quick. */
const LIGHT_MEMORY = `${Number(process.env.ROAD_LIGHT_MEMORY_GB ?? MEMORY_GB)}g`;
/** ROAD_SLOT: the command that waits for the host's one heavy slot and runs what
 *  follows it. Only the extract needs it: 8.6 GB for South America, where every
 *  other step stayed at 2.2 GB or under (spool/*.json, 2026-12-27). */
const SLOT = process.env.ROAD_SLOT?.split(" ").filter(Boolean) ?? [];
/** Disk left free for the host's other work before a download. The download
 *  is deleted once its roads are cut out, which are under a tenth of it. */
const KEEP_FREE_BYTES = 20e9;
/** Table size of one request: sources times destinations (judgement: a few
 *  seconds and a JSON answer of a few MB from a CH router). */
const SOURCES_PER_TABLE = 50;
const DESTINATIONS_PER_TABLE = 2000;

const [mode, workDir] = process.argv.slice(2);
if (!workDir || (mode !== "areas" && mode !== "pack")) throw new Error("usage: build.mts areas|pack <work dir> [--only a,b] [--samples]");
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1].split(",") : undefined;
const samples = process.argv.includes("--samples");
const adHoc = process.argv.includes("--area") ? process.argv[process.argv.indexOf("--area") + 1].split("=") : undefined;
const spool = join(workDir, "spool");
mkdirSync(spool, { recursive: true });

const bytesOf = (file: string) => statSync(file).size;
const freeBytes = () => { const s = statfsSync(workDir); return s.bavail * s.bsize; };

async function download(url: string, to: string): Promise<string | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { "user-agent": USER_AGENT } });
      if (!res.ok || !res.body) throw new Error(`${url}: HTTP ${res.status}`);
      const size = Number(res.headers.get("content-length"));
      if (freeBytes() - size * 1.2 < KEEP_FREE_BYTES) throw new Error(`${url}: ${size} bytes would leave under ${KEEP_FREE_BYTES} free`);
      await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), createWriteStream(to));
      return res.headers.get("last-modified");
    } catch (err) {
      if (attempt >= 3) throw err;
      console.log(`attempt ${attempt} failed: ${err instanceof Error ? err.message : err}`);
    }
  }
}

const user = `${process.getuid!()}:${process.getgid!()}`;
const docker = (args: string[], before: string[] = []) => execFileSync([...before, "docker"][0], [...before, "docker", ...args].slice(1), { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", maxBuffer: 64e6 });
/** A tool in its container, offline, over `dir` as /data; the container's peak
 *  memory in bytes. */
function tool(image: string, dir: string, script: string, before: string[] = []): number {
  const inSlot = before.length > 0;
  const out = docker(["run", "--rm", "--network", "none", "--user", user, "--memory", inSlot ? MEMORY : LIGHT_MEMORY, "--cpus", String(inSlot ? FULL_CPUS : THREADS), "-v", `${dir}:/data`, "-w", "/data", "--entrypoint", "sh", image,
    "-c", `set -e; { ${script}; } 1>&2; cat /sys/fs/cgroup/memory.peak`], before);
  // The slot's own words may stand around the figure.
  return Number(out.split("\n").filter((l) => /^\d+$/.test(l.trim())).pop());
}

function buildImages(): void {
  execFileSync("docker", ["build", "-q", "-t", OSMIUM_IMAGE, "-"], {
    input: "FROM debian:bookworm-slim\nRUN apt-get update && apt-get install -y --no-install-recommends osmium-tool && rm -rf /var/lib/apt/lists/*\n",
    stdio: ["pipe", "inherit", "inherit"],
  });
}

interface Extract { path: string; url: string; lastModified: string | null; bytes: number; roadsBytes: number; poly: string }

/** The extract's major roads and turn restrictions; the download is deleted. */
async function roadsOf(path: string, dir: string): Promise<Extract> {
  const name = path.replaceAll("/", "_");
  const meta = join(dir, `${name}.json`);
  if (existsSync(meta)) return JSON.parse(readFileSync(meta, "utf8")) as Extract;
  const raw = `${name}.raw.osm.pbf`;
  const url = `${GEOFABRIK}${path}-latest.osm.pbf`;
  await download(`${GEOFABRIK}${path}.poly`, join(dir, `${name}.poly`));
  const lastModified = await download(url, join(dir, raw));
  const bytes = bytesOf(join(dir, raw));
  tool(OSMIUM_IMAGE, dir, `osmium tags-filter --overwrite -o ${name}.roads.osm.pbf ${raw} w/highway=${ROADS.join(",")} r/type=restriction`);
  rmSync(join(dir, raw));
  const out: Extract = { path, url, lastModified, bytes, roadsBytes: bytesOf(join(dir, `${name}.roads.osm.pbf`)), poly: `${name}.poly` };
  writeFileSync(meta, JSON.stringify(out));
  return out;
}

/** How often one question is asked of a router that drops the connection. */
const ROUTER_TRIES = 6;

async function osrm(url: string): Promise<any> { // eslint-disable-line @typescript-eslint/no-explicit-any
  let body: { code?: string; message?: string } = {};
  let status = 0;
  // The router closes a kept connection now and then, once in the middle of an
  // answer: the British Isles stopped so twice on 2026-12-26 with all their
  // routing done. The question is asked again; its own refusals are not.
  for (let tries = 1; ; tries++) {
    try {
      const res = await fetch(url);
      status = res.status;
      body = await res.json() as typeof body;
      break;
    } catch (err) {
      if (tries === ROUTER_TRIES) throw err;
      await new Promise((r) => setTimeout(r, tries * 1000));
    }
  }
  if (body.code !== "Ok") throw new Error(`OSRM ${status} ${body.code} ${body.message ?? ""}`);
  return body;
}

const at = (t: Town) => `${t.lng},${t.lat}`;

/** Sources in turn by 1 degree cell, so one table's destinations mostly
 *  overlap; each with the towns it is stored with (a key sorting after its
 *  own) within PAIR_KM. */
function* batches(towns: Town[]): Generator<{ sources: Town[]; destinations: Town[] }> {
  const grid = new Map<string, Town[]>();
  for (const t of towns) {
    const key = `${Math.floor(t.lat)},${Math.floor(t.lng)}`;
    const cell = grid.get(key) ?? [];
    cell.push(t);
    grid.set(key, cell);
  }
  const latSpan = Math.ceil(PAIR_KM / 111.2);
  for (const [key, cell] of grid) {
    const [y, x] = key.split(",").map(Number);
    const widest = Math.min(Math.abs(y), Math.abs(y + 1)) + latSpan;
    const lngSpan = Math.ceil(PAIR_KM / (111.2 * Math.max(0.05, Math.cos((Math.min(89, widest) * Math.PI) / 180))));
    const near: Town[] = [];
    for (let dy = -latSpan; dy <= latSpan; dy++) for (let dx = -lngSpan; dx <= lngSpan; dx++) near.push(...(grid.get(`${y + dy},${x + dx}`) ?? []));
    for (let i = 0; i < cell.length; i += SOURCES_PER_TABLE) {
      const sources = cell.slice(i, i + SOURCES_PER_TABLE);
      yield { sources, destinations: near.filter((d) => sources.some((s) => townKey(s) < townKey(d) && haversineKm(s, d) <= PAIR_KM)) };
    }
  }
}

/** Asks the running router for the area's pairs and spools each town's entry. */
async function pairs(port: number, towns: Town[], out: string) {
  const base = `http://127.0.0.1:${port}`;
  const onRoad: Town[] = [];
  const offRoad: Town[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: THREADS }, async () => {
    for (let i = next++; i < towns.length; i = next++) {
      const t = towns[i];
      const body = await osrm(`${base}/nearest/v1/driving/${at(t)}`);
      (body.waypoints[0].distance <= SNAP_MAX_KM * 1000 ? onRoad : offRoad).push(t);
    }
  }));
  let count = 0, asked = 0;
  const line = (t: Town, blob: Uint8Array) => appendFileSync(out, JSON.stringify({ t: townKey(t), b: Buffer.from(blob).toString("base64") }) + "\n");
  for (const t of offRoad) line(t, await encodeTown([]));
  const todo = batches(onRoad);
  await Promise.all(Array.from({ length: 2 }, async () => {
    for (let step = todo.next(); !step.done; step = todo.next()) {
      const { sources, destinations } = step.value;
      const found: RoadTo[][] = sources.map(() => []);
      for (let from = 0; from < destinations.length; from += DESTINATIONS_PER_TABLE) {
        const slice = destinations.slice(from, from + DESTINATIONS_PER_TABLE);
        const coords = [...sources, ...slice].map(at).join(";");
        const index = (n: number, first: number) => Array.from({ length: n }, (_, i) => first + i).join(";");
        const body = await osrm(`${base}/table/v1/driving/${coords}?sources=${index(sources.length, 0)}&destinations=${index(slice.length, sources.length)}&annotations=duration,distance`);
        sources.forEach((s, i) => slice.forEach((d, j) => {
          const seconds = body.durations[i][j], metres = body.distances[i][j];
          asked++;
          if (seconds === null || metres === null || seconds <= 0 || townKey(s) >= townKey(d) || haversineKm(s, d) > PAIR_KM) return;
          found[i].push({ lat: d.lat, lng: d.lng, minutes: seconds / 60, km: metres / 1000 });
        }));
      }
      for (const [i, s] of sources.entries()) { line(s, await encodeTown(found[i])); count += found[i].length; }
    }
  }));
  return { towns: towns.length, onRoad: onRoad.length, pairs: count, asked };
}

/** `around`: the neighbours whose roads are routed too and whose towns are not
 *  asked (roads.json). */
async function buildArea(name: string, extracts: string[], around: string[], allTowns: Town[]): Promise<void> {
  const done = join(spool, `${name}.json`);
  if (existsSync(done)) return void console.log(`${name}: built already`);
  const dir = join(workDir, "area", name);
  mkdirSync(dir, { recursive: true });
  const seconds: Record<string, number> = {};
  const peak: Record<string, number> = {};
  let started = Date.now();
  const lap = (step: string) => { seconds[step] = Math.round((Date.now() - started) / 100) / 10; started = Date.now(); console.log(`${name}: ${step} ${seconds[step]} s`); };
  const read: Extract[] = [];
  for (const path of [...extracts, ...around]) read.push(await roadsOf(path, dir));
  lap("download-and-filter");
  peak.merge = tool(OSMIUM_IMAGE, dir, `osmium merge --overwrite -o area.osm.pbf ${read.map((e) => e.path.replaceAll("/", "_") + ".roads.osm.pbf").join(" ")}`);
  const mergedBytes = bytesOf(join(dir, "area.osm.pbf"));
  lap("merge");
  if (mergedBytes * BYTES_PER_ROAD_BYTE + BASE_BYTES > MEMORY_GB * 2 ** 30) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`${name}: ${mergedBytes} bytes of roads need more than ${MEMORY} to route; split the area in roads.json`);
  }
  peak.extract = tool(OSRM_IMAGE, dir, `osrm-extract -t ${SLOT.length ? FULL_CPUS : THREADS} -p /opt/car.lua area.osm.pbf`, SLOT);
  lap("extract");
  peak.contract = tool(OSRM_IMAGE, dir, `osrm-contract -t ${THREADS} area.osrm`);
  lap("contract");
  const routerBytes = readdirSync(dir).filter((f) => f.startsWith("area.osrm")).reduce((a, f) => a + bytesOf(join(dir, f)), 0);

  const rings: Ring[][] = read.filter((e) => extracts.includes(e.path)).map((e) => parsePoly(readFileSync(join(dir, e.poly), "utf8")));
  const towns = allTowns.filter((t) => rings.some((r) => inPoly(t.lng, t.lat, r)));
  const container = `road-index-${name}`;
  const server = spawn("docker", ["run", "--rm", "--name", container, "--user", user, "--memory", LIGHT_MEMORY, "--cpus", String(THREADS), "-p", "127.0.0.1::5000", "-v", `${dir}:/data`,
    OSRM_IMAGE, "osrm-routed", "--algorithm", "ch", "-t", String(THREADS), "--max-table-size", String(SOURCES_PER_TABLE + DESTINATIONS_PER_TABLE), "--max-nearest-size", "1", "-l", "WARNING", "/data/area.osrm"],
    { stdio: ["ignore", "inherit", "inherit"] });
  const part = join(spool, `${name}.part`);
  rmSync(part, { force: true });
  let stats: Awaited<ReturnType<typeof pairs>>;
  try {
    let port = 0;
    for (let i = 0; !port; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      try {
        const p = Number(docker(["port", container, "5000/tcp"]).trim().split(":").pop());
        await fetch(`http://127.0.0.1:${p}/nearest/v1/driving/0,0`);
        port = p;
      } catch (err) { if (i > 600 || server.exitCode !== null) throw new Error(`the router did not start: ${err}`); }
    }
    stats = await pairs(port, towns, part);
    peak.route = Number(docker(["exec", container, "cat", "/sys/fs/cgroup/memory.peak"]).trim());
  } finally {
    try { docker(["stop", container]); } catch { /* already gone */ }
    server.kill();
  }
  lap("pairs");
  renameSync(part, join(spool, `${name}.jsonl`));
  writeFileSync(done, JSON.stringify({ name, around, extracts: read, mergedBytes, routerBytes, seconds, peakBytes: peak, ...stats, spoolBytes: bytesOf(join(spool, `${name}.jsonl`)) }, null, 1));
  console.log(readFileSync(done, "utf8"));
  rmSync(dir, { recursive: true, force: true });
}

/** Every built area's entries as shards under <work>/out/<build>, the layout
 *  place-index/upload.mts uploads. A town two areas hold keeps both answers,
 *  the earlier area's first. */
async function pack(): Promise<void> {
  const areas = readdirSync(spool).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(spool, f), "utf8")) as { name: string; extracts: Extract[] }).sort((a, b) => a.name.localeCompare(b.name));
  if (!areas.length) throw new Error("no area built");
  // Split into one file a shard first, so memory holds one shard at a time.
  const parts = join(workDir, "parts");
  rmSync(parts, { recursive: true, force: true });
  mkdirSync(parts, { recursive: true });
  const content = createHash("sha256");
  for (const a of areas) {
    for await (const raw of createInterface({ input: createReadStream(join(spool, `${a.name}.jsonl`)) })) {
      content.update(raw);
      const { t } = JSON.parse(raw) as { t: string };
      const [lat, lng] = t.split(",").map(Number);
      const cell = encodeGeohash({ lat, lng }, ROAD_SHARD_PRECISION);
      appendFileSync(join(parts, cell), raw + "\n");
    }
  }
  const stamps = areas.flatMap((a) => a.extracts.map((e) => Date.parse(e.lastModified!)));
  // The date is the oldest extract's, so staleness (read-guard.ts) counts from the data.
  const build = `${new Date(Math.min(...stamps)).toISOString().slice(0, 10).replaceAll("-", "")}-${content.digest("hex").slice(0, 8)}`;
  const outDir = join(workDir, "out", build);
  rmSync(outDir, { recursive: true, force: true });
  const shards: Record<string, { bytes: number; sha256: string; towns: number }> = {};
  for (const cell of readdirSync(parts).sort()) {
    const towns = new Map<string, Uint8Array>();
    for (const raw of readFileSync(join(parts, cell), "utf8").split("\n")) {
      if (!raw) continue;
      const { t, b } = JSON.parse(raw) as { t: string; b: string };
      const blob = new Uint8Array(Buffer.from(b, "base64"));
      const had = towns.get(t);
      if (!had) { towns.set(t, blob); continue; }
      const merged = new Map((await decodeTown(blob)).map((r) => [townKey(r), r]));
      for (const r of await decodeTown(had)) merged.set(townKey(r), r);
      towns.set(t, await encodeTown([...merged.values()]));
    }
    const shard = await packShard(build, towns, []);
    const key = roadShardKey(build, cell);
    mkdirSync(dirname(join(outDir, key)), { recursive: true });
    writeFileSync(join(outDir, key), shard);
    shards[key] = { bytes: shard.byteLength, sha256: createHash("sha256").update(shard).digest("hex"), towns: towns.size };
  }
  rmSync(parts, { recursive: true, force: true });
  const bytes = Object.values(shards).reduce((a, s) => a + s.bytes, 0);
  const manifest = { build, builtAt: new Date().toISOString(), source: "OpenStreetMap contributors (ODbL 1.0), extracts by Geofabrik", router: OSRM_IMAGE,
    rules: { roads: ROADS, ferries: false, pairKm: PAIR_KM, townImportance: TOWN_IMPORTANCE, townSpacingKm: ROAD_TOWN_KM, snapMaxKm: SNAP_MAX_KM },
    stats: { bytes, shards: Object.keys(shards).length }, areas, shards };
  writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 1));
  console.log(`build ${build}: ${Object.keys(shards).length} shards, ${bytes} bytes, ${outDir}`);
}

if (mode === "pack") {
  await pack();
} else {
  const { areas } = JSON.parse(readFileSync(new URL("./roads.json", import.meta.url), "utf8")) as { areas: { name: string; extracts: string[]; around?: string[]; clipped?: boolean; sample?: boolean }[] };
  buildImages();
  const towns = (JSON.parse(readFileSync(new URL("./towns.json", import.meta.url), "utf8")) as [number, number][]).map(([lat, lng]) => ({ lat, lng }));
  console.log(`${towns.length} towns in the table`);
  const chosen: typeof areas = adHoc ? [{ name: adHoc[0], extracts: adHoc[1].split(",") }]
    : areas.filter((a) => (only ? only.includes(a.name) : !a.clipped && (!samples || a.sample)));
  const failed: string[] = [];
  for (const area of chosen) {
    try {
      await buildArea(area.name, area.extracts, area.around ?? [], towns);
    } catch (err) {
      console.error(`${area.name}: not built: ${err instanceof Error ? err.message : err}`);
      failed.push(area.name);
    }
  }
  if (failed.length) { console.error(`not built: ${failed.join(", ")}`); process.exitCode = 1; }
}
