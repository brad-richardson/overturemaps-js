/**
 * GERS (Global Entity Reference System) lookup functionality
 *
 * Provides efficient lookup of Overture features by their GERS ID. The registry is
 * located via a binary-searched manifest and read with parquet-wasm; the feature
 * itself is read with hyparquet, pruning to the row groups covering the feature's
 * bounding box. Works in both browser and Node.js environments.
 */

import { findRowById, readFeatureByIdFromGeoParquet } from './geoparquet.js';
import { getStacCatalog, getLatestRelease } from './stac.js';
import type { BoundingBox, Feature, GersRegistryResult } from './types.js';

// UUID v4 format validation regex
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Validate that a string is a valid GERS ID (UUID format).
 * This prevents injection by ensuring only valid UUIDs are used in queries.
 */
function isValidGersId(id: string): boolean {
  return typeof id === 'string' && UUID_REGEX.test(id);
}

/**
 * Binary search through manifest tuples to find the file containing the given GERS ID.
 *
 * @param manifest - List of [filename, max_id] tuples, sorted by max_id
 * @param gersId - The GERS ID to search for (lowercase)
 * @returns Filename containing the ID, or null if not found
 */
function binarySearchManifest(manifest: [string, string][], gersId: string): string | null {
  let left = 0;
  let right = manifest.length - 1;

  while (left <= right) {
    const mid = Math.floor((left + right) / 2);
    const [filename, maxId] = manifest[mid];

    if (gersId <= maxId) {
      // Check if this is the first file where maxId >= gersId
      if (mid === 0 || manifest[mid - 1][1] < gersId) {
        return filename;
      } else {
        right = mid - 1;
      }
    } else {
      left = mid + 1;
    }
  }

  return null;
}

/**
 * Query the GERS registry to get metadata for a given GERS ID.
 *
 * Resolution is limited to feature types the Overture GERS registry indexes:
 * places, buildings, divisions, and transportation (segments, connectors). Valid
 * GERS IDs that are not in the registry — notably addresses and the base theme
 * (infrastructure, land, land use, land cover, water, bathymetry) — return null.
 *
 * @param gersId - The GERS ID to look up (UUID format)
 * @returns Registry result with filepath and bbox, or null if not in the registry
 */
export async function queryGersRegistry(gersId: string): Promise<GersRegistryResult | null> {
  if (!isValidGersId(gersId)) {
    throw new Error(`Invalid GERS ID format: ${gersId}. Expected UUID format.`);
  }

  const gersIdLower = gersId.toLowerCase();

  let catalog;
  let release;
  try {
    catalog = await getStacCatalog();
    release = await getLatestRelease();
  } catch (error) {
    throw new Error(
      `Failed to fetch STAC catalog: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }

  if (!catalog.registry) {
    throw new Error('Registry configuration not found in STAC catalog');
  }

  const { manifest } = catalog.registry;

  if (!manifest || manifest.length === 0) {
    throw new Error('Registry manifest is empty in STAC catalog');
  }

  // Use binary search to find the file containing this GERS ID
  const registryFile = binarySearchManifest(manifest, gersIdLower);

  if (!registryFile) {
    return null;
  }

  // Query the registry file for this GERS ID. Registry files are id-sorted, so
  // hyparquet prunes to the single row group that can contain the id.
  let row: Record<string, unknown> | null;
  try {
    row = await findRowById(`registry/${registryFile}`, gersIdLower, [
      'id',
      'path',
      'bbox',
      'version',
      'first_seen',
      'last_seen',
      'last_changed',
    ]);
  } catch (error) {
    throw new Error(
      `Failed to query GERS registry: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }

  if (!row) {
    return null;
  }

  const path = row.path as string | null;

  // If path is null, feature is not in current release
  if (path === null || path === undefined) {
    return null;
  }

  // Construct the bucket-relative filepath (relative to S3_BASE_URL), consistent
  // with the paths returned by the STAC bbox index.
  const releasePath = `release/${release}`;
  const fullPath = path.startsWith('/') ? `${releasePath}${path}` : `${releasePath}/${path}`;

  // Extract bbox if all values are available
  let bbox: BoundingBox | null = null;
  const rowBbox = row.bbox as { xmin?: number; ymin?: number; xmax?: number; ymax?: number } | null;
  if (
    rowBbox &&
    rowBbox.xmin != null &&
    rowBbox.ymin != null &&
    rowBbox.xmax != null &&
    rowBbox.ymax != null
  ) {
    bbox = {
      xmin: rowBbox.xmin,
      ymin: rowBbox.ymin,
      xmax: rowBbox.xmax,
      ymax: rowBbox.ymax,
    };
  }

  return {
    filepath: fullPath,
    bbox,
    version: (row.version as number) ?? undefined,
    firstSeen: (row.first_seen as string) ?? undefined,
    lastSeen: (row.last_seen as string) ?? undefined,
    lastChanged: (row.last_changed as string) ?? undefined,
  };
}

/**
 * Fetch a feature by its GERS ID.
 *
 * Resolution goes through the Overture GERS registry, so only registry-indexed
 * types resolve: places, buildings, divisions, and transportation (segments,
 * connectors). Valid GERS IDs that are not in the registry — notably addresses
 * and base-theme features (infrastructure, land, land use, land cover, water,
 * bathymetry) — return null. Those features can still be read positionally via
 * {@link readByBbox} / {@link readByBboxAll}.
 *
 * @param gersId - The GERS ID to look up (UUID format)
 * @param options - Optional configuration (registryResult to skip registry lookup)
 * @returns The GeoJSON Feature, or null if not found or not in the registry
 */
export async function getFeatureByGersId(
  gersId: string,
  options?: { registryResult?: GersRegistryResult }
): Promise<Feature | null> {
  if (!isValidGersId(gersId)) {
    throw new Error(`Invalid GERS ID format: ${gersId}. Expected UUID format.`);
  }

  const gersIdLower = gersId.toLowerCase();

  // Get registry result (use provided or fetch)
  const registryResult = options?.registryResult ?? (await queryGersRegistry(gersIdLower));

  if (!registryResult) {
    return null;
  }

  // Read the feature with hyparquet, pruning row groups to the feature's known
  // bounding box (from the registry) so large files are read efficiently.
  try {
    return await readFeatureByIdFromGeoParquet(
      registryResult.filepath,
      gersIdLower,
      registryResult.bbox ?? undefined
    );
  } catch (error) {
    throw new Error(
      `Failed to fetch feature: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
}

/**
 * Close any resources held by the library.
 *
 * Retained for backwards compatibility. Reads are now stateless (hyparquet over
 * HTTP range requests), so there is nothing to close; this is a no-op.
 */
export async function closeDb(): Promise<void> {
  // No persistent resources to release.
}
