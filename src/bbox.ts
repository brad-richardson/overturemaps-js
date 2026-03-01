/**
 * Bounding box-based data retrieval for Overture Maps
 *
 * Uses geoarrow-wasm for efficient GeoParquet reads with bbox predicate
 * pushdown — row group pruning and row-level filtering happen at the
 * parquet reader level, avoiding full file scans.
 *
 * File discovery uses the STAC manifest.geojson index.
 */

import { STAC_BASE_URL } from './constants.js';
import { readFeaturesFromFile } from './parquet.js';
import { getLatestRelease } from './stac.js';
import type { BoundingBox, Feature, OvertureType } from './types.js';

/**
 * Manifest feature from manifest.geojson
 */
interface ManifestFeature {
  type: 'Feature';
  bbox: [number, number, number, number];
  properties: {
    ovt_type: string;
    rel_path: string;
  };
  geometry: { type: string; coordinates: unknown };
}

/**
 * Options for readByBbox
 */
export interface ReadByBboxOptions {
  /** Maximum number of features to return. If not specified, all features are returned. */
  limit?: number;
}

/**
 * Cached manifest data per release
 */
let cachedManifest: { release: string; features: ManifestFeature[] } | null = null;

/**
 * Fetch the STAC manifest.geojson for a release.
 * Cached to avoid redundant fetches.
 */
async function fetchManifest(release: string): Promise<ManifestFeature[]> {
  if (cachedManifest && cachedManifest.release === release) {
    return cachedManifest.features;
  }

  const url = `${STAC_BASE_URL}/${release}/manifest.geojson`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `Failed to fetch STAC manifest: ${response.status} ${response.statusText}`
    );
  }

  const data = (await response.json()) as { type: string; features: ManifestFeature[] };
  cachedManifest = { release, features: data.features };
  return data.features;
}

/**
 * Check if two bounding boxes intersect
 */
function bboxIntersects(a: BoundingBox, b: BoundingBox): boolean {
  return a.xmin < b.xmax && a.xmax > b.xmin && a.ymin < b.ymax && a.ymax > b.ymin;
}

/**
 * Get files from STAC that intersect with the given bounding box.
 *
 * Queries the STAC manifest.geojson index to find data files whose spatial
 * extent overlaps with the provided bounding box.
 *
 * @param overtureType - The Overture feature type
 * @param bbox - Bounding box to filter by
 * @param release - Release version string (e.g., "2024-12-18.0")
 * @returns List of relative file paths that intersect with the bbox
 */
export async function getFilesFromStac(
  overtureType: OvertureType,
  bbox: BoundingBox,
  release: string
): Promise<string[]> {
  let features: ManifestFeature[];
  try {
    features = await fetchManifest(release);
  } catch (error) {
    throw new Error(
      `Failed to fetch STAC manifest: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const intersectingFiles: string[] = [];

  for (const feature of features) {
    if (feature.properties.ovt_type !== overtureType) {
      continue;
    }

    const [xmin, ymin, xmax, ymax] = feature.bbox;
    if (bboxIntersects(bbox, { xmin, ymin, xmax, ymax })) {
      intersectingFiles.push(feature.properties.rel_path);
    }
  }

  return intersectingFiles;
}

/**
 * Read Overture features by type within a bounding box.
 *
 * Discovers relevant parquet files using the STAC manifest, then reads
 * each file with bbox predicate pushdown via geoarrow-wasm. Only row groups
 * whose spatial extent intersects the query bbox are fetched over HTTP.
 *
 * @param overtureType - The Overture feature type to query
 * @param bbox - Geographic bounding box to filter by
 * @param options - Optional configuration including limit
 * @returns Async generator yielding features within the bounding box
 * @throws Error if the release cannot be fetched, STAC index fails, or any file read fails
 *
 * @example
 * ```typescript
 * const bbox = { xmin: -122.5, ymin: 37.7, xmax: -122.3, ymax: 37.9 };
 *
 * for await (const feature of readByBbox('place', bbox)) {
 *   console.log(feature.properties.names);
 * }
 *
 * // Limit results to first 100 features
 * for await (const feature of readByBbox('place', bbox, { limit: 100 })) {
 *   console.log(feature.properties.names);
 * }
 *
 * // Or collect all features into an array
 * const features = await Array.fromAsync(readByBbox('building', bbox));
 * ```
 */
export async function* readByBbox(
  overtureType: OvertureType,
  bbox: BoundingBox,
  options: ReadByBboxOptions = {}
): AsyncGenerator<Feature, void, unknown> {
  const { limit } = options;

  // Validate bbox order
  if (bbox.xmin >= bbox.xmax || bbox.ymin >= bbox.ymax) {
    throw new Error(
      'Invalid bounding box: xmin must be less than xmax, ymin must be less than ymax'
    );
  }

  // Validate geographic range
  if (bbox.xmin < -180 || bbox.xmax > 180 || bbox.ymin < -90 || bbox.ymax > 90) {
    throw new Error(
      'Bounding box coordinates out of valid geographic range (longitude: -180 to 180, latitude: -90 to 90)'
    );
  }

  // Get the latest release
  let release: string;
  try {
    release = await getLatestRelease();
  } catch (error) {
    throw new Error(
      `Failed to get latest release: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  // Use STAC manifest to find files that intersect with bbox
  const filePaths = await getFilesFromStac(overtureType, bbox, release);

  if (filePaths.length === 0) {
    return;
  }

  // Read features from each file with bbox pushdown
  let count = 0;
  for (const filePath of filePaths) {
    const remainingLimit = limit !== undefined ? limit - count : undefined;

    const features = await readFeaturesFromFile(filePath, bbox, remainingLimit);

    for (const feature of features) {
      yield feature;
      count++;
      if (limit !== undefined && count >= limit) {
        return;
      }
    }
  }
}

/**
 * Read all Overture features by type within a bounding box.
 *
 * Convenience function that collects all features into an array.
 *
 * @param overtureType - The Overture feature type to query
 * @param bbox - Geographic bounding box to filter by
 * @param options - Optional configuration including limit
 * @returns Promise resolving to array of features within the bounding box
 * @throws Error if the release cannot be fetched, STAC index fails, or any file read fails
 *
 * @example
 * ```typescript
 * const bbox = { xmin: -122.5, ymin: 37.7, xmax: -122.3, ymax: 37.9 };
 * const places = await readByBboxAll('place', bbox);
 * console.log(`Found ${places.length} places`);
 *
 * // Limit to first 50 features
 * const limitedPlaces = await readByBboxAll('place', bbox, { limit: 50 });
 * ```
 */
export async function readByBboxAll(
  overtureType: OvertureType,
  bbox: BoundingBox,
  options: ReadByBboxOptions = {}
): Promise<Feature[]> {
  const features: Feature[] = [];
  for await (const feature of readByBbox(overtureType, bbox, options)) {
    features.push(feature);
  }
  return features;
}
