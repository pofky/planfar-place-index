// Builds the place index's layers (food, attraction, landmark) from Geofabrik
// extracts: filter with osmium, tile, pack shards, write a manifest, then
// delete the extracts. One build holds every layer, because one build id names
// all of a build's shards. Needs the `osmium` command line tool (osmium-tool).
//
//   npx tsx scripts/build.mts <work dir> [--keep-extracts] [--keep-spool] [--fetch regions.json]
//   npx tsx scripts/build.mts <work dir> --from-spool
//   npx tsx scripts/build.mts <work dir> --add --fetch regions.json
//
// Regions: the extracts already in <work dir>/extracts (with their .poly and
// .json, fetch-extracts.mts), or `--fetch <region file>` (regions.json), which
// downloads each one just before it is read and deletes it after, so the work
// dir holds one extract at a time. Writes <work dir>/out/<build>/<object key>
// for every shard (the key is the object key, layers.ts shardKey) and
// <work dir>/out/<build>/manifest.json.
//
// What is kept is what the planner asks Overpass for today, from the same
// lists, named (name, name:en or int_name: an element with none of them is dropped):
//  - food: NODE_TAGS.restaurant (filters.ts), nodes only, exact values.
//  - attraction, landmark: the clauses of CATEGORY_QUERY.attraction and
//    .landmark (filters.ts), read by clauses.ts: nodes, ways and relations,
//    the same tag tests (unanchored `~` as Overpass has it), the same wiki
//    requirements. A way or a relation sits at the centre of its bounding
//    box, which is what Overpass's `out center` gives.
// Not carried: a relation that is not a multipolygon or boundary (osmium
// builds no geometry for a route or a site relation).
//
// The reach of a big element (extent.ts). Overpass's `around` matches a way or
// relation anywhere in the circle, so a lake or a salt flat whose edge is in
// the circle is found although its centre is not. A way or relation wider than
// BIG_EXTENT_KM keeps its bounding box in its record (tile-codec.ts format 2)
// and is registered in every tile the box touches; the reader measures to the
// nearest point of the box and de-duplicates.
//
// Coverage. A tile is covered when the LAND part of the cell lies inside the
// union of all the regions' polygons (poly.mts cellsInsideUnion with the land
// polygons of land.mts, Natural Earth, public domain): sea needs no extract, so
// a coastal cell counts when its land does, and a cell on the seam of two
// neighbouring extracts counts. A cell with land beside an unread country does
// not, and the reader asks Overpass there. The land file is a build input,
// <work dir>/ref/ne_10m_land.geojson.
//
// `--add` keeps the spool and its meta from an earlier `--keep-spool` run and
// reads only the regions of the list that the meta does not hold yet, then
// packs all of them together: neighbour extracts are added without reading
// the ones already built again.
//
// `--keep-spool` leaves the spool and a meta file after the build, and
// `--from-spool` packs again from them (the extracts' .poly files stay): a
// change to coverage or packing needs no new download.
//
// Streaming. Nothing is held for the whole dataset. Records are appended to
// spool files per layer and shard as osmium's export is read; each shard is
// then loaded alone, de-duplicated (extracts overlap at borders) and packed.
// Memory is the largest shard plus the covered-cell sets. Two passes over the
// spool: the first hashes the content into the build id (every shard directory
// carries the id), the second packs.

import { execFileSync } from "node:child_process";
import { appendFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { CATEGORY_QUERY, NODE_TAGS } from "../src/filters";
import { clausesMatch, osmiumExpressions, parseClauses } from "../src/clauses";
import { encodeGeohash } from "../src/geohash";
import { BIG_EXTENT_KM, MAX_ELEMENT_TILES, registerElement } from "../src/extent";
import { encodeTile, packShard, toRecord, EXTENT_SLOT, FORMAT_VERSION, type ElementBounds, type PlaceRecord } from "../src/tile-codec";
import { shardKey } from "../src/layers";
import { INDEX_LAYER_OF } from "../src/layers";
import { cellsInsideUnion, parsePoly, type Ring } from "./poly.mjs";
import { loadLand } from "./land.mjs";
import { fetchExtract } from "./fetch-lib.mjs";

/** Disk this build may use (a limit chosen for a small machine: 10 GB).
 *  With `--fetch` the largest extract (France, 5.1 GB) plus its filtered copy
 *  and its export sit under it. */
const DISK_LIMIT_BYTES = 10e9;
/** The tags an element needs one of to be kept . */
const NAME_TAGS = ["name", "name:en", "int_name"];
/** Spool bytes held in memory before a flush (judgement: small against 8 GB). */
const SPOOL_FLUSH_BYTES = 64e6;

const args = process.argv.slice(2);
const workDir = args[0];
const keep = args.includes("--keep-extracts");
const keepSpool = args.includes("--keep-spool");
const fromSpool = args.includes("--from-spool");
const addMode = args.includes("--add");
const fetchFile = args.includes("--fetch") ? args[args.indexOf("--fetch") + 1] : undefined;
if (!workDir) throw new Error("usage: build.mts <work dir> [--keep-extracts] [--fetch regions.json]");
const extracts = join(workDir, "extracts");
mkdirSync(extracts, { recursive: true });
/** Regions in processing order; with a path, fetched just before it is read. */
const plan: { path?: string; name: string }[] = fetchFile
  ? (JSON.parse(readFileSync(fetchFile, "utf8")) as { regions: { path: string }[] }).regions.map((r) => ({ path: r.path, name: r.path.split("/").pop()! }))
  : readdirSync(extracts)
      .filter((f) => f.endsWith(".osm.pbf") && !f.endsWith(".filtered.osm.pbf"))
      .map((f) => ({ name: f.replace(/\.osm\.pbf$/, "") }))
      .sort((a, b) => a.name.localeCompare(b.name));
if (!plan.length && !fromSpool) throw new Error(`no extracts in ${extracts}`);

function duBytes(dir: string): number {
  return Number(execFileSync("du", ["-sk", dir], { encoding: "utf8" }).split(/\s/)[0]) * 1024;
}

type ElementType = "node" | "way" | "relation";

/** One layer: the places category it serves, osmium's prefilter and the exact
 *  test an element must pass to be kept. */
interface LayerSpec {
  category: string;
  expressions: string[];
  keeps(type: ElementType, tags: Record<string, string>): boolean;
}

/** Food: the planner's NODE_TAGS list, exact values, nodes only
 *  ("n/amenity=restaurant,cafe"). */
const foodTags = NODE_TAGS.restaurant;
const SPECS: LayerSpec[] = [
  {
    category: "restaurant",
    expressions: foodTags.map(([k, vs]) => `n/${k}=${vs.join(",")}`),
    keeps: (type, tags) => type === "node" && foodTags.some(([k, vs]) => (vs as readonly string[]).includes(tags[k])),
  },
  ...["attraction", "landmark"].map((category): LayerSpec => {
    const clauses = parseClauses(CATEGORY_QUERY[category]);
    return { category, expressions: osmiumExpressions(clauses), keeps: (type, tags) => clausesMatch(clauses, type, tags) };
  }),
];
const filters = [...new Set(SPECS.flatMap((s) => s.expressions))];

/** The bounding box of a geometry, or undefined for one with no points. */
function boundsOf(g: { type: string; coordinates: unknown }): ElementBounds | undefined {
  let minlon = Infinity, minlat = Infinity, maxlon = -Infinity, maxlat = -Infinity;
  const walk = (c: unknown): void => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === "number") {
      minlon = Math.min(minlon, c[0]); maxlon = Math.max(maxlon, c[0]);
      minlat = Math.min(minlat, c[1] as number); maxlat = Math.max(maxlat, c[1] as number);
    } else for (const x of c) walk(x);
  };
  walk(g.coordinates);
  return Number.isFinite(minlon) ? { minlat, minlon, maxlat, maxlon } : undefined;
}

interface LayerState {
  spec: LayerSpec;
  tiling: (typeof INDEX_LAYER_OF)[string];
  spool: string;
  covered: Set<string>;
  /** Big elements that were too wide to register (a point at the centre). */
  oversize: number;
}
const spoolRoot = join(workDir, "spool");
if (!fromSpool && !addMode) rmSync(spoolRoot, { recursive: true, force: true });
const layers: LayerState[] = SPECS.map((spec) => {
  const tiling = INDEX_LAYER_OF[spec.category];
  const spool = join(spoolRoot, tiling.layer);
  mkdirSync(spool, { recursive: true });
  return { spec, tiling, spool, covered: new Set(), oversize: 0 };
});

/** Spool lines waiting to be appended, by file. */
const pending = new Map<string, string[]>();
let pendingBytes = 0;
function flushSpool(): void {
  for (const [file, list] of pending) appendFileSync(file, list.join("\n") + "\n");
  pending.clear();
  pendingBytes = 0;
}
function spoolLine(file: string, line: string): void {
  let list = pending.get(file);
  if (!list) pending.set(file, (list = []));
  list.push(line);
  pendingBytes += line.length + 1;
  if (pendingBytes >= SPOOL_FLUSH_BYTES) flushSpool();
}

let sources: Record<string, unknown>[] = [];
let oldestExtractMs = Infinity;
const polys: Ring[][] = [];
if (addMode) {
  const before = JSON.parse(readFileSync(join(spoolRoot, "meta.json"), "utf8")) as { sources: Record<string, unknown>[]; oldestExtractMs: number };
  sources = before.sources;
  oldestExtractMs = before.oldestExtractMs;
  for (const s of sources) polys.push(parsePoly(readFileSync(join(extracts, `${s.region}.poly`), "utf8")));
}
const builtRegions = new Set(sources.map((s) => s.region));
for (const { path, name: region } of fromSpool ? [] : plan.filter((r) => !builtRegions.has(r.name))) {
  const t0 = Date.now();
  if (path) await fetchExtract(workDir, path);
  const pbf = join(extracts, `${region}.osm.pbf`);
  const meta = JSON.parse(readFileSync(join(extracts, `${region}.json`), "utf8")) as { url: string; lastModified: string; bytes: number };
  const filtered = join(extracts, `${region}.filtered.osm.pbf`);
  const seq = join(extracts, `${region}.geojsonseq`);
  execFileSync("osmium", ["tags-filter", "--overwrite", "-o", filtered, pbf, ...filters], { stdio: "inherit" });
  execFileSync("osmium", ["export", "--overwrite", "-f", "geojsonseq", "--geometry-types=point,linestring,polygon", "-a", "type,id", "-o", seq, filtered], { stdio: "inherit" });
  let seen = 0, unnamed = 0;
  const keptHere: Record<string, number> = Object.fromEntries(layers.map((l) => [l.spec.category, 0]));
  const lines = createInterface({ input: createReadStream(seq) });
  for await (const raw of lines) {
    const line = raw.replace(/^\x1e/, "").trim();
    if (!line) continue;
    const f = JSON.parse(line) as { geometry: { type: string; coordinates: unknown }; properties: Record<string, string | number> };
    if (!f.geometry) continue;
    const { "@type": type, "@id": id, ...rest } = f.properties;
    if (type !== "node" && type !== "way" && type !== "relation") continue;
    const tags = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, String(v)]));
    seen++;
    const matching = layers.filter((l) => l.spec.keeps(type, tags));
    if (!matching.length) continue;
    if (!NAME_TAGS.some((k) => tags[k])) { unnamed++; continue; }
    const box = boundsOf(f.geometry);
    if (!box) continue;
    // The centre of the bounding box is what Overpass's `out center` gives a way or relation.
    const lat = (box.minlat + box.maxlat) / 2, lon = (box.minlon + box.maxlon) / 2;
    for (const l of matching) {
      const { precision, shardPrecision } = l.tiling;
      const reg = registerElement(type, box, { lat, lng: lon }, precision);
      if (reg.oversize) l.oversize++;
      const json = JSON.stringify(toRecord({ type, id: Number(id), lat, lon, tags, bounds: reg.withBox ? box : undefined }));
      for (const cell of reg.cells) spoolLine(join(l.spool, `${cell.slice(0, shardPrecision)}.jsonl`), `${cell}\t${json}`);
      keptHere[l.spec.category]++;
    }
  }
  flushSpool();
  polys.push(parsePoly(readFileSync(join(extracts, `${region}.poly`), "utf8")));
  const extractMs = Date.parse(meta.lastModified);
  oldestExtractMs = Math.min(oldestExtractMs, extractMs);
  sources.push({ region, url: meta.url, lastModified: meta.lastModified, bytes: meta.bytes, exported: seen, kept: keptHere, unnamed, seconds: Math.round((Date.now() - t0) / 1000) });
  console.log(`${region}: exported ${seen}, kept ${JSON.stringify(keptHere)} named, dropped ${unnamed} unnamed, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  const used = duBytes(workDir);
  if (used > DISK_LIMIT_BYTES) throw new Error(`work dir holds ${used} bytes, over the ${DISK_LIMIT_BYTES} limit`);
  rmSync(filtered);
  rmSync(seq);
  if (!keep) rmSync(pbf);
}

if (fromSpool) {
  const meta = JSON.parse(readFileSync(join(spoolRoot, "meta.json"), "utf8")) as { sources: Record<string, unknown>[]; oldestExtractMs: number };
  sources = meta.sources;
  oldestExtractMs = meta.oldestExtractMs;
  for (const s of sources) polys.push(parsePoly(readFileSync(join(extracts, `${s.region}.poly`), "utf8")));
} else {
  writeFileSync(join(spoolRoot, "meta.json"), JSON.stringify({ sources, oldestExtractMs }));
}
const isLand = loadLand(join(workDir, "ref/ne_10m_land.geojson"));
const coveredStats: Record<string, number> = {};
for (const l of layers) {
  for (const c of cellsInsideUnion(polys, l.tiling.precision, isLand)) l.covered.add(c);
  coveredStats[l.spec.category] = l.covered.size;
}
console.log(`covered cells (union of ${polys.length} polygons): ${JSON.stringify(coveredStats)}`);

/** One shard's spool as tiles: cell to records by reference (an element can
 *  arrive from two extracts; the later one stands). */
function loadShard(l: LayerState, shard: string): Map<string, Map<string, PlaceRecord>> {
  const file = join(l.spool, `${shard}.jsonl`);
  const byCell = new Map<string, Map<string, PlaceRecord>>();
  if (!existsSync(file)) return byCell;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    const cell = line.slice(0, tab);
    const rec = JSON.parse(line.slice(tab + 1)) as PlaceRecord;
    let tile = byCell.get(cell);
    if (!tile) byCell.set(cell, (tile = new Map()));
    tile.set(String(rec[0]), rec);
  }
  return byCell;
}
/** The shards of a layer: those with records and those with covered cells. */
function shardsOf(l: LayerState): string[] {
  const names = new Set<string>(readdirSync(l.spool).map((f) => f.replace(/\.jsonl$/, "")));
  for (const c of l.covered) names.add(c.slice(0, l.tiling.shardPrecision));
  return [...names].sort();
}

// Pass 1: the build id from the content, one shard in memory at a time.
const content = createHash("sha256");
for (const l of layers) {
  content.update(l.spec.category);
  for (const s of shardsOf(l)) {
    const byCell = loadShard(l, s);
    for (const cell of [...byCell.keys()].sort()) {
      content.update(cell);
      const tile = byCell.get(cell)!;
      for (const ref of [...tile.keys()].sort()) content.update(JSON.stringify(tile.get(ref)));
    }
  }
  for (const c of [...l.covered].sort()) content.update(c);
}
// The date is the oldest extract's, so staleness (read-guard.ts) counts from the data, not the run.
const day = new Date(oldestExtractMs).toISOString().slice(0, 10).replaceAll("-", "");
const build = `${day}-${content.digest("hex").slice(0, 8)}`;
const outDir = join(workDir, "out", build);
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

// Pass 2: pack each shard.
const shards: Record<string, { layer: string; bytes: number; sha256: string; tiles: number; records: number }> = {};
const layerStats: Record<string, unknown> = {};
const TYPE_OF: Record<string, ElementType> = { n: "node", w: "way", r: "relation" };
for (const l of layers) {
  const { tiling } = l;
  const tileSizes: number[] = [];
  const tileRecords: number[] = [];
  const byType: Record<ElementType, number> = { node: 0, way: 0, relation: 0 };
  let elements = 0, entries = 0, bigElements = 0, layerBytes = 0, layerShards = 0;
  for (const s of shardsOf(l)) {
    const byCell = loadShard(l, s);
    const tiles = new Map<string, Uint8Array>();
    let recs = 0;
    for (const cell of [...byCell.keys()].sort()) {
      const list = [...byCell.get(cell)!.values()].sort((a, b) => String(a[0]).localeCompare(String(b[0])));
      const bytes = await encodeTile(list);
      tiles.set(cell, bytes);
      tileSizes.push(bytes.byteLength);
      tileRecords.push(list.length);
      recs += list.length;
      for (const rec of list) {
        // An element is counted once, in the tile holding its centre.
        const home = encodeGeohash({ lat: (rec[1] as number) / 1e5, lng: (rec[2] as number) / 1e5 }, tiling.precision);
        if (home !== cell) continue;
        elements++;
        byType[TYPE_OF[String(rec[0])[0]]]++;
        if (rec.length > EXTENT_SLOT) bigElements++;
      }
    }
    entries += recs;
    const shard = await packShard(build, tiles, [...l.covered].filter((c) => c.startsWith(s)));
    const key = shardKey(build, tiling.layer, s);
    mkdirSync(join(outDir, key, ".."), { recursive: true });
    writeFileSync(join(outDir, key), shard);
    shards[key] = { layer: tiling.layer, bytes: shard.byteLength, sha256: createHash("sha256").update(shard).digest("hex"), tiles: tiles.size, records: recs };
    layerBytes += shard.byteLength;
    layerShards++;
  }
  tileSizes.sort((a, b) => a - b);
  tileRecords.sort((a, b) => a - b);
  const q = (xs: number[], p: number) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))] ?? 0;
  layerStats[tiling.layer] = {
    category: l.spec.category, filters: l.spec.expressions, tiling,
    records: elements, byType, tileEntries: entries,
    // Large elements: kept with their box and filed in every tile it touches;
    // `oversizeElements` were wider than maxElementTiles tiles (a point at the centre).
    bigElements, bigExtentKm: BIG_EXTENT_KM, oversizeElements: l.oversize, maxElementTiles: MAX_ELEMENT_TILES,
    tiles: tileSizes.length, coveredCells: l.covered.size,
    shards: layerShards, bytes: layerBytes,
    tileGzBytes: { p50: q(tileSizes, 0.5), p90: q(tileSizes, 0.9), p99: q(tileSizes, 0.99), max: q(tileSizes, 1) },
    tileRecords: { p50: q(tileRecords, 0.5), p90: q(tileRecords, 0.9), p99: q(tileRecords, 0.99), max: q(tileRecords, 1) },
  };
}
if (!keepSpool && !fromSpool) rmSync(spoolRoot, { recursive: true, force: true });

const totalBytes = Object.values(shards).reduce((a, s) => a + s.bytes, 0);
const manifest = {
  build, format: FORMAT_VERSION, builtAt: new Date().toISOString(), sources,
  stats: { bytes: totalBytes, shards: Object.keys(shards).length, layers: layerStats },
  shards,
};
writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 1));
console.log(JSON.stringify({ build, ...manifest.stats }, null, 1));
console.log(`wrote ${outDir}; work dir now ${duBytes(workDir)} bytes${keep ? "" : ", extracts deleted"}`);
