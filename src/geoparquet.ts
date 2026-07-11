/**
 * GeoParquet reading with bbox row-group pruning via hyparquet.
 *
 * parquet-wasm has no spatial predicate pushdown — it streams every row group and
 * filters in JS, which is slow and unstable on large single-file types (e.g.
 * `address`, a 600+ MB file with hundreds of row groups). hyparquet exposes each
 * row group's `bbox` column statistics, so we prune to only the row groups whose
 * spatial extent intersects the query and read just those byte ranges over HTTP.
 */

import { parquetReadObjects, parquetMetadataAsync, asyncBufferFromUrl } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { S3_BASE_URL } from './constants.js';
import type { BoundingBox, Feature, Geometry } from './types.js';
import { wkbToGeoJSON } from './wkb.js';

type FileMetadata = Awaited<ReturnType<typeof parquetMetadataAsync>>;
type RowGroup = FileMetadata['row_groups'][number];

/** Contiguous half-open row range [start, end). */
type RowRange = [number, number];

/**
 * Check if two bounding boxes intersect.
 */
function bboxIntersects(a: BoundingBox, b: BoundingBox): boolean {
  return a.xmin < b.xmax && a.xmax > b.xmin && a.ymin < b.ymax && a.ymax > b.ymin;
}

/**
 * Read a numeric min/max statistic for a dotted column path (e.g. "bbox.xmin")
 * from a row group, or null if statistics are unavailable.
 */
function columnMinMax(rowGroup: RowGroup, path: string): { min: number; max: number } | null {
  const column = rowGroup.columns.find((c) => c.meta_data?.path_in_schema?.join('.') === path);
  const stats = column?.meta_data?.statistics;
  if (stats == null || stats.min_value == null || stats.max_value == null) {
    return null;
  }
  const min = Number(stats.min_value);
  const max = Number(stats.max_value);
  if (Number.isNaN(min) || Number.isNaN(max)) {
    return null;
  }
  return { min, max };
}

/**
 * Determine the contiguous row ranges to read. Row groups whose `bbox` statistics
 * don't intersect the query are skipped. Row groups lacking usable statistics are
 * conservatively included (correctness over pushdown). Adjacent kept ranges are
 * merged so overlapping row groups become a single sequential read.
 */
export function intersectingRowRanges(metadata: FileMetadata, bbox: BoundingBox): RowRange[] {
  const ranges: RowRange[] = [];
  let cursor = 0;

  for (const rowGroup of metadata.row_groups) {
    const rowCount = Number(rowGroup.num_rows);
    const start = cursor;
    const end = start + rowCount;
    cursor = end;

    const xmin = columnMinMax(rowGroup, 'bbox.xmin');
    const xmax = columnMinMax(rowGroup, 'bbox.xmax');
    const ymin = columnMinMax(rowGroup, 'bbox.ymin');
    const ymax = columnMinMax(rowGroup, 'bbox.ymax');

    // Without full bbox statistics we can't prune safely — include the group.
    const prunable = xmin && xmax && ymin && ymax;
    const groupBbox: BoundingBox | null = prunable
      ? { xmin: xmin.min, ymin: ymin.min, xmax: xmax.max, ymax: ymax.max }
      : null;

    if (!groupBbox || bboxIntersects(bbox, groupBbox)) {
      const previous = ranges[ranges.length - 1];
      if (previous && previous[1] === start) {
        previous[1] = end; // merge with the preceding contiguous range
      } else {
        ranges.push([start, end]);
      }
    }
  }

  return ranges;
}

/**
 * Convert a hyparquet row object to a GeoJSON Feature, filtering by the query bbox.
 * hyparquet returns the `bbox` column as an object and `geometry` as WKB bytes.
 */
function rowToFeature(row: Record<string, unknown>, queryBbox: BoundingBox): Feature | null {
  const rowBbox = row.bbox as
    | { xmin?: number; ymin?: number; xmax?: number; ymax?: number }
    | null
    | undefined;

  if (
    !rowBbox ||
    rowBbox.xmin == null ||
    rowBbox.ymin == null ||
    rowBbox.xmax == null ||
    rowBbox.ymax == null
  ) {
    return null;
  }

  // Row-level filter: statistics pruning is coarse (row-group granularity).
  if (
    !bboxIntersects(queryBbox, {
      xmin: rowBbox.xmin,
      ymin: rowBbox.ymin,
      xmax: rowBbox.xmax,
      ymax: rowBbox.ymax,
    })
  ) {
    return null;
  }

  // hyparquet natively decodes GeoParquet geometry columns to GeoJSON. Older or
  // non-GeoParquet files may surface raw WKB bytes instead, so fall back to
  // decoding those.
  const rawGeometry = row.geometry as Geometry | Uint8Array | null | undefined;
  let geometry: Geometry | null;
  if (rawGeometry instanceof Uint8Array) {
    geometry = wkbToGeoJSON(rawGeometry);
  } else if (rawGeometry && typeof rawGeometry === 'object' && 'type' in rawGeometry) {
    geometry = rawGeometry as Geometry;
  } else {
    geometry = null;
  }
  if (!geometry) {
    return null;
  }

  const properties: Record<string, unknown> = {};
  for (const key of Object.keys(row)) {
    if (key !== 'geometry' && key !== 'bbox') {
      properties[key] = row[key];
    }
  }

  return {
    type: 'Feature',
    id: row.id as string | undefined,
    geometry,
    properties,
    bbox: [rowBbox.xmin, rowBbox.ymin, rowBbox.xmax, rowBbox.ymax],
  };
}

/**
 * Read features from a single GeoParquet file within a bounding box, using
 * hyparquet with row-group pruning. Only row groups whose spatial extent
 * intersects the query are fetched over HTTP range requests.
 *
 * @param filePath - Path to the parquet file (relative to the S3 bucket)
 * @param bbox - Bounding box to filter features
 * @param limit - Optional cap on the number of features to yield
 */
export async function* readFeaturesFromGeoParquet(
  filePath: string,
  bbox: BoundingBox,
  limit?: number
): AsyncGenerator<Feature, void, unknown> {
  const url = `${S3_BASE_URL}/${filePath}`;

  const file = await asyncBufferFromUrl({ url });
  const metadata = await parquetMetadataAsync(file);
  const ranges = intersectingRowRanges(metadata, bbox);

  let count = 0;
  for (const [rowStart, rowEnd] of ranges) {
    const rows = (await parquetReadObjects({
      file,
      metadata,
      compressors,
      rowStart,
      rowEnd,
    })) as Record<string, unknown>[];

    for (const row of rows) {
      const feature = rowToFeature(row, bbox);
      if (feature) {
        yield feature;
        count++;
        if (limit !== undefined && count >= limit) {
          return;
        }
      }
    }
  }
}
