// Downloads Geofabrik regional extracts and their boundary polygons for a
// place index build. Network only, the
// build (build.mts) deletes the extracts when done. For a
// continental list prefer `build.mts --fetch`, which holds one extract at a time.
//
//   npx tsx scripts/fetch-extracts.mts <work dir> <geofabrik path>...
//   e.g. <geofabrik path> = europe/switzerland  (the path of
//   https://download.geofabrik.de/<path>-latest.osm.pbf and <path>.poly)

import { fetchExtract } from "./fetch-lib.mjs";

const [workDir, ...paths] = process.argv.slice(2);
if (!workDir || !paths.length) throw new Error("usage: fetch-extracts.mts <work dir> <geofabrik path>...");
for (const path of paths) await fetchExtract(workDir, path);
