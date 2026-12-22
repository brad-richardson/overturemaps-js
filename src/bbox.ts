/**
 * Bounding box-based data retrieval for Overture Maps
 *
 * Allows fetching features by type within a geographic bounding box. STAC is used
 * to discover which data files intersect the query (their small `collections.parquet`
 * index is read with parquet-wasm), and matching features are read from those files
 * with hyparquet, which prunes to only the row groups whose spatial extent overlaps
 * the bounding box.
 */

import { STAC_BASE_URL } from './constants.js';
import { readFeaturesFromGeoParquet } from './geoparquet.js';
import { readParquetFromUrl } from './parquet.js';
import { getLatestRelease } from './stac.js';
import type { BoundingBox, Feature, OvertureType } from './types.js';

/**
 * Asset entry in the STAC collections.parquet.
 *
 * As of the 2025+ STAC catalog schema, each cloud provider is a single asset
 * whose `href` is the HTTPS URL, with the S3 URL nested under
 * `alternate.s3.href`. (Older releases used flat `aws-https`/`aws-s3` keys.)
 */
interface StacAsset {
  href?: string;
  type?: string;
  alternate?: {
    s3?: { href?: string };
    [key: string]: { href?: string } | undefined;
  };
}

/**
 * STAC collection item structure from collections.parquet
 */
interface StacCollectionItem {
  collection: string;
  type: string;
  bbox: {
    xmin: number;
    ymin: number;
    xmax: number;
    ymax: number;
  };
  assets: {
    aws?: StacAsset;
    azure?: StacAsset;
    [key: string]: StacAsset | undefined;
  };
}

/**
 * Options for readByBbox
 */
export interface ReadByBboxOptions {
  /** Maximum number of features to return. If not specified, all features are returned. */
  limit?: number;
}

/**
 * Get the collections.parquet URL for a release
 */
function getCollectionsParquetUrl(release: string): string {
  return `${STAC_BASE_URL}/${release}/collections.parquet`;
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
 * This is an advanced/low-level function that queries the STAC collections.parquet
 * index to find data files whose spatial extent overlaps with the provided bounding box.
 * Most users should use {@link readByBbox} or {@link readByBboxAll} instead.
 *
 * @param overtureType - The Overture feature type
 * @param bbox - Bounding box to filter by
 * @param release - Release version string (e.g., "2024-12-18.0")
 * @returns List of S3 file paths that intersect with the bbox
 */
export async function getFilesFromStac(
  overtureType: OvertureType,
  bbox: BoundingBox,
  release: string
): Promise<string[]> {
  const collectionsUrl = getCollectionsParquetUrl(release);

  let rows: Record<string, unknown>[];
  try {
    rows = await readParquetFromUrl(collectionsUrl);
  } catch (error) {
    throw new Error(
      `Failed to fetch STAC collections index: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }

  // Filter by type and bbox intersection
  const intersectingFiles: string[] = [];

  for (const row of rows as unknown as StacCollectionItem[]) {
    // Check if this is a Feature item for our collection type
    if (row.collection !== overtureType || row.type !== 'Feature') {
      continue;
    }

    // Check bbox intersection
    if (
      row.bbox &&
      bboxIntersects(bbox, {
        xmin: row.bbox.xmin,
        ymin: row.bbox.ymin,
        xmax: row.bbox.xmax,
        ymax: row.bbox.ymax,
      })
    ) {
      // Extract path from the AWS asset. The current STAC schema exposes the
      // HTTPS URL as `assets.aws.href` and the S3 URL as
      // `assets.aws.alternate.s3.href`; fall back to the S3 URL if needed.
      const awsAsset = row.assets?.aws;
      const href = awsAsset?.href || awsAsset?.alternate?.s3?.href;
      if (href) {
        // Convert URL to relative path
        const path = href
          .replace('https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/', '')
          .replace('s3://overturemaps-us-west-2/', '');
        intersectingFiles.push(path);
      }
    }
  }

  return intersectingFiles;
}

/**
 * Read Overture features by type within a bounding box.
 *
 * This function discovers relevant parquet files using the STAC index, then reads
 * matching features from each file with hyparquet, pruning to only the row groups
 * whose spatial extent intersects the bounding box.
 *
 * Note: This function uses fail-fast error handling. If reading any file fails,
 * the entire operation stops and throws an error. Partial results are not returned.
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
      `Failed to get latest release: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }

  // Use STAC index to find files that intersect with bbox
  const filePaths = await getFilesFromStac(overtureType, bbox, release);

  if (filePaths.length === 0) {
    return; // No intersecting files found
  }

  // Read features from each file, pruning to intersecting row groups via hyparquet.
  let count = 0;
  for (const filePath of filePaths) {
    // Calculate remaining limit for this file
    const remainingLimit = limit !== undefined ? limit - count : undefined;

    for await (const feature of readFeaturesFromGeoParquet(filePath, bbox, remainingLimit)) {
      yield feature;
      count++;
      if (limit !== undefined && count >= limit) {
        return; // Reached limit
      }
    }
  }
}

/**
 * Read all Overture features by type within a bounding box.
 *
 * This is a convenience function that collects all features from the
 * async generator into an array.
 *
 * Note: This function uses fail-fast error handling. If reading any file fails,
 * the entire operation stops and throws an error. Partial results are not returned.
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
