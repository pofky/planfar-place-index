// A Geofabrik boundary polygon (.poly, the Osmosis polygon filter format:
// https://wiki.openstreetmap.org/wiki/Osmosis/Polygon_Filter_File_Format)
// and the geohash cells wholly inside it. An extract holds every object
// inside its polygon, so a cell inside it is a cell the build has read in
// full; a cell on the border is not, and the reader asks Overpass there.

import { geohashBox, encodeGeohash } from "../src/geohash";

/** A ring of [lng, lat] points; `hole` for a ring the file marks with "!". */
export interface Ring {
  hole: boolean;
  points: [number, number][];
}

/** The rings of a .poly file. Throws on a file that does not end its rings. */
export function parsePoly(text: string): Ring[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
  const rings: Ring[] = [];
  let i = 1; // line 0 is the polygon's name
  while (i < lines.length && lines[i] !== "END") {
    const hole = lines[i].startsWith("!");
    i++;
    const points: [number, number][] = [];
    while (i < lines.length && lines[i] !== "END") {
      const [lng, lat] = lines[i].split(/\s+/).map(Number);
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) throw new Error(`bad .poly line: ${lines[i]}`);
      points.push([lng, lat]);
      i++;
    }
    if (lines[i] !== "END") throw new Error("unterminated .poly ring");
    rings.push({ hole, points });
    i++;
  }
  if (lines[i] !== "END") throw new Error("unterminated .poly file");
  return rings;
}

function inRing(lng: number, lat: number, pts: [number, number][]): boolean {
  let inside = false;
  for (let a = 0, b = pts.length - 1; a < pts.length; b = a++) {
    const [xa, ya] = pts[a], [xb, yb] = pts[b];
    if ((ya > lat) !== (yb > lat) && lng < ((xb - xa) * (lat - ya)) / (yb - ya) + xa) inside = !inside;
  }
  return inside;
}

/** Whether a point is inside the polygon: in an outer ring and in no hole. */
export function inPoly(lng: number, lat: number, rings: Ring[]): boolean {
  return rings.some((r) => !r.hole && inRing(lng, lat, r.points)) && !rings.some((r) => r.hole && inRing(lng, lat, r.points));
}

/** The cells at `precision` whose four corners and centre are all inside the
 *  polygon. Corners alone can miss a border that bulges into a cell between
 *  them; at precision 5 (about 5 km) and Geofabrik's buffered borders that
 *  is a cell of a neighbour's fringe, accepted (judgement). */
export function cellsInside(rings: Ring[], precision: number): string[] {
  let s = 90, w = 180, n = -90, e = -180;
  for (const r of rings) if (!r.hole) for (const [x, y] of r.points) { s = Math.min(s, y); n = Math.max(n, y); w = Math.min(w, x); e = Math.max(e, x); }
  const probe = geohashBox(encodeGeohash({ lat: s, lng: w }, precision));
  const dLat = probe.n - probe.s, dLng = probe.e - probe.w;
  const out: string[] = [];
  for (let lat = probe.s + dLat / 2; lat < n; lat += dLat) {
    for (let lng = probe.w + dLng / 2; lng < e; lng += dLng) {
      const b = geohashBox(encodeGeohash({ lat, lng }, precision));
      const corners: [number, number][] = [[b.w, b.s], [b.e, b.s], [b.w, b.n], [b.e, b.n], [(b.w + b.e) / 2, (b.s + b.n) / 2]];
      if (corners.every(([x, y]) => inPoly(x, y, rings))) out.push(encodeGeohash({ lat, lng }, precision));
    }
  }
  return out;
}

/** Distance between probe points inside a cell when judging it covered (km).
 *  A judgement: a border that bulges into a cell between probes goes unseen, so
 *  the spacing is the size of feature that can hide; 10 km keeps a 5 km food
 *  tile at its corners and centre and a 156 km landmark tile at 17 x 17 probes. */
const PROBE_KM = 10;
/** Kilometres per degree of latitude (6371 km x pi / 180, as geohash.ts). */
const KM_PER_DEG = 111.2;

interface Boxed { rings: Ring[]; s: number; w: number; n: number; e: number }
function boxed(rings: Ring[]): Boxed {
  let s = 90, w = 180, n = -90, e = -180;
  for (const r of rings) if (!r.hole) for (const [x, y] of r.points) { s = Math.min(s, y); n = Math.max(n, y); w = Math.min(w, x); e = Math.max(e, x); }
  return { rings, s, w, n, e };
}

/**
 * The cells at `precision` wholly inside the union of several polygons: every
 * probe point of the cell (corners, centre, a grid PROBE_KM apart) lies inside
 * at least one of them. A cell on the seam between two neighbouring extracts
 * counts, which no single polygon gives (cellsInside); a cell on a border with
 * an unread country does not. Extracts overlap at their borders (Geofabrik
 * cuts with a margin), so a seam leaves no gap between the probes.
 *
 * With `isLand` (land.mts, Natural Earth) only the LAND part of a cell must lie
 * inside the polygons: a probe in the sea needs no extract, so a coastal cell
 * is covered when its land is. The candidate cells then include one ring of
 * cells around each polygon's box, so a cell lying wholly in the sea beside a
 * built coast counts too.
 */
export function cellsInsideUnion(polys: Ring[][], precision: number, isLand?: (lng: number, lat: number) => boolean): string[] {
  const boxes = polys.map(boxed);
  const candidates = new Set<string>();
  for (const bx of boxes) {
    const probe = geohashBox(encodeGeohash({ lat: bx.s, lng: bx.w }, precision));
    const dLat = probe.n - probe.s, dLng = probe.e - probe.w;
    const pad = isLand ? 1 : 0;
    for (let lat = probe.s + dLat / 2 - pad * dLat; lat < bx.n + dLat / 2 + pad * dLat; lat += dLat) {
      for (let lng = probe.w + dLng / 2 - pad * dLng; lng < bx.e + dLng / 2 + pad * dLng; lng += dLng) {
        if (lat > -90 && lat < 90 && lng > -180 && lng < 180) candidates.add(encodeGeohash({ lat, lng }, precision));
      }
    }
  }
  let last = boxes[0];
  const inside = (x: number, y: number): boolean => {
    if (last && y >= last.s && y <= last.n && x >= last.w && x <= last.e && inPoly(x, y, last.rings)) return true;
    for (const bx of boxes) {
      if (bx !== last && y >= bx.s && y <= bx.n && x >= bx.w && x <= bx.e && inPoly(x, y, bx.rings)) { last = bx; return true; }
    }
    return false;
  };
  const covers = isLand ? (x: number, y: number): boolean => inside(x, y) || !isLand(x, y) : inside;
  const out: string[] = [];
  for (const cell of candidates) {
    const b = geohashBox(cell);
    const rows = Math.max(1, Math.ceil(((b.n - b.s) * KM_PER_DEG) / PROBE_KM));
    const cols = Math.max(1, Math.ceil(((b.e - b.w) * KM_PER_DEG * Math.cos((((b.n + b.s) / 2) * Math.PI) / 180)) / PROBE_KM));
    let all = true;
    for (let i = 0; i <= rows && all; i++) {
      for (let j = 0; j <= cols && all; j++) all = covers(b.w + ((b.e - b.w) * j) / cols, b.s + ((b.n - b.s) * i) / rows);
    }
    // The centre as well when the grid has none (an odd number of probes per side puts one there).
    if (all && (rows % 2 === 1 || cols % 2 === 1)) all = covers((b.w + b.e) / 2, (b.s + b.n) / 2);
    if (all) out.push(cell);
  }
  return out.sort();
}

/**
 * The land probes of a cell that no polygon holds, for choosing which extracts
 * to add: the same probe grid as cellsInsideUnion, land only.
 */
export function unbuiltLandProbes(cell: string, polys: Ring[][], isLand: (lng: number, lat: number) => boolean): [number, number][] {
  const b = geohashBox(cell);
  const rows = Math.max(1, Math.ceil(((b.n - b.s) * KM_PER_DEG) / PROBE_KM));
  const cols = Math.max(1, Math.ceil(((b.e - b.w) * KM_PER_DEG * Math.cos((((b.n + b.s) / 2) * Math.PI) / 180)) / PROBE_KM));
  const out: [number, number][] = [];
  for (let i = 0; i <= rows; i++) {
    for (let j = 0; j <= cols; j++) {
      const x = b.w + ((b.e - b.w) * j) / cols, y = b.s + ((b.n - b.s) * i) / rows;
      if (isLand(x, y) && !polys.some((p) => inPoly(x, y, p))) out.push([x, y]);
    }
  }
  return out;
}
