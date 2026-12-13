// The place index's bytes: a record, a tile of records, and a shard of tiles
// with a directory at its end.
//
// A record is one named OSM object as a JSON array:
//   [ref, lat x 1e5, lng x 1e5, ...tag values in RECORD_TAGS order]
// with trailing empty values dropped (the layout measured in
// 2026-12-10).
// A large way or relation carries four more numbers after the tag slots: its
// bounding box as south, west, north, east in the same fixed point. The read
// path measures distance to the nearest point of the box (extentKm in
// a reader) and the builder registers the element in every tile the
// box touches. Format 2 added the slots; a record without them is a point at
// its centre.
// A tile is the gzipped JSON array of the records in one geohash cell.
// A shard is the tiles of one coarser cell laid end to end, then the gzipped
// directory, then an 8-byte trailer: the directory's length (uint32, little
// endian) and the magic "PFI1". One object per shard keeps a build's writes
// near the shard count ; a read is a ranged GET.
//
// Pure: the builder and a reader share it. Gzip goes through the web
// CompressionStream, which Node 18+ and browsers both carry.

/** The tags a record keeps, in order. The keys the planner reads off a place
 *  the tags the product reads, plus
 *  the classifying keys `poiKind` reads. Changing this list changes every
 *  record, so it moves FORMAT_VERSION. */
export const RECORD_TAGS = [
  "name", "name:en", "int_name",
  "amenity", "tourism", "historic", "leisure", "natural", "waterway", "boundary", "building",
  "shop", "office", "man_made", "place", "landuse", "water",
  "wikidata", "wikipedia", "wikipedia:en", "opening_hours", "website", "contact:website",
  "cuisine", "fee", "access", "operator", "operator:en", "religion", "denomination",
  "brand", "brand:wikidata", "attraction", "memorial", "tomb", "military", "disused", "abandoned", "sac_scale",
] as const;

/** Bumped whenever RECORD_TAGS or the byte layout changes; written into each
 *  shard directory and checked on read. */
export const FORMAT_VERSION = 2;

/** Fixed-point scale of a stored coordinate: 1e5 is about 1.1 m at the
 *  equator, finer than a mapped point's own accuracy. */
const COORD_SCALE = 1e5;

const MAGIC = "PFI1";
/** Trailer bytes: uint32 directory length plus the 4-byte magic. */
export const TRAILER_BYTES = 8;

/** A bounding box in degrees (Overpass's field names for `bounds`). */
export interface ElementBounds {
  minlat: number;
  minlon: number;
  maxlat: number;
  maxlon: number;
}

/** A place as the planner reads it from Overpass: the subset of an element.
 *  `bounds` is present for a large way or relation only. */
export interface IndexElement {
  type: "node" | "way" | "relation";
  id: number;
  lat: number;
  lon: number;
  tags: Record<string, string>;
  bounds?: ElementBounds;
}

/** A stored record (see the file header). */
export type PlaceRecord = (string | number)[];

const TYPE_CODE = { node: "n", way: "w", relation: "r" } as const;
const CODE_TYPE: Record<string, IndexElement["type"]> = { n: "node", w: "way", r: "relation" };

/** The record index where a large element's four extent numbers start. */
export const EXTENT_SLOT = 3 + RECORD_TAGS.length;

/** An element as a record: only RECORD_TAGS kept, trailing empties dropped. */
export function toRecord(e: IndexElement): PlaceRecord {
  const rec: PlaceRecord = [
    `${TYPE_CODE[e.type]}${e.id}`,
    Math.round(e.lat * COORD_SCALE),
    Math.round(e.lon * COORD_SCALE),
    ...RECORD_TAGS.map((k) => e.tags[k] ?? ""),
  ];
  while (rec.length > 3 && rec[rec.length - 1] === "") rec.pop();
  if (e.bounds) {
    while (rec.length < EXTENT_SLOT) rec.push("");
    for (const v of [e.bounds.minlat, e.bounds.minlon, e.bounds.maxlat, e.bounds.maxlon]) rec.push(Math.round(v * COORD_SCALE));
  }
  return rec;
}

/** A record back as an element in Overpass's shape. Throws on a record whose
 *  reference or coordinates are malformed (a corrupt tile must not become a
 *  place at 0,0). */
export function fromRecord(rec: PlaceRecord): IndexElement {
  const [ref, lat, lng] = rec;
  const type = typeof ref === "string" ? CODE_TYPE[ref[0]] : undefined;
  const id = typeof ref === "string" ? Number(ref.slice(1)) : NaN;
  if (!type || !Number.isSafeInteger(id) || typeof lat !== "number" || typeof lng !== "number") {
    throw new Error(`malformed place record ${JSON.stringify(rec.slice(0, 3))}`);
  }
  const tags: Record<string, string> = {};
  for (let i = 3; i < Math.min(rec.length, EXTENT_SLOT); i++) {
    const v = rec[i];
    if (typeof v === "string" && v !== "") tags[RECORD_TAGS[i - 3]] = v;
  }
  const out: IndexElement = { type, id, lat: lat / COORD_SCALE, lon: lng / COORD_SCALE, tags };
  if (rec.length > EXTENT_SLOT) {
    const b = rec.slice(EXTENT_SLOT, EXTENT_SLOT + 4);
    if (b.length !== 4 || b.some((v) => typeof v !== "number")) throw new Error(`malformed place extent in ${ref}`);
    const [s, w, n, e] = b as number[];
    out.bounds = { minlat: s / COORD_SCALE, minlon: w / COORD_SCALE, maxlat: n / COORD_SCALE, maxlon: e / COORD_SCALE };
  }
  return out;
}

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}

export const gzip = (bytes: Uint8Array) => pipe(bytes, new CompressionStream("gzip"));
export const gunzip = (bytes: Uint8Array) => pipe(bytes, new DecompressionStream("gzip"));

/** The records of one tile, gzipped. */
export function encodeTile(records: PlaceRecord[]): Promise<Uint8Array> {
  return gzip(new TextEncoder().encode(JSON.stringify(records)));
}

/** A tile's records. Throws when the bytes are not a gzipped JSON array. */
export async function decodeTile(bytes: Uint8Array): Promise<PlaceRecord[]> {
  const parsed: unknown = JSON.parse(new TextDecoder().decode(await gunzip(bytes)));
  if (!Array.isArray(parsed)) throw new Error("place tile is not an array");
  return parsed as PlaceRecord[];
}

/** Where each tile sits in its shard, and which cells the build covers. */
export interface ShardDirectory {
  v: number;
  /** The build this shard belongs to. */
  build: string;
  /** Tile key to [byte offset, byte length]. A key absent here and present in
   *  `covered` is a cell the build read and found nothing in. */
  tiles: Record<string, [number, number]>;
  /** The tile cells wholly inside a region the build read. A cell not listed
   *  was not read (a border or an unbuilt region): the reader asks Overpass. */
  covered: string[];
}

/** A shard: the tiles end to end, the gzipped directory, the trailer. */
export async function packShard(build: string, tiles: Map<string, Uint8Array>, covered: Iterable<string>): Promise<Uint8Array> {
  const dir: ShardDirectory = { v: FORMAT_VERSION, build, tiles: {}, covered: [...new Set(covered)].sort() };
  let offset = 0;
  const keys = [...tiles.keys()].sort();
  for (const k of keys) {
    const len = tiles.get(k)!.byteLength;
    dir.tiles[k] = [offset, len];
    offset += len;
  }
  const dirBytes = await gzip(new TextEncoder().encode(JSON.stringify(dir)));
  const out = new Uint8Array(offset + dirBytes.byteLength + TRAILER_BYTES);
  let at = 0;
  for (const k of keys) { out.set(tiles.get(k)!, at); at += tiles.get(k)!.byteLength; }
  out.set(dirBytes, at);
  at += dirBytes.byteLength;
  new DataView(out.buffer).setUint32(at, dirBytes.byteLength, true);
  out.set(new TextEncoder().encode(MAGIC), at + 4);
  return out;
}

/** The directory's byte length from a shard's tail (at least the trailer).
 *  Throws when the magic is wrong: the object is not a shard of this format. */
export function directoryLength(tail: Uint8Array): number {
  if (tail.byteLength < TRAILER_BYTES) throw new Error("shard tail shorter than its trailer");
  const t = tail.byteLength - TRAILER_BYTES;
  const magic = new TextDecoder().decode(tail.subarray(t + 4));
  if (magic !== MAGIC) throw new Error(`not a place shard (magic ${JSON.stringify(magic)})`);
  return new DataView(tail.buffer, tail.byteOffset + t, 4).getUint32(0, true);
}

/** The directory from a shard tail that holds all of it. Throws on a format
 *  version this reader does not know. */
export async function decodeDirectory(tail: Uint8Array): Promise<ShardDirectory> {
  const len = directoryLength(tail);
  const end = tail.byteLength - TRAILER_BYTES;
  if (len > end) throw new Error(`shard tail holds ${end} bytes of a ${len}-byte directory`);
  const dir = JSON.parse(new TextDecoder().decode(await gunzip(tail.subarray(end - len, end)))) as ShardDirectory;
  if (dir.v !== FORMAT_VERSION) throw new Error(`place shard format ${dir.v}, reader knows ${FORMAT_VERSION}`);
  return dir;
}
