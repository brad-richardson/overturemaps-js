# /// script
# requires-python = ">=3.11"
# dependencies = ["pyarrow>=21"]
# ///
"""Record the test fixtures from a live Overture release.

    uv run scripts/make-fixtures.py

Writes a few real rows per type to tests/fixtures, under the same paths as on the
servers, in small row groups with the original schema and GeoParquet metadata.
See tests/fixtures/README.md for the source and licences.
"""

import json
import shutil
import struct
import urllib.request
from pathlib import Path

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.fs as fs
import pyarrow.parquet as pq

STAC = "https://stac.overturemaps.org"
BUCKET = "overturemaps-us-west-2"
OUT = Path(__file__).resolve().parent.parent / "tests" / "fixtures"

# A few blocks around Union Square, San Francisco: (xmin, ymin, xmax, ymax).
AREA = (-122.411, 37.785, -122.403, 37.791)
TYPES = ["place", "building", "segment", "division_area", "address", "water"]
# Water and division areas are sparse, so they need a larger area.
WIDE = {"water": (-122.52, 37.70, -122.35, 37.83), "division_area": (-122.52, 37.70, -122.35, 37.83)}
PLACE_CATEGORIES = ["hotel", "museum", "park", "plaza", "parking", "atm", "transit_stop", "clothing_store", "coffee_shop"]
ROWS = 6  # per row group
MAX_GEOMETRY = 4000  # bytes of WKB, to keep the files small
GERS_TYPES = ["place", "building", "segment", "division_area"]

s3 = fs.S3FileSystem(anonymous=True, region="us-west-2")


def get(url: str) -> bytes:
    with urllib.request.urlopen(url) as response:
        return response.read()


def group_extents(meta: pq.FileMetaData):
    """Yield (index, xmin, ymin, xmax, ymax) for each row group, from its statistics."""
    paths = {meta.schema.column(i).path: i for i in range(meta.num_columns)}
    for g in range(meta.num_row_groups):
        stats = {k: meta.row_group(g).column(paths[f"bbox.{k}"]).statistics for k in ("xmin", "ymin", "xmax", "ymax")}
        yield g, stats["xmin"].min, stats["ymin"].min, stats["xmax"].max, stats["ymax"].max


def hits(a, b) -> bool:
    return a[0] < b[2] and a[2] > b[0] and a[1] < b[3] and a[3] > b[1]


def pick(table: pa.Table, count: int) -> pa.Table:
    """Pick a few small rows, with every geometry type that is present."""
    keep = pc.less_equal(pc.binary_length(table["geometry"]), MAX_GEOMETRY)
    # Leave out contact details, which the tests do not need.
    for column in ("emails", "phones", "socials"):
        if column in table.column_names:
            keep = pc.and_(keep, pc.is_null(table[column]))
    # Also leave out small businesses, which are often named after a person.
    if "basic_category" in table.column_names:
        keep = pc.and_(keep, pc.is_in(table["basic_category"], pa.array(PLACE_CATEGORIES)))
    table = table.filter(keep).sort_by("id")
    kinds: dict[int, list[int]] = {}
    for i, wkb in enumerate(table["geometry"].to_pylist()):
        kinds.setdefault(struct.unpack_from("<I", wkb, 1)[0], []).append(i)
    chosen = [rows[0] for rows in kinds.values()]
    chosen += [i for i in range(len(table)) if i not in chosen]
    return table.take(sorted(chosen[:count]))


def write(key: str, groups: list[pa.Table], page_index: bool = False) -> None:
    """Write a file; with a page index, each row gets its own page."""
    path = OUT / "s3" / key
    path.parent.mkdir(parents=True, exist_ok=True)
    pages = {"write_page_index": True, "data_page_size": 1, "write_batch_size": 1} if page_index else {}
    with pq.ParquetWriter(path, groups[0].schema, compression="zstd", store_schema=False, **pages) as writer:
        for group in groups:
            writer.write_table(group, row_group_size=len(group))
        geo = (groups[0].schema.metadata or {}).get(b"geo")
        if geo:
            writer.add_key_value_metadata({"geo": geo})
    print(f"{path.stat().st_size:>8}  {key}  rows {[len(g) for g in groups]}")


def main() -> None:
    shutil.rmtree(OUT / "s3", ignore_errors=True)
    shutil.rmtree(OUT / "stac", ignore_errors=True)

    catalog = json.loads(get(f"{STAC}/catalog.json"))
    catalog.pop("duckdb", None)
    release = catalog["latest"]
    stac = OUT / "stac" / release
    stac.mkdir(parents=True)
    (OUT / "stac" / "catalog.json").write_text(json.dumps(catalog, indent=1) + "\n")

    index = pq.read_table(pa.BufferReader(get(f"{STAC}/{release}/collections.parquet")))
    index_rows = index.to_pylist()
    kept_index: list[int] = []
    ids: list[str] = []

    for kind in TYPES:
        area = WIDE.get(kind, AREA)
        near_files, far_files = [], []
        for i, row in enumerate(index_rows):
            if row["collection"] != kind or row["type"] != "Feature":
                continue
            b = row["bbox"]
            (near_files if hits(area, (b["xmin"], b["ymin"], b["xmax"], b["ymax"])) else far_files).append(i)

        for i in near_files:
            key = index_rows[i]["assets"]["aws"]["alternate"]["s3"]["href"].removeprefix(f"s3://{BUCKET}/")
            source = pq.ParquetFile(s3.open_input_file(f"{BUCKET}/{key}"))
            extents = list(group_extents(source.metadata))
            near = pa.concat_tables([source.read_row_group(g) for g, *e in extents if hits(area, e)] or [source.schema_arrow.empty_table()])
            box = near["bbox"].combine_chunks()
            inside = pc.and_(
                pc.and_(pc.less(box.field("xmin"), area[2]), pc.greater(box.field("xmax"), area[0])),
                pc.and_(pc.less(box.field("ymin"), area[3]), pc.greater(box.field("ymax"), area[1])),
            )
            near = pick(near.filter(inside), ROWS * 2)
            if len(near) == 0:
                continue
            groups = [near.slice(0, ROWS), near.slice(ROWS)] if len(near) > ROWS else [near]
            far = [g for g, *e in extents if not hits(area, e)]
            if far:
                groups.append(pick(source.read_row_group(far[0]), ROWS))
            write(key, groups)
            kept_index.append(i)
            if kind in GERS_TYPES:
                # Take the lowest id and the highest in turn, to get several registry files.
                ids.append(near["id"][-(len(ids) % 2)].as_py())
            break
        else:
            raise SystemExit(f"no {kind} rows in {area}")
        kept_index += far_files[:2]

    path = stac / "collections.parquet"
    pq.write_table(index.take(sorted(kept_index)), path, compression="zstd")
    print(f"{path.stat().st_size:>8}  collections.parquet  {len(kept_index)} rows")

    # The registry file of each id, reduced to a few rows around it, and the first
    # file, which is the one searched for the all-zero id.
    manifest = catalog["registry"]["manifest"]
    wanted: dict[str, list[str]] = {manifest[0][0]: []}
    for gers_id in ids:
        name = next(name for name, last in manifest if gers_id <= last)
        wanted.setdefault(name, []).append(gers_id)
    removed: list[str] = []
    for name, file_ids in wanted.items():
        source = pq.ParquetFile(s3.open_input_file(f"{BUCKET}/registry/{name}"))
        column = next(i for i in range(source.metadata.num_columns) if source.metadata.schema.column(i).path == "id")
        groups = [source.read_row_group(0).slice(0, 4)]
        for gers_id in sorted(file_ids):
            for g in range(source.metadata.num_row_groups):
                stats = source.metadata.row_group(g).column(column).statistics
                if stats.min <= gers_id <= stats.max:
                    table = source.read_row_group(g)
                    at = pc.index(table["id"], gers_id).as_py()
                    if at >= 0:
                        groups.append(table.slice(max(0, at - 2), 4))
        write(f"registry/{name}", groups, page_index=True)
        # Features that are not in the release any more have no path.
        rows = pa.concat_tables(groups)
        removed += rows.filter(pc.is_null(rows["path"]))["id"].to_pylist()

    named = dict(zip(GERS_TYPES, ids)) | {"removed": removed[0]}
    (OUT / "ids.json").write_text(json.dumps(named, indent=2) + "\n")


main()
