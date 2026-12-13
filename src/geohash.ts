// Geohash cells for the place index: encode a point, the box of a cell, and
// the cells a circle touches, nearest first.
//
// Standard geohash (base32 alphabet, longitude bit first), so a key here is
// the key any geohash library gives for the same point. Pure, no I/O: the
// builder (scripts/build.mts) and a reader share it.

export interface GeoPoint {
  lat: number;
  lng: number;
}

/** Great-circle distance in km (sphere of radius 6371 km). */
export function haversineKm(a: GeoPoint, b: GeoPoint): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const la1 = (a.lat * Math.PI) / 180;
  const la2 = (b.lat * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** The geohash alphabet (Niemeyer's original definition, base32 without
 *  a, i, l, o). */
const BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";

/** A cell as a box: south, west, north, east in degrees. */
export interface CellBox {
  s: number;
  w: number;
  n: number;
  e: number;
}

/** The geohash of `p` at `precision` characters. */
export function encodeGeohash(p: GeoPoint, precision: number): string {
  let latLo = -90, latHi = 90, lngLo = -180, lngHi = 180;
  let out = "";
  let bits = 0, ch = 0, even = true;
  while (out.length < precision) {
    if (even) {
      const mid = (lngLo + lngHi) / 2;
      if (p.lng >= mid) { ch = (ch << 1) | 1; lngLo = mid; } else { ch <<= 1; lngHi = mid; }
    } else {
      const mid = (latLo + latHi) / 2;
      if (p.lat >= mid) { ch = (ch << 1) | 1; latLo = mid; } else { ch <<= 1; latHi = mid; }
    }
    even = !even;
    if (++bits === 5) { out += BASE32[ch]; bits = 0; ch = 0; }
  }
  return out;
}

/** The box a geohash names. Throws on a character outside the alphabet. */
export function geohashBox(hash: string): CellBox {
  let s = -90, n = 90, w = -180, e = 180;
  let even = true;
  for (const c of hash) {
    const v = BASE32.indexOf(c);
    if (v < 0) throw new Error(`not a geohash character: ${c} in ${hash}`);
    for (let b = 4; b >= 0; b--) {
      const on = (v >> b) & 1;
      if (even) { const mid = (w + e) / 2; if (on) w = mid; else e = mid; }
      else { const mid = (s + n) / 2; if (on) s = mid; else n = mid; }
      even = !even;
    }
  }
  return { s, w, n, e };
}

/** The size of a cell at `precision` in degrees: [lat span, lng span]. */
function cellSpan(precision: number): [number, number] {
  const bits = precision * 5;
  const lngBits = Math.ceil(bits / 2);
  const latBits = Math.floor(bits / 2);
  return [180 / 2 ** latBits, 360 / 2 ** lngBits];
}

/** Distance in km from `p` to the nearest point of `box` (0 inside). */
export function kmToBox(p: GeoPoint, box: CellBox): number {
  const lat = Math.min(Math.max(p.lat, box.s), box.n);
  const lng = Math.min(Math.max(p.lng, box.w), box.e);
  return haversineKm(p, { lat, lng });
}

/** A cell the circle touches and how far its nearest edge is from the centre. */
export interface CellNear {
  hash: string;
  km: number;
}

/**
 * Every cell at `precision` whose box comes within `radiusKm` of `center`,
 * nearest first (the cell holding the centre is first, at 0 km). Walks the
 * grid of the circle's bounding box, so the count is about the circle's area
 * over a cell's area. Does not wrap the antimeridian: a circle crossing it
 * gets the cells on the centre's side only, and the caller treats a short
 * answer as incomplete (a reader should ask another source then).
 */
export function cellsNear(center: GeoPoint, radiusKm: number, precision: number): CellNear[] {
  const [dLat, dLng] = cellSpan(precision);
  const latR = radiusKm / 111.2; // km per degree of latitude on the mean sphere (6371 km x pi / 180)
  const cos = Math.max(Math.cos((center.lat * Math.PI) / 180), 1e-6);
  const lngR = latR / cos;
  const out: CellNear[] = [];
  const lat0 = Math.max(-90, center.lat - latR), lat1 = Math.min(90, center.lat + latR);
  const lng0 = Math.max(-180, center.lng - lngR), lng1 = Math.min(180, center.lng + lngR);
  for (let lat = Math.floor(lat0 / dLat) * dLat + dLat / 2; lat < lat1 + dLat / 2; lat += dLat) {
    if (lat > 90) break;
    for (let lng = Math.floor(lng0 / dLng) * dLng + dLng / 2; lng < lng1 + dLng / 2; lng += dLng) {
      if (lng > 180) break;
      const hash = encodeGeohash({ lat, lng }, precision);
      const km = kmToBox(center, geohashBox(hash));
      if (km <= radiusKm) out.push({ hash, km });
    }
  }
  return out.sort((a, b) => a.km - b.km || (a.hash < b.hash ? -1 : 1));
}

/**
 * How many cells at `precision` a box touches, without listing them (so a
 * caller can refuse a box that spans a continent before it walks the grid).
 */
export function countCellsInBox(box: CellBox, precision: number): number {
  const [dLat, dLng] = cellSpan(precision);
  const rows = Math.floor(box.n / dLat) - Math.floor(box.s / dLat) + 1;
  const cols = Math.floor(box.e / dLng) - Math.floor(box.w / dLng) + 1;
  return Math.max(1, rows) * Math.max(1, cols);
}

/**
 * Every cell at `precision` whose box touches `box` (an extent in degrees).
 * Builder side of the large-element rule: a way or relation is registered in
 * each tile its bounding box reaches. Does not wrap the antimeridian: a box
 * with west > east is read as a line at its west edge.
 */
export function cellsInBox(box: CellBox, precision: number): string[] {
  const [dLat, dLng] = cellSpan(precision);
  const east = Math.max(box.e, box.w);
  const north = Math.max(box.n, box.s);
  const out: string[] = [];
  for (let lat = Math.floor(box.s / dLat) * dLat + dLat / 2; lat < north + dLat / 2 && lat <= 90; lat += dLat) {
    for (let lng = Math.floor(box.w / dLng) * dLng + dLng / 2; lng < east + dLng / 2 && lng <= 180; lng += dLng) {
      out.push(encodeGeohash({ lat, lng }, precision));
    }
  }
  return out;
}
