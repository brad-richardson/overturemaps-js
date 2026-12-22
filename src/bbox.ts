/**
 * Bounding box-based data retrieval for Overture Maps
 *
 * Allows fetching features by type within a geographic bounding box. STAC is used
 * to discover which data files intersect the query, from its small `collections.parquet`
 * index, and matching features are read from those files, pruning to only the row groups
 * whose spatial extent overlaps the bounding box.
 */

import { readFeaturesFromGeoParquet } from './geoparquet.js';
import { OvertureHttpError, type RequestOptions, withContext } from './http.js';
import {
  getAvailableReleases,
  getLatestRelease,
  getReleaseFiles,
  type ReleaseFile,
} from './stac.js';
import type { BoundingBox, Feature, OvertureType } from './types.js';

/**
 * Options for readByBbox
 */
export interface ReadByBboxOptions extends RequestOptions {
  /** Maximum number of features to return. If not specified, all features are returned. */
  limit?: number;
  /**
   * Release to read, such as "2026-12-16.0". The latest if not specified. See
   * {@link getAvailableReleases} for the ones that Overture still serves.
   */
  release?: string;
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
 * @param options - Optional cancellation signal
 * @returns List of S3 file paths that intersect with the bbox
 * @throws Error if the release does not exist or does not have the type
 */
export async function getFilesFromStac(
  overtureType: OvertureType,
  bbox: BoundingBox,
  release: string,
  options: RequestOptions = {}
): Promise<string[]> {
  let files: ReleaseFile[];
  try {
    files = await getReleaseFiles(release, options);
  } catch (error) {
    if (error instanceof OvertureHttpError && error.status === 404) {
      const [releases] = await getAvailableReleases(options);
      throw new Error(
        `Overture release "${release}" was not found. Available: ${releases.join(', ')}`,
        { cause: error }
      );
    }
    throw withContext('Failed to fetch STAC collections index', error, options.signal);
  }

  const ofType = files.filter((file) => file.type === overtureType);
  if (ofType.length === 0) {
    const types = [...new Set(files.map((file) => file.type))].sort();
    throw new Error(
      `Overture release "${release}" has no type "${overtureType}". It has: ${types.join(', ')}`
    );
  }
  return ofType.filter((file) => bboxIntersects(bbox, file.bbox)).map((file) => file.path);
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
 * @param options - Optional limit, release and cancellation signal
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
  const { limit, signal } = options;

  // Validate bbox order. This also rejects missing and NaN values.
  if (!(bbox.xmin < bbox.xmax && bbox.ymin < bbox.ymax)) {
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

  if (limit !== undefined && limit <= 0) {
    return;
  }

  let release = options.release;
  if (release === undefined) {
    try {
      release = await getLatestRelease({ signal });
    } catch (error) {
      throw withContext('Failed to get latest release', error, signal);
    }
  }

  // Use STAC index to find files that intersect with bbox
  const filePaths = await getFilesFromStac(overtureType, bbox, release, { signal });

  if (filePaths.length === 0) {
    return; // No intersecting files found
  }

  // Read features from each file, pruning to intersecting row groups via hyparquet.
  let count = 0;
  for (const filePath of filePaths) {
    // Calculate remaining limit for this file
    const remainingLimit = limit !== undefined ? limit - count : undefined;

    const features = readFeaturesFromGeoParquet(filePath, bbox, { limit: remainingLimit, signal });
    try {
      for await (const feature of features) {
        yield feature;
        count++;
      }
    } catch (error) {
      throw withContext(`Failed to read ${filePath}`, error, signal);
    }
    if (limit !== undefined && count >= limit) {
      return;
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
 * @param options - Optional limit, release and cancellation signal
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
