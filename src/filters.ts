// What the index keeps, as data: the OpenStreetMap tag tests of each layer.
// The attraction and landmark layers read CATEGORY_QUERY with clauses.ts; the
// food layer reads NODE_TAGS.restaurant. The text is in Overpass QL clause
// form, so the same tag tests can be run against the Overpass API to check an
// answer from the index.

/** One OSM key and the values of it a layer asks for. */
export type NodeTag = readonly [key: string, values: readonly string[]];

/** The layers that are points with a tag. */
export const NODE_TAGS = {
  restaurant: [["amenity", ["restaurant", "cafe"]]],
} as const satisfies Record<string, readonly NodeTag[]>;

/** Overpass clauses for a list of node tags: `node["k"~"a|b"]` for several
 *  values, `node["k"="a"]` for one. */
function overpassNodeFilters(tags: readonly NodeTag[]): string {
  return tags
    .map(([key, values]) =>
      values.length === 1 ? `node["${key}"="${values[0]}"]` : `node["${key}"~"${values.join("|")}"]`,
    )
    .join(";");
}

export const CATEGORY_QUERY: Record<string, string> = {
  // Things to see, things that are old, and places to be outside in.
  attraction:
    'node["tourism"~"attraction|viewpoint|zoo|theme_park|aquarium|museum|gallery"];' +
    'node["historic"~"castle|fort|monument|ruins|archaeological_site|tower|palace|temple"];' +
    'way["historic"~"castle|fort|archaeological_site"];' +
    'way["leisure"~"park|garden|nature_reserve"];' +
    // Markets, theatres, hot springs and concert halls. Ways as well as nodes:
    // such a place is a building, and OSM maps a building as a way far more
    // often than as a point.
    'node["amenity"~"marketplace|theatre|arts_centre|public_bath"];' +
    'way["amenity"~"marketplace|theatre|arts_centre|public_bath"];' +
    'node["natural"~"waterfall|hot_spring"];' +
    // OSM maps a waterfall as `waterway=waterfall` far more often than as
    // `natural=waterfall`. Named only, as every place here must be to be kept.
    'node["waterway"="waterfall"]["name"];' +
    'way["natural"="beach"];' +
    // A shrine or a great mosque is filed under `amenity`. Gated on `wikidata`,
    // because without the gate this clause is every parish church.
    'node["amenity"="place_of_worship"]["wikidata"];' +
    'way["amenity"="place_of_worship"]["wikidata"];' +
    // Parks, lakes and beaches as places in their own right, geysers and
    // waterfalls as nodes. Each is gated on an article: without the gate this
    // clause is every pond and every sandbank in the radius.
    'rel["boundary"="national_park"]["wikipedia"];' +
    'way["boundary"="national_park"]["wikipedia"];' +
    'way["natural"="water"]["water"="lake"]["wikipedia"];' +
    'rel["natural"="water"]["water"="lake"]["wikipedia"];' +
    'node["natural"="beach"]["wikipedia"];' +
    // A museum is a building or a relation far more often than a point. Gated
    // on a Wikidata item and opening hours: without the gate this is every
    // shop in the radius.
    'way["tourism"~"attraction|museum|gallery|zoo|theme_park|aquarium"]["wikidata"]["opening_hours"];' +
    'rel["tourism"~"attraction|museum|gallery|zoo|theme_park|aquarium"]["wikidata"]["opening_hours"];' +
    'way["historic"~"castle|fort|palace|monument|archaeological_site"]["wikidata"]["opening_hours"];' +
    'rel["historic"~"castle|fort|palace|monument|archaeological_site"]["wikidata"]["opening_hours"];' +
    'node["natural"="geyser"]',
  // The great sights of a nature-led stop, kept for a wide radius. Gated on an
  // article or an item: without the gate this clause is every picnic site in
  // the radius. `natural` is the list of features a person goes to see, not
  // every value of the key (not trees, scrub or grassland).
  landmark:
    'nwr["tourism"~"attraction|viewpoint"]["wikidata"];' +
    'nwr["tourism"~"attraction|viewpoint"]["wikipedia"];' +
    'nwr["natural"~"peak|rock|volcano|cliff|gorge|valley|cave_entrance|hot_spring|geyser|glacier|arch|ridge"]["wikidata"];' +
    'nwr["natural"~"peak|rock|volcano|cliff|gorge|valley|cave_entrance|hot_spring|geyser|glacier|arch|ridge"]["wikipedia"]',
  restaurant: overpassNodeFilters(NODE_TAGS.restaurant),
};
