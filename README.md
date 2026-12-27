# planfar-place-index

The method for rebuilding the place index that serves places in PlanFar trip plans (planfar.co.uk). The index is a derived database of OpenStreetMap data. This repository is the "method of making" the derived database, published so that anyone who receives a plan can rebuild the index (Open Database License 1.0, section 4.6 ii).

## Source and licence

- Data: OpenStreetMap contributors, https://www.openstreetmap.org/copyright. The extracts are the regional files from Geofabrik, https://download.geofabrik.de/ (no changes by Geofabrik beyond their cut by region). The index built from them is a derived database and is available under the Open Database License 1.0, https://opendatacommons.org/licenses/odbl/1-0/.
- Land outlines used to decide which map cells need an extract: Natural Earth "Land", 10m, public domain, https://www.naturalearthdata.com/.
- Code in this repository (scripts/ and src/): MIT, see LICENSE. The licence of the data is not changed by the code licence.

The index keeps named OSM objects only, with their OSM id, position and the tags the planner reads (src/tile-codec.ts, RECORD_TAGS). It contains no other data.

## What is kept

Three layers, each a list of tag tests (src/filters.ts):

- food: nodes tagged amenity=restaurant or amenity=cafe.
- attraction: the clauses of CATEGORY_QUERY.attraction (nodes, ways and relations).
- landmark: the clauses of CATEGORY_QUERY.landmark.

An element needs a name (name, name:en or int_name). A way or relation sits at the centre of its bounding box. One wider than 2 km also keeps its box and is filed in every tile the box touches (src/extent.ts). Tiles are geohash cells (food 5 characters, attraction 4, landmark 3), packed into one shard per parent cell (src/layers.ts, src/tile-codec.ts).

## Rebuild

Needs Node 22 or later, the `osmium` command line tool (osmium-tool, https://osmcode.org/osmium-tool/) and about 10 GB of free disk. One extract is held at a time (the largest, France, is about 5 GB).

```
npm install
mkdir -p work/ref
curl -L -o work/ref/ne_10m_land.geojson https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_land.geojson
npx tsx scripts/build.mts work --fetch regions.json
```

This downloads each extract in regions.json from Geofabrik just before it is read, deletes it afterwards, and writes `work/out/<build id>/manifest.json` and one file per shard at `work/out/<build id>/place-index/<build id>/<layer>/<cell>.pfi`. The build id is a hash of the content, so it changes when Geofabrik's extracts change (they are updated daily).

Other forms:

```
npx tsx scripts/fetch-extracts.mts work europe/switzerland      # download extracts only
npx tsx scripts/build.mts work                                   # build from extracts already in work/extracts
npx tsx scripts/build.mts work --keep-spool --fetch regions.json # keep the spool to pack again
npx tsx scripts/build.mts work --from-spool                      # pack again without a download
npx tsx scripts/build.mts work --add --fetch regions.json        # read only regions the spool lacks
```

`npm run typecheck` checks the types. A rebuild today will not match the live build byte for byte, because the extracts have moved on. To reproduce a live build exactly, use the Geofabrik extract of the date listed in its manifest if Geofabrik still offers it, or open an issue on this repository.

## Road times

PlanFar says how long the drive between two towns takes. The times are worked out ahead with the OSRM router over OpenStreetMap roads, and kept as a second derived database of OpenStreetMap data under the same licence, the Open Database License 1.0. Its method of making is in road/.

- Areas: road/roads.json lists the Geofabrik extracts routed together. A drive that leaves its area is missing or longer than it should be.
- Towns: road/towns.json, 242,591 points chosen from GeoNames (https://www.geonames.org, CC BY 4.0, https://creativecommons.org/licenses/by/4.0/): the better known places people live in, thinned so that none is within 3 km of another.
- Roads: motorway to tertiary with their links, and turn restrictions. No ferries and no car-carrying trains.
- Pairs: every two towns of an area up to 400 km apart in a straight line. A town with none of those roads within 3 km is listed with no drives.
- Router: ghcr.io/project-osrm/osrm-backend:v5.27.1 with its own car profile, so no live traffic. Minutes are kept in steps of five.

Needs a Linux host with Docker, about 9 GB of free memory for the largest area and 20 GB of free disk beyond its download.

```
npm install
npx tsx road/build.mts areas work     # one area after another, a finished one is skipped
npx tsx road/build.mts pack work      # writes work/out/<build id>/
```

builds/20261225-2f7c984a.json is the manifest: the 135 source extracts with their dates (2026-12-25 to 2026-12-27), the rules above, and the SHA-256 of each of its 3,314 shard files. It holds 90,062,853 pairs in 463,261,854 bytes. road/road-codec.ts reads and writes the files.

## Short-lived answer cache

Besides the index, PlanFar keeps copies of answers it gets from the public Overpass API (https://overpass-api.de), which serves OpenStreetMap data. Each copy is one answer to one question, stored under that question. A copy is fresh for the time given below; after that it is asked again, and the older copy is served only while Overpass does not answer. Treated as a derived database of OpenStreetMap data under the same licence, the Open Database License 1.0. Its method of making:

- Places around a trip stop: for each layer, every clause of src/filters.ts asked with `(around:<radius>,<lat>,<lng>)`, then `out center <limit>`. Kept 14 days, or 30 days for a named place looked up by name near a point (coordinates rounded to two decimal places).
- Rides near a summit or a stop: aerialway stations and lifts, funicular and rack railways (stations and ways), ferry terminals and ferry routes, within a radius; and tourism=viewpoint nodes near a summit. Kept 14 days.
- An airport by its IATA code: `nwr["aeroway"="aerodrome"]["iata"="<code>"]`. Kept 60 days.
- Whether a point is on an island: the areas with place=island or place=islet that contain it. Kept 60 days.
- Whether two stops share a train or ferry line: route relations with route=train, high_speed or ferry that serve stop positions near both. Kept 60 days.
- Open sea between two stops: for sample points on the straight line, whether each sits inside a country boundary (boundary=administrative, admin_level=2). Kept 60 days.

An empty answer for places around a stop is fresh for 15 minutes only. Ask the same questions of any Overpass instance to rebuild the cache.

## Live build

builds/20261211-d1a4e352.json is the manifest of the build in use: build id, format version, build time, the 67 source extracts (URL, Last-Modified, size, objects kept) and per-layer statistics. builds/20261211-d1a4e352.shards.sha256 holds the SHA-256 of each of its 15,468 shard files.

- Format version 2, built 2026-12-12 (UTC).
- 67 regions. Extract dates (Last-Modified): 2026-12-11 to 2026-12-12. Each region's exact date is in the manifest.
- Records: food 729,383, attraction 625,368, landmark 80,984. Shards 15,468, 74,213,406 bytes.

Each new build that goes live gets its manifest added here.

## Layout

```
regions.json           the extracts the build reads
scripts/build.mts      the builder
scripts/poly.mts       Geofabrik .poly boundary parsing and cell coverage
scripts/land.mts       Natural Earth land test
scripts/fetch-lib.mts  extract download
scripts/fetch-extracts.mts
road/                  the road-time builder, its areas, towns and codec
src/                   geohash, tag filters, clauses, tile and shard codec
builds/                manifests of live builds
```
