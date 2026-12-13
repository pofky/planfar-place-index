// The large-element rule of the place index, builder side: which tiles a way
// or relation is registered in, and whether it keeps its bounding box.
// Overpass's `around` finds a lake or a salt flat whose edge is in the circle;
// an index that files it under its centre alone does not. The read side is
// a reader's distance to a box. Pure: the builder and the tests share it.

import { cellsInBox, countCellsInBox, encodeGeohash } from "./geohash";
import type { ElementBounds } from "./tile-codec";

/** A way or relation wider than this (km, the longer side of its bounding
 *  box) keeps its box and is registered in every tile the box touches. A
 *  judgement: below it the box's nearest point is within 1 km of the centre's
 *  distance, inside the noise of a mapped outline, and a record stays one point
 *  (the box costs four numbers). The measured count per build is the
 *  manifest's `bigElements`. */
export const BIG_EXTENT_KM = 2;

/** The most tiles one element is registered in. A judgement from the layers'
 *  tile sizes (layers.ts): 64 attraction tiles (about 39 x 20 km each) cover
 *  250 x 160 km, and an element wider than that is a region, not a place; it
 *  stays a point at its centre and the manifest counts it (`oversizeElements`). */
export const MAX_ELEMENT_TILES = 64;

/** Kilometres per degree of latitude (6371 km x pi / 180, as geohash.ts). */
const KM_PER_DEG = 111.2;

/** The longer side of a box in km (longitude scaled at the box's middle latitude). */
export function extentSideKm(b: ElementBounds): number {
  const cos = Math.cos((((b.minlat + b.maxlat) / 2) * Math.PI) / 180);
  return Math.max((b.maxlat - b.minlat) * KM_PER_DEG, (b.maxlon - b.minlon) * KM_PER_DEG * cos);
}

export interface Registration {
  /** The tiles the element is filed under (always at least its centre's). */
  cells: string[];
  /** Whether the record carries its box. */
  withBox: boolean;
  /** Big, but its box touches more than MAX_ELEMENT_TILES tiles. */
  oversize: boolean;
}

/** Where an element goes. A node, or a way or relation no wider than
 *  BIG_EXTENT_KM, goes in its centre's tile; a bigger one in every tile its
 *  box touches. `box` is the element's bounding box, `centre` the centre of it. */
export function registerElement(type: "node" | "way" | "relation", box: ElementBounds, centre: { lat: number; lng: number }, precision: number): Registration {
  const home = [encodeGeohash(centre, precision)];
  if (type === "node" || extentSideKm(box) <= BIG_EXTENT_KM) return { cells: home, withBox: false, oversize: false };
  const edge = { s: box.minlat, w: box.minlon, n: box.maxlat, e: box.maxlon };
  if (countCellsInBox(edge, precision) > MAX_ELEMENT_TILES) return { cells: home, withBox: false, oversize: true };
  return { cells: [...new Set(cellsInBox(edge, precision))], withBox: true, oversize: false };
}
