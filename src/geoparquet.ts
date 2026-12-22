/**
 * Parquet reading with hyparquet.
 *
 * hyparquet exposes the `bbox` column statistics of each row group, so only the row
 * groups whose extent intersects the query are read, as byte ranges over HTTP. It also
 * decodes the geometry column to GeoJSON.
 */

import { decompress as decompressZstd } from 'fzstd';
import {
  type AsyncBuffer,
  type Compressors,
  parquetMetadataAsync,
  parquetReadObjects,
} from 'hyparquet';
import { S3_BASE_URL } from './constants.js';
import { request, type RequestOptions } from './http.js';
import type { BoundingBox, Feature, Geometry } from './types.js';

// Overture compresses all its files with Zstandard. The hyparquet-compressors package
// has every codec, but is several times larger and compiles WebAssembly when imported,
// which some content security policies and edge runtimes forbid.
const compressors: Compressors = { ZSTD: (input) => decompressZstd(input) };

type FileMetadata = Awaited<ReturnType<typeof parquetMetadataAsync>>;
type RowGroup = FileMetadata['row_groups'][number];

/** Contiguous half-open row range [start, end). */
type RowRange = [number, number];

/** Open a file in the S3 bucket for reading by byte range. */
async function openFile(filePath: string, options: RequestOptions): Promise<AsyncBuffer> {
  const url = `${S3_BASE_URL}/${filePath}`;
  const byteLength = await request(
    url,
    (response) => Number(response.headers.get('Content-Length')),
    { ...options, method: 'HEAD' }
  );
  if (!byteLength) {
    throw new Error(`The server did not tell the size of the file: ${url}`);
  }
  return {
    byteLength,
    slice: (start, end = byteLength) =>
      request(
        url,
        (response) => {
          if (response.status !== 206) {
            throw new Error(`Expected a part of the file, but got all of it: ${url}`);
          }
          return response.arrayBuffer();
        },
        { ...options, headers: { Range: `bytes=${start}-${end - 1}` } }
      ),
  };
}

/**
 * Check if two bounding boxes intersect.
 */
function bboxIntersects(a: BoundingBox, b: BoundingBox): boolean {
  return a.xmin < b.xmax && a.xmax > b.xmin && a.ymin < b.ymax && a.ymax > b.ymin;
}

/**
 * Check if two bounding boxes intersect or touch. Row groups are pruned with this, so
 * that looking up a point at the very edge of its row group finds it.
 */
function bboxTouches(a: BoundingBox, b: BoundingBox): boolean {
  return a.xmin <= b.xmax && a.xmax >= b.xmin && a.ymin <= b.ymax && a.ymax >= b.ymin;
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

    if (!groupBbox || bboxTouches(bbox, groupBbox)) {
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
 * Get the geometry that hyparquet decoded to GeoJSON. It does that for the geometry
 * columns named in a file's GeoParquet metadata, which every Overture file has.
 */
function rowGeometry(row: Record<string, unknown>): Geometry | null {
  const { geometry } = row;
  if (geometry == null) {
    return null;
  }
  if (typeof geometry !== 'object' || !('type' in geometry)) {
    throw new Error('The geometry column is not described by GeoParquet metadata');
  }
  return geometry as Geometry;
}

/**
 * Build the [xmin, ymin, xmax, ymax] tuple from a row's `bbox` struct, or null if
 * any component is missing.
 */
function rowBboxTuple(
  rowBbox: { xmin?: number; ymin?: number; xmax?: number; ymax?: number } | null | undefined
): [number, number, number, number] | null {
  if (
    !rowBbox ||
    rowBbox.xmin == null ||
    rowBbox.ymin == null ||
    rowBbox.xmax == null ||
    rowBbox.ymax == null
  ) {
    return null;
  }
  return [rowBbox.xmin, rowBbox.ymin, rowBbox.xmax, rowBbox.ymax];
}

/**
 * Convert a hyparquet row object to a GeoJSON Feature, filtering by the query bbox.
 * hyparquet returns the `bbox` column as an object and `geometry` as GeoJSON.
 */
function rowToFeature(row: Record<string, unknown>, queryBbox: BoundingBox): Feature | null {
  const bboxTuple = rowBboxTuple(
    row.bbox as { xmin?: number; ymin?: number; xmax?: number; ymax?: number } | null | undefined
  );
  if (!bboxTuple) {
    return null;
  }

  // Row-level filter: statistics pruning is coarse (row-group granularity).
  const [xmin, ymin, xmax, ymax] = bboxTuple;
  if (!bboxIntersects(queryBbox, { xmin, ymin, xmax, ymax })) {
    return null;
  }

  const geometry = rowGeometry(row);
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
    bbox: bboxTuple,
  };
}

/**
 * Read some columns of a small Parquet file that is downloaded whole.
 */
export async function readSmallParquet(
  url: string,
  columns: string[],
  options: RequestOptions & { timeoutMs?: number }
): Promise<Record<string, unknown>[]> {
  const file = await request(url, (response) => response.arrayBuffer(), options);
  return parquetReadObjects({ file, compressors, columns });
}

/**
 * Read features from a single GeoParquet file within a bounding box, using
 * hyparquet with row-group pruning. Only row groups whose spatial extent
 * intersects the query are fetched over HTTP range requests.
 *
 * @param filePath - Path to the parquet file (relative to the S3 bucket)
 * @param bbox - Bounding box to filter features
 * @param options - Optional cap on the number of features to yield, and cancellation
 */
export async function* readFeaturesFromGeoParquet(
  filePath: string,
  bbox: BoundingBox,
  { limit, ...options }: { limit?: number } & RequestOptions = {}
): AsyncGenerator<Feature, void, unknown> {
  const file = await openFile(filePath, options);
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
        options.signal?.throwIfAborted();
        yield feature;
        count++;
        if (limit !== undefined && count >= limit) {
          return;
        }
      }
    }
  }
}

/**
 * Find a single row by an exact match on a string `id` column.
 *
 * The GERS registry files are sorted by `id` and have a page index, so only the pages
 * that can contain the id are read, not a whole row group of about 33 MB.
 *
 * @param filePath - Path to the parquet file (relative to the S3 bucket)
 * @param id - The id to match, in lowercase
 * @param columns - Columns to read
 * @returns The matching row, or null if not found
 */
export async function findRowById(
  filePath: string,
  id: string,
  columns: string[],
  options: RequestOptions
): Promise<Record<string, unknown> | null> {
  const file = await openFile(filePath, options);
  const rows: Record<string, unknown>[] = await parquetReadObjects({
    file,
    compressors,
    columns,
    filter: { id: { $eq: id } },
    usePageIndex: true,
  });
  return rows[0] ?? null;
}

/**
 * Read a single feature by its ID from a GeoParquet file, using hyparquet.
 *
 * When the feature's bounding box is known (from the GERS registry), row groups
 * are pruned to only those whose spatial extent contains it, so a lookup in a
 * large file reads just a few row groups over HTTP range requests. Without a
 * bbox, the whole file is scanned (correct, but slower).
 *
 * @param filePath - Path to the parquet file (relative to the S3 bucket)
 * @param id - The feature ID to match (case-insensitive)
 * @param bbox - Optional known bounding box of the feature, used to prune row groups
 * @returns The matching feature, or null if not found
 */
export async function readFeatureByIdFromGeoParquet(
  filePath: string,
  id: string,
  bbox: BoundingBox | undefined,
  options: RequestOptions
): Promise<Feature | null> {
  const idLower = id.toLowerCase();

  const file = await openFile(filePath, options);
  const metadata = await parquetMetadataAsync(file);

  const ranges: RowRange[] = bbox
    ? intersectingRowRanges(metadata, bbox)
    : [[0, Number(metadata.num_rows)]];

  for (const [rowStart, rowEnd] of ranges) {
    const rows = (await parquetReadObjects({
      file,
      metadata,
      compressors,
      rowStart,
      rowEnd,
    })) as Record<string, unknown>[];

    for (const row of rows) {
      if ((row.id as string | undefined)?.toLowerCase() !== idLower) {
        continue;
      }

      const geometry = rowGeometry(row);
      if (!geometry) {
        return null;
      }

      const properties: Record<string, unknown> = {};
      for (const key of Object.keys(row)) {
        if (key !== 'geometry' && key !== 'bbox') {
          properties[key] = row[key];
        }
      }

      const bboxTuple =
        rowBboxTuple(
          row.bbox as { xmin?: number; ymin?: number; xmax?: number; ymax?: number } | null
        ) ?? (bbox ? [bbox.xmin, bbox.ymin, bbox.xmax, bbox.ymax] : null);

      return {
        type: 'Feature',
        id: idLower,
        geometry,
        properties,
        bbox: bboxTuple ?? undefined,
      };
    }
  }

  return null;
}
