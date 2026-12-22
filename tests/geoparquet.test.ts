import { describe, it, expect } from 'vitest';
import { intersectingRowRanges } from '../src/geoparquet.js';
import type { BoundingBox } from '../src/index.js';

/**
 * Build a minimal row-group metadata object with bbox column statistics.
 * Only the fields read by `intersectingRowRanges` are populated.
 */
function rowGroup(
  numRows: number,
  extent?: { xmin: number; ymin: number; xmax: number; ymax: number }
) {
  const columns = extent
    ? (['xmin', 'ymin', 'xmax', 'ymax'] as const).map((k) => ({
        meta_data: {
          path_in_schema: ['bbox', k],
          statistics: { min_value: extent[k], max_value: extent[k] },
        },
      }))
    : [];
  return { num_rows: BigInt(numRows), columns };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function meta(...groups: ReturnType<typeof rowGroup>[]): any {
  return { row_groups: groups };
}

const SF: BoundingBox = { xmin: -122.42, ymin: 37.77, xmax: -122.4, ymax: 37.79 };

describe('intersectingRowRanges', () => {
  it('keeps only row groups whose bbox statistics intersect the query', () => {
    const m = meta(
      rowGroup(100, { xmin: -122.41, ymin: 37.78, xmax: -122.405, ymax: 37.785 }), // in
      rowGroup(100, { xmin: -70, ymin: 40, xmax: -69, ymax: 41 }), // out (NYC)
      rowGroup(100, { xmin: -122.405, ymin: 37.775, xmax: -122.395, ymax: 37.785 }) // in (overlap)
    );
    // group 0 -> [0,100), group 2 -> [200,300); group 1 pruned
    expect(intersectingRowRanges(m, SF)).toEqual([
      [0, 100],
      [200, 300],
    ]);
  });

  it('merges adjacent kept row groups into one contiguous range', () => {
    const m = meta(
      rowGroup(100, { xmin: -122.41, ymin: 37.78, xmax: -122.405, ymax: 37.785 }),
      rowGroup(50, { xmin: -122.405, ymin: 37.78, xmax: -122.4, ymax: 37.785 })
    );
    expect(intersectingRowRanges(m, SF)).toEqual([[0, 150]]);
  });

  it('conservatively includes row groups that lack bbox statistics', () => {
    const m = meta(
      rowGroup(100), // no stats -> included
      rowGroup(100, { xmin: -70, ymin: 40, xmax: -69, ymax: 41 }) // out
    );
    expect(intersectingRowRanges(m, SF)).toEqual([[0, 100]]);
  });

  it('keeps a row group that has the point at its very edge', () => {
    const extent = { xmin: 10.5, ymin: 45, xmax: 10.5, ymax: 45 };
    expect(intersectingRowRanges(meta(rowGroup(100, extent)), extent)).toEqual([[0, 100]]);
  });

  it('includes row groups whose statistics are not numbers', () => {
    const extent = { xmin: NaN, ymin: 37.78, xmax: -122.405, ymax: 37.785 };
    expect(intersectingRowRanges(meta(rowGroup(100, extent)), SF)).toEqual([[0, 100]]);
  });

  it('returns no ranges when nothing intersects', () => {
    const m = meta(rowGroup(100, { xmin: 0, ymin: 0, xmax: 1, ymax: 1 }));
    expect(intersectingRowRanges(m, SF)).toEqual([]);
  });
});
