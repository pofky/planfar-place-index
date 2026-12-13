// Land polygons for the coverage rule: a cell needs an extract only where it
// has land. Source: Natural Earth "Land", 10m physical vectors, public domain
// (https://www.naturalearthdata.com/about/terms-of-use/), as GeoJSON from
// https://github.com/nvkelso/natural-earth-vector (geojson/ne_10m_land.geojson).
// The file is a build input, read from <work dir>/ref/ne_10m_land.geojson, and
// is not committed (10 MB). Natural Earth's coast is generalised (about 1:10
// million, a few km), so a probe within a few km of a coast can be called sea
// when the extract's own map has a sliver of land there; extract polygons carry
// a sea margin, so this changes nothing in practice.

import { readFileSync } from "node:fs";

/** Latitude band height of the edge index, degrees (a judgement: at 0.25 deg
 *  a continental coast puts a few thousand edges in a band, so a point test
 *  costs microseconds instead of a pass over a 100,000-vertex shore). */
const BAND_DEG = 0.25;

/** One ring with its edges bucketed by latitude band. */
interface IndexedRing {
  s: number;
  n: number;
  bands: Map<number, number[]>;
  xs: Float64Array;
  ys: Float64Array;
}

function indexRing(points: number[][]): IndexedRing {
  const xs = new Float64Array(points.length), ys = new Float64Array(points.length);
  let s = 90, n = -90;
  points.forEach(([x, y], i) => { xs[i] = x; ys[i] = y; s = Math.min(s, y); n = Math.max(n, y); });
  const bands = new Map<number, number[]>();
  for (let i = 0; i + 1 < points.length; i++) {
    const lo = Math.floor(Math.min(ys[i], ys[i + 1]) / BAND_DEG), hi = Math.floor(Math.max(ys[i], ys[i + 1]) / BAND_DEG);
    for (let b = lo; b <= hi; b++) {
      const list = bands.get(b);
      if (list) list.push(i); else bands.set(b, [i]);
    }
  }
  return { s, n, bands, xs, ys };
}

function inIndexed(r: IndexedRing, lng: number, lat: number): boolean {
  if (lat < r.s || lat > r.n) return false;
  let inside = false;
  for (const i of r.bands.get(Math.floor(lat / BAND_DEG)) ?? []) {
    const xa = r.xs[i], ya = r.ys[i], xb = r.xs[i + 1], yb = r.ys[i + 1];
    if ((ya > lat) !== (yb > lat) && lng < ((xb - xa) * (lat - ya)) / (yb - ya) + xa) inside = !inside;
  }
  return inside;
}

interface LandPoly { outer: IndexedRing; holes: IndexedRing[]; w: number; e: number }

/** Parses a Natural Earth GeoJSON land file into `isLand(lng, lat)`. A
 *  polygon's first ring is its shore, further rings are holes (lakes). */
export function loadLand(file: string): (lng: number, lat: number) => boolean {
  const gj = JSON.parse(readFileSync(file, "utf8")) as { features: { geometry: { type: string; coordinates: number[][][] | number[][][][] } }[] };
  const polys: LandPoly[] = [];
  for (const f of gj.features) {
    const list = f.geometry.type === "Polygon" ? [f.geometry.coordinates as number[][][]] : (f.geometry.coordinates as number[][][][]);
    for (const p of list) {
      let w = 180, e = -180;
      for (const [x] of p[0]) { w = Math.min(w, x); e = Math.max(e, x); }
      polys.push({ outer: indexRing(p[0]), holes: p.slice(1).map(indexRing), w, e });
    }
  }
  return (lng, lat) => {
    for (const p of polys) {
      if (lng < p.w || lng > p.e || !inIndexed(p.outer, lng, lat)) continue;
      if (!p.holes.some((h) => inIndexed(h, lng, lat))) return true;
    }
    return false;
  };
}
