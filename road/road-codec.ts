// The bytes of the road-time index: drive times between gazetteer towns, worked
// out once with OSRM over OpenStreetMap (build.mts).
//
// One object per geohash-3 cell, in the place index's shard layout
// (../src/tile-codec.ts packShard), with a town where a tile is: the
// directory lists every town of the cell by `townKey`, and a town's entry is the
// towns it reaches by road. Each pair is stored once, with the town whose key
// sorts first. A town no road reaches is listed with an empty entry, so a stop
// there is not answered with the town next door. Pure: builder and Worker.

import { gunzip, gzip } from "../src/tile-codec.ts";
import type { GeoPoint } from "../src/geohash.ts";

/** The cell a shard holds: about 156 km square. */
export const ROAD_SHARD_PRECISION = 3;

/** How near a stop's centre must be to a town of the table for the town's
 *  figures to be the stop's, and the spacing the builder thins towns to, so a
 *  thinned one is answered by the neighbour that stood for it. A judgement:
 *  stop centres are the gazetteer's own points, and 3 km of town driving is a
 *  few minutes on a figure said to the nearest five. */
export const ROAD_TOWN_KM = 3;

/** Minutes are stored in steps of this many, as the planner says them
 *  (road-time.ts roadMinutesFromOsrm rounds a router's answer the same way). */
const MINUTE_STEP = 5;
/** Fixed-point scale of a town's coordinate: the gazetteer keeps 3 decimals. */
const SCALE = 1000;

export const townKey = (p: GeoPoint): string => `${p.lat.toFixed(3)},${p.lng.toFixed(3)}`;

export function townPoint(key: string): GeoPoint {
  const [lat, lng] = key.split(",").map(Number);
  return { lat, lng };
}

export const roadShardKey = (build: string, cell: string): string => `road-index/${build}/${cell}.pfr`;

/** A town reached by road: where it is, the minutes and the road's length. */
export interface RoadTo extends GeoPoint {
  minutes: number;
  km: number;
}

function put(out: number[], n: number): void {
  while (n >= 128) { out.push((n % 128) | 128); n = Math.floor(n / 128); }
  out.push(n);
}
const zig = (n: number): number => (n < 0 ? -2 * n - 1 : 2 * n);
const unzig = (n: number): number => (n % 2 ? -(n + 1) / 2 : n / 2);

/** A town's entry: sorted by latitude then longitude, each as the step from
 *  the one before, then minutes in steps and km, gzipped. */
export async function encodeTown(to: readonly RoadTo[]): Promise<Uint8Array> {
  const rows = to.map((t) => [Math.round(t.lat * SCALE), Math.round(t.lng * SCALE), Math.max(1, Math.round(t.minutes / MINUTE_STEP)), Math.round(t.km)])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: number[] = [];
  let lat = 0, lng = 0;
  for (const [y, x, steps, km] of rows) {
    put(out, zig(y - lat)); put(out, zig(x - lng)); put(out, steps); put(out, km);
    lat = y; lng = x;
  }
  return gzip(Uint8Array.from(out));
}

export async function decodeTown(bytes: Uint8Array): Promise<RoadTo[]> {
  const raw = await gunzip(bytes);
  let at = 0;
  const next = (): number => {
    let n = 0, mul = 1, b: number;
    do { b = raw[at++]; n += (b & 127) * mul; mul *= 128; } while (b & 128);
    return n;
  };
  const out: RoadTo[] = [];
  let lat = 0, lng = 0;
  while (at < raw.byteLength) {
    lat += unzig(next()); lng += unzig(next());
    out.push({ lat: lat / SCALE, lng: lng / SCALE, minutes: next() * MINUTE_STEP, km: next() });
  }
  return out;
}
