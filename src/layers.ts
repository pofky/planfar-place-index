// Which places categories the index serves, and each one's tiling. One list
// for the builder and for any reader of the build.

/** How a layer is cut: tiles are geohash cells of `precision` characters and a
 *  shard packs the tiles of one parent cell of `shardPrecision` characters. */
export interface LayerTiling {
  layer: string;
  precision: number;
  shardPrecision: number;
}

/** The object key a shard is stored under. The build is in the key, so a new
 *  build never meets an old build's bytes. */
export function shardKey(build: string, layer: string, shardCell: string): string {
  return `place-index/${build}/${layer}/${shardCell}.pfi`;
}

/** The layer each category reads: food at geohash 5, one shard per geohash 3,
 *  then the sights layers.
 *
 *  The sights layers are tiled coarser than food because their circles are
 *  wide and a reader should touch at most about 40 tiles per lookup: a geohash
 *  3 cell is about 156 km square, so a 100 km circle touches 4 to 9 tiles and a
 *  200 km one about 25; a geohash 4 cell is about 39 by 20 km, so a ring of 60
 *  km touches about 30. Each shard packs the cells of one parent cell one level
 *  up (32 tiles at most). */
export const INDEX_LAYER_OF: Readonly<Record<string, LayerTiling>> = {
  restaurant: { layer: "food", precision: 5, shardPrecision: 3 },
  attraction: { layer: "attraction", precision: 4, shardPrecision: 3 },
  landmark: { layer: "landmark", precision: 3, shardPrecision: 2 },
};
