# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

## [Unreleased]

### Added
- Initial project scaffolding
- MIT License
- TypeScript configuration
- Project documentation (SPEC.md, TODO.md, README.md)
- Basic type definitions
- Package.json with project metadata

### Changed
- None yet

### Deprecated
- None yet

### Removed
- None yet

### Fixed
- None yet

### Security
- None yet

## [0.1.0] - TBD

Initial release (not yet published)
