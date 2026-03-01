/**
 * GeoParquet reading with bbox predicate pushdown via geoarrow-wasm
 *
 * Uses @geoarrow/geoarrow-wasm for efficient spatial filtering at the parquet
 * level — row group pruning skips entire row groups whose spatial extent
 * doesn't intersect the query bbox, and row-level filtering removes individual
 * rows within matching row groups.
 */

import type { BoundingBox, Feature } from './types.js';
import { S3_BASE_URL } from './constants.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GeoArrowModule = any;

/**
 * Bbox paths for Overture Maps parquet files.
 * The bbox is stored as a struct with xmin/ymin/xmax/ymax fields.
 */
const BBOX_PATHS = {
  xmin: ['bbox', 'xmin'],
  ymin: ['bbox', 'ymin'],
  xmax: ['bbox', 'xmax'],
  ymax: ['bbox', 'ymax'],
};

/**
 * Cached module promise (prevents race conditions on concurrent calls)
 */
let modulePromise: Promise<GeoArrowModule> | null = null;

/**
 * Load the geoarrow-wasm module for the current environment.
 *
 * - Node.js: uses the `node` target (synchronous WASM init from filesystem)
 * - Browser: uses the `esm` target (async WASM init via fetch)
 */
async function loadModule(): Promise<GeoArrowModule> {
  if (typeof process !== 'undefined' && process.versions?.node) {
    return await import('@geoarrow/geoarrow-wasm/node/index.js');
  } else {
    const mod = await import('@geoarrow/geoarrow-wasm/esm/index.js');
    await mod.default();
    return mod;
  }
}

/**
 * Get the initialized geoarrow-wasm module.
 */
async function getModule(): Promise<GeoArrowModule> {
  if (!modulePromise) {
    modulePromise = loadModule();
  }
  return modulePromise;
}

/**
 * GeoJSON FeatureCollection as returned by writeGeoJSON
 */
interface GeoJSONFeatureCollection {
  type: 'FeatureCollection';
  features: Feature[];
}

/**
 * Read features from a GeoParquet file with bbox predicate pushdown.
 *
 * Uses geoarrow-wasm's ParquetFile which:
 * 1. Reads parquet footer metadata via HTTP range request
 * 2. Prunes row groups whose bbox stats don't intersect the query
 * 3. Applies row-level bbox filtering during decode
 * 4. Returns only matching features
 *
 * @param filePath - Path to the parquet file (relative to S3 bucket)
 * @param bbox - Bounding box to filter features
 * @param limit - Optional limit on number of features to return
 * @returns Array of GeoJSON features within the bounding box
 */
export async function readFeaturesFromFile(
  filePath: string,
  bbox: BoundingBox,
  limit?: number
): Promise<Feature[]> {
  const mod = await getModule();

  const url = `${S3_BASE_URL}/${filePath}`;
  const file = await new mod.ParquetFile(url);

  const readOptions: Record<string, unknown> = {
    bbox: [bbox.xmin, bbox.ymin, bbox.xmax, bbox.ymax],
    bboxPaths: BBOX_PATHS,
  };
  if (limit !== undefined) {
    readOptions.limit = limit;
  }

  const table = await file.read(readOptions);

  if (table.numBatches === 0) {
    return [];
  }

  // Convert WASM table to GeoJSON via geoarrow-wasm's writeGeoJSON
  const geojsonBytes = mod.writeGeoJSON(table);
  const geojsonStr = new TextDecoder().decode(geojsonBytes);
  const fc = JSON.parse(geojsonStr) as GeoJSONFeatureCollection;

  // writeGeoJSON puts id and bbox in properties — lift them to the Feature level
  return fc.features.map((f) => {
    const props = { ...f.properties } as Record<string, unknown>;

    const feature: Feature = {
      type: 'Feature',
      geometry: f.geometry,
      properties: props,
    };

    // Lift id from properties to Feature.id
    if (props.id != null) {
      feature.id = props.id as string;
      delete props.id;
    }

    // Lift bbox from properties to Feature.bbox
    const rowBbox = props.bbox as
      | { xmin?: number; ymin?: number; xmax?: number; ymax?: number }
      | undefined;
    if (
      rowBbox &&
      rowBbox.xmin != null &&
      rowBbox.ymin != null &&
      rowBbox.xmax != null &&
      rowBbox.ymax != null
    ) {
      feature.bbox = [rowBbox.xmin, rowBbox.ymin, rowBbox.xmax, rowBbox.ymax];
    }
    delete props.bbox;

    return feature;
  });
}
