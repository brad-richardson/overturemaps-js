# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- `getAvailableReleases()` returned an empty list, because the Overture STAC catalog
  now publishes absolute links to its releases. Absolute and relative links both work.
- Reading features by area failed with `require()`, because the WASM file was located
  with `import.meta`.

### Changed

- **No more WebAssembly.** hyparquet now reads the STAC index too, so `parquet-wasm`,
  `apache-arrow`, `@loaders.gl/core` and `@loaders.gl/wkt` are no longer dependencies.
  `fzstd` replaces `hyparquet-compressors`, which also compiled WebAssembly on import.
  Bundlers need no WASM set-up any more. Results are the same.
- Looking up a GERS ID reads about 1 MB of the registry instead of about 33 MB.
- The index of a release's files is kept in memory, so that only the first area query
  downloads it. `clearCache()` clears it too.
- A file whose geometry column has no GeoParquet metadata is now an error. Before, its
  features were left out without a message. No Overture file is like this.
- Node 22 or newer is required: Node 18 and 20 are past their end of life.
- Errors that wrap another error now have it as their `cause`.
- `package.json` has separate type declarations for `import` and `require`.

## [0.4.2]

### Documentation

- Clarify that GERS ID resolution (`getFeatureByGersId` / `queryGersRegistry`) is
  limited to registry-indexed types (places, buildings, divisions, transportation).
  Valid GERS IDs not in the registry — addresses and base-theme features
  (infrastructure, land, land use, land cover, water, bathymetry) — return `null`
  and should be read positionally via `readByBbox` instead.

## [0.4.1]

### Fixed

- **`getFeatureByGersId` no longer crashes or hangs.** Both of its parquet reads
  (the GERS registry lookup and the feature read) used parquet-wasm, which panicked
  ("unreachable") on large files and had no pushdown. Both now use hyparquet: the
  registry read prunes row groups by the id-sorted `id` column statistics, and the
  feature read prunes by the feature's bounding box (from the registry).
- **`getFeatureByGersId` returned a 404** because `queryGersRegistry` built
  `filepath` with the bucket name prefixed, which then double-prefixed against the
  S3 base URL. `filepath` is now bucket-relative (consistent with the STAC bbox
  index). Note: this changes the string returned in `GersRegistryResult.filepath`.

### Removed

- **DuckDB-WASM path.** It only ever initialized in browsers (CDN worker) and is now
  fully superseded by hyparquet's pushdown, so `src/duckdb.ts` and the optional
  `@duckdb/duckdb-wasm` peer dependency are gone. `closeDb()` is kept as a no-op for
  backwards compatibility (reads are now stateless).

### Changed

- hyparquet / hyparquet-compressors are now marked external in the build (not bundled).

## [0.4.0]

### Changed

- **Bounding-box reads now use hyparquet with row-group pruning.** `readByBbox` /
  `readByBboxAll` read each data file's parquet metadata, keep only the row groups
  whose `bbox` column statistics intersect the query, and fetch just those byte
  ranges. This replaces the parquet-wasm streaming path (which had no spatial
  pushdown and streamed entire files). parquet-wasm is still used to read the
  small STAC `collections.parquet` index.

### Fixed

- **Large single-file types (e.g. `address`) now work.** parquet-wasm's HTTP
  streaming crashed ("unreachable") on large files (the `address` file is ~674 MB
  with 256 row groups); with pruning, a city-scale bbox reads ~3 of 256 row groups
  in a few seconds. This resolves the known issue noted in 0.3.4.

### Added

- `hyparquet` and `hyparquet-compressors` dependencies (ZSTD support for Overture's
  `.zstd.parquet` files).

## [0.3.4]

### Fixed

- **Bounding-box queries returned no results** against the current Overture STAC
  catalog. The `collections.parquet` assets schema changed: file URLs now live at
  `assets.aws.href` (HTTPS) and `assets.aws.alternate.s3.href` (S3) instead of the
  old flat `aws-https` / `aws-s3` keys, so `getFilesFromStac` matched nothing.
- **Geometries were not valid GeoJSON.** `WKBLoader` was returning a binary
  geometry (flat `positions` typed arrays) rather than `{ type, coordinates }`;
  the loader is now invoked with the `geojson-geometry` shape option.
- **Crash on limited/early-terminated bbox queries.** When a consumer stopped
  reading early (e.g. `readByBbox(..., { limit })`), the parquet-wasm file was
  freed while range-request tasks were still in flight, panicking the WASM module
  ("unreachable"). The stream is now cancelled and awaited before the file is freed.

### Known issues

- Very large single-file types (e.g. `address`) can still exhaust or crash
  parquet-wasm streaming because it has no spatial predicate pushdown and streams
  all data. A follow-up will add row-group pruning via a statistics-aware reader.
