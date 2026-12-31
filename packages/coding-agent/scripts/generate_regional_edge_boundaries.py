#!/usr/bin/env python3
# ruff: noqa: PLR2004
"""Build the offline Natural Earth land and administrative assets and metro boundaries.

Requires defusedxml, DuckDB (httpfs and spatial), numpy, and Shapely. Put these Natural Earth
v5.1.2 GeoJSON files from https://github.com/nvkelso/natural-earth-vector/tree/v5.1.2/geojson
in an input directory:
  countries.geojson: ne_50m_admin_0_boundary_lines_land
  states.geojson: ne_10m_admin_1_states_provinces_lines
  admin0.geojson: ne_50m_admin_0_countries
  land.geojson: ne_10m_land

Run with the input directory and the coding-agent src/map directory.
Pass --admin to regenerate only the administrative asset, including UK country lines.
Pass --world-land first to regenerate the worldwide land mask from land.geojson.
Pass --metro-land to refresh the land masks in the existing metro asset.
The metro extraction reads the pinned Overture release and the two official
supplemental boundaries. It caches only the selected source geometry in the input
directory so the same assets can be regenerated without querying again.
"""

from __future__ import annotations

import gzip
import json
import re
import sys
import textwrap
from base64 import b64decode, b64encode
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import urlencode, urlsplit
from urllib.request import urlopen

import duckdb
import numpy as np
from defusedxml.ElementTree import fromstring
from shapely import contains_xy, from_wkb, line_merge, make_valid, prepare, union_all
from shapely.geometry import box, mapping, shape
from shapely.strtree import STRtree

if TYPE_CHECKING:
    from collections.abc import Sequence

    from shapely.geometry.base import BaseGeometry

OVERTURE = "https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/"
RELEASE = "2026-12-16.0"
TIGER = "https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Places_CouSub_ConCity_SubMCD/MapServer/5/query"
NATIONAL_STATISTICS = "https://services1.arcgis.com/ESMARspQHYMw9BZ9/arcgis/rest/services/Regions_December_2024_Boundaries_EN_BGC/FeatureServer/0/query"

UK_COUNTRIES = "https://services1.arcgis.com/ESMARspQHYMw9BZ9/arcgis/rest/services/Countries_December_2024_Boundaries_UK_BGC/FeatureServer/0/query"

# Pinned division_area IDs, reviewed against names, countries and administrative levels.
METROS = {
    "au:melbourne": "0fdfc8e9-0256-4ffd-a866-da1352e99d66",
    "au:sydney": "888685ca-8ef4-4d14-8c45-b1f2522c6255",
    "br:sao paulo": "7c96524b-ce3a-47dd-9fa4-8490a8d688fa",
    "ca:montreal": "63ac3fa3-8d18-45d4-9e43-837071e1bda3",
    "ca:toronto": "c8009c9c-b552-42d5-8d1f-204c3cc1bd41",
    "de:frankfurt": "29856a3f-fec2-4f2a-ae9b-29dc7f4db8dc",
    "es:madrid": "99a28155-b0cb-45a2-812b-2a38005093f9",
    "fr:paris": "97b66514-3f41-47ac-a348-9cfd51d983d5",
    "hk:hong kong": "73b0191f-85dd-4400-b371-b19ee3e2baa8",
    "id:jakarta": "82f3ce1f-402b-4592-97ff-823f297e99f9",
    "il:tel aviv": "c4d498f5-029e-4b44-a211-d7d429e9d89d",
    "in:chennai": "f1c1b653-a17d-4e74-a109-5c963c993136",
    # Greater Mumbai comprises Mumbai City and Mumbai Suburban districts.
    "in:mumbai": "a0f3cfe8-9a91-4331-a7fb-0e2ec442cc6d 060a00ba-8761-4314-afee-f0a9f3a21f7e",
    "it:milan": "9bca1250-ac7f-4969-abf0-7cfb095acfa6",
    "jp:osaka": "302c9a8a-bb73-447e-bd5b-1066a613e7df",
    "jp:tokyo": "381b1767-967a-4301-924d-e86ebf695066",
    "kr:seoul": "2d4b9f73-5037-4823-92b9-2084675e7d8d",
    "mx:queretaro": "961c6fd6-4d04-4bfe-9273-62a1d8ed38eb",
    "nl:amsterdam": "dbd84987-2831-4b62-a0e0-a3f3d5a237c2",
    "pt:lisbon": "ea3bebc8-627c-4dc8-bffc-0f22c4037d3d",
    "se:stockholm": "d8ce38d3-c16e-4ec4-9e6f-5ab76bbb4d0c",
    "sg:singapore": "f29ee54e-0684-466c-ac6b-38549837eeaa",
    "us:atlanta": "2a56e228-ffa9-4792-bfde-78f277169031",
    "us:chicago": "fc805ae0-5e9d-423b-a0be-2a701723df46",
    "us:dallas": "0c1d131f-f319-4173-b56f-9a7a11d5f481",
    "us:miami": "a3c82ab0-083c-40f4-aaea-e3595fab589d",
    "us:new york": "5524c3e4-a7da-4003-892c-119715571b78",
    "us:san jose": "19475a15-676a-4d3a-9454-629279bef6a3",
    "us:seattle": "dcd52e4c-b7ec-4038-b56a-155218854624",
}

# Regional administrative areas with distant offshore islands. Frame the mainland only.
MAINLAND = {
    "jp:tokyo": (138.6, 35.2, 140.05, 36.1),
    "id:jakarta": (106.55, -6.5, 107.04, -6.01),
}

LABELS = {
    "gb:london": "Greater London",
    "hk:hong kong": "Hong Kong SAR",
    "id:jakarta": "Jakarta (mainland)",
    "jp:tokyo": "Tokyo (mainland)",
    "us:ashburn": "Ashburn CDP",
}


def read_json(path: Path) -> dict[str, Any]:
    """Read a cached GeoJSON snapshot."""
    return json.loads(path.read_text())


def fetch(url: str) -> bytes:
    """Read a public HTTPS source."""
    if urlsplit(url).scheme != "https":
        message = "Boundary sources must use HTTPS"
        raise ValueError(message)
    with urlopen(url, timeout=90) as response:  # noqa: S310
        return response.read()


def overture_shapes(source: Path) -> dict[str, BaseGeometry]:
    """Load the pinned administrative areas and cache the selected features."""
    snapshot = source / "overture-metros.geojson"
    if snapshot.exists():
        return {
            feature["properties"]["key"]: shape(feature["geometry"])
            for feature in read_json(snapshot)["features"]
        }
    prefix = f"release/{RELEASE}/theme=divisions/type=division_area/"
    listing = fromstring(
        fetch(OVERTURE + "?" + urlencode({"list-type": "2", "prefix": prefix}))
    )
    files = [
        OVERTURE + key
        for item in listing.findall("{*}Contents")
        if (key := item.findtext("{*}Key"))
    ]
    ids = [value for values in METROS.values() for value in values.split()]
    connection = duckdb.connect()
    extensions = str((source / "extensions").resolve()).replace("'", "''")
    connection.execute(f"SET extension_directory='{extensions}'")
    connection.execute(
        "INSTALL httpfs; LOAD httpfs; INSTALL spatial; LOAD spatial; SET threads=6; SET http_timeout=120"
    )
    rows = connection.execute(
        "SELECT id, ST_AsWKB(geometry) FROM read_parquet(?) WHERE id IN (SELECT unnest(?))",
        [files, ids],
    ).fetchall()
    shapes = {feature_id: make_valid(from_wkb(bytes(wkb))) for feature_id, wkb in rows}
    if len(shapes) != len(ids):
        message = f"Expected {len(ids)} Overture metro records, received {len(shapes)}"
        raise ValueError(message)
    result = {
        key: union_all([shapes[feature_id] for feature_id in values.split()])
        for key, values in METROS.items()
    }
    snapshot.write_text(
        json.dumps(
            {
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "properties": {"key": key},
                        "geometry": mapping(value),
                    }
                    for key, value in sorted(result.items())
                ],
            },
            separators=(",", ":"),
        )
    )
    return result


def official_shape(
    source: Path, file: str, service: str, expression: str, columns: str
) -> BaseGeometry:
    """Read the selected public feature from an official boundary service."""
    path = source / file
    if not path.exists():
        path.write_bytes(
            fetch(
                service
                + "?"
                + urlencode(
                    {
                        "where": expression,
                        "outFields": columns,
                        "outSR": 4326,
                        "f": "geojson",
                    }
                )
            )
        )
    features = read_json(path)["features"]
    if len(features) != 1:
        message = f"Expected one official feature in {file}"
        raise ValueError(message)
    return make_valid(shape(features[0]["geometry"]))


def packed_paths(
    geometry: BaseGeometry, tolerance: float, precision: int
) -> list[list[float]]:
    """Simplify boundary lines and prefix each path with its bounds."""
    if geometry.is_empty:
        return []
    if geometry.geom_type in ("LineString", "LinearRing"):
        line = geometry.simplify(tolerance, preserve_topology=False)
        coords = [(round(x, precision), round(y, precision)) for x, y in line.coords]
        if len(set(coords)) < 2:
            return []
        bounds = [round(value, precision) for value in line.bounds]
        return [bounds + [value for point in coords for value in point]]
    if geometry.geom_type == "Polygon":
        return packed_paths(geometry.boundary, tolerance, precision)
    if hasattr(geometry, "geoms"):
        return [
            path
            for part in geometry.geoms
            for path in packed_paths(part, tolerance, precision)
        ]
    return []


def uk_country_lines(source: Path) -> list[list[float]]:
    """Extract shared land boundaries from the December 2024 Office for National Statistics polygons."""
    snapshot = source / "uk-countries.geojson"
    england, scotland, wales = "E92000001", "S92000003", "W92000004"
    if not snapshot.exists():
        snapshot.write_bytes(
            fetch(
                UK_COUNTRIES
                + "?"
                + urlencode(
                    {
                        "where": f"CTRY24CD IN ('{england}', '{scotland}', '{wales}')",
                        "outFields": "CTRY24CD",
                        "outSR": 4326,
                        "f": "geojson",
                    }
                )
            )
        )
    boundaries = {
        feature["properties"]["CTRY24CD"]: make_valid(
            shape(feature["geometry"])
        ).boundary
        for feature in read_json(snapshot)["features"]
    }
    return [
        path
        for country in (scotland, wales)
        for path in packed_paths(
            line_merge(boundaries[england].intersection(boundaries[country])), 0.006, 3
        )
    ]


def admin_geometry(source: Path) -> dict[str, Any]:
    """Assemble the national and subdivision boundary layers."""
    country = [
        path
        for feature in read_json(source / "countries.geojson")["features"]
        for path in packed_paths(shape(feature["geometry"]), 0.08, 2)
    ]
    codes = {
        feature["properties"]["ADM0_A3"]: feature["properties"]["ISO_A2_EH"]
        for feature in read_json(source / "admin0.geojson")["features"]
    }
    states: dict[str, list[BaseGeometry]] = {}
    ontario_quebec = []
    admin_types = {
        "Admin-1 boundary",
        "Admin-1 region boundary",
        "Unrecognized Admin-1 boundary",
    }
    # Natural Earth uses these classes for U.S. state lines as well.
    us_admin_types = admin_types | {
        "Admin-1 statistical boundary",
        "Admin-1 statistical meta bounds",
    }
    for feature in read_json(source / "states.geojson")["features"]:
        props = feature["properties"]
        iso = codes.get(props["ADM0_A3"])
        if not iso or len(iso) != 2 or iso == "GB" or not feature["geometry"]:
            continue
        # Natural Earth classifies the Ontario-Québec line as statistical.
        if iso == "CA" and {props.get("NAME_L"), props.get("NAME_R")} == {
            "Ontario",
            "Québec",
        }:
            ontario_quebec.append(shape(feature["geometry"]))
        elif props["FEATURECLA"] in (us_admin_types if iso == "US" else admin_types):
            states.setdefault(iso, []).append(shape(feature["geometry"]))
    subdivisions = {}
    for iso, lines in states.items():
        merged = line_merge(union_all(lines))
        subdivisions[iso] = packed_paths(merged, 0.04, 2)
    if ontario_quebec:
        boundary = line_merge(union_all(ontario_quebec))
        subdivisions.setdefault("CA", []).extend(packed_paths(boundary, 0.006, 3))
    # UK country zoom uses the constituent countries. Ireland meets the UK at a national border.
    subdivisions["GB"] = uk_country_lines(source)
    return {"countries": country, "subdivisions": subdivisions}


def metro_land_raster(
    bounds: Sequence[float], land: list[BaseGeometry], index: STRtree
) -> dict[str, Any] | None:
    """Sample the coastline independently of the metro's administrative outline."""
    west, south, east, north = bounds
    width, height = 1024, 640
    pad_x = max(1.5, (north - south) * 2)
    pad_y = max(0.8, (east - west) * 0.7)
    box_bounds = [west - pad_x, south - pad_y, east + pad_x, north + pad_y]
    frame = box(*box_bounds)
    local = union_all(
        [
            land[i].intersection(frame)
            for i in index.query(frame, predicate="intersects")
        ]
    )
    if local.covers(frame):
        return None
    return {
        "bounds": [round(value, 6) for value in box_bounds],
        "width": width,
        "spans": raster_spans(local, box_bounds, width, height),
    }


def raster_spans(
    land: BaseGeometry, bounds: Sequence[float], width: int, height: int
) -> list[list[int]]:
    """Sample each cell center and encode wet/dry transitions in each row."""
    prepare(land)
    west, south, east, north = bounds
    x = west + (np.arange(width) + 0.5) * (east - west) / width
    y = north - (np.arange(height) + 0.5) * (north - south) / height
    mask = contains_xy(land, x[np.newaxis, :], y[:, np.newaxis])
    edges = np.diff(mask, axis=1, prepend=False, append=False)
    return [np.flatnonzero(row).tolist() for row in edges]


def natural_earth_land(source: Path) -> list[BaseGeometry]:
    """Load the pinned Natural Earth land polygons."""
    geometries = [
        shape(feature["geometry"])
        for feature in read_json(source / "land.geojson")["features"]
        if feature["geometry"]
    ]
    return [
        polygon
        for geometry in geometries
        for polygon in (geometry.geoms if hasattr(geometry, "geoms") else [geometry])
    ]


def metro_geometry(source: Path) -> dict[str, Any]:
    """Assemble the city boundaries and their nearby land masks."""
    data = overture_shapes(source)
    data["us:ashburn"] = official_shape(
        source,
        "ashburn.geojson",
        TIGER,
        "BASENAME='Ashburn' AND STATE='51'",
        "NAME,GEOID",
    )
    data["gb:london"] = official_shape(
        source,
        "london.geojson",
        NATIONAL_STATISTICS,
        "RGN24CD='E12000007'",
        "RGN24CD,RGN24NM",
    )
    result = {}
    for key, geometry in sorted(data.items()):
        city = (
            geometry.intersection(box(*MAINLAND[key])) if key in MAINLAND else geometry
        )
        paths = packed_paths(city.boundary, 0.00075, 5)
        if not paths:
            message = f"Empty metro boundary: {key}"
            raise ValueError(message)
        entry: dict[str, Any] = {
            "bounds": [round(v, 6) for v in city.bounds],
            "paths": paths,
        }
        if key in LABELS:
            entry["label"] = LABELS[key]
        result[key] = entry
    result["ae:dubai"] = {}
    return with_metro_land(source, result)


def with_metro_land(
    source: Path, data: dict[str, dict[str, Any]]
) -> dict[str, dict[str, Any]]:
    """Apply the same dense coastline sampling to every metro footprint."""
    land = natural_earth_land(source)
    index = STRtree(land)
    for key, entry in data.items():
        bounds = [55.27, 25.20, 55.27, 25.20] if key == "ae:dubai" else entry["bounds"]
        raster = metro_land_raster(bounds, land, index)
        if raster:
            entry["land"] = raster
        else:
            entry.pop("land", None)
    return data


def compressed_payload(data: object) -> bytes:
    """Serialize geographic data to a deterministic gzip archive."""
    payload = json.dumps(data, separators=(",", ":"), sort_keys=True).encode()
    return gzip.compress(payload, mtime=0)


def compressed_chunks(data: object) -> str:
    """Encode an archive for the existing generated TypeScript assets."""
    encoded = b64encode(compressed_payload(data)).decode()
    return "\n".join(f'\t"{line}",' for line in textwrap.wrap(encoded, 112))


def write_asset(path: Path, name: str, provenance: str, data: dict[str, Any]) -> None:
    """Write a deterministic compressed TypeScript data asset."""
    chunks = compressed_chunks(data)
    path.write_text(
        provenance
        + f'\n// Generated by scripts/generate_regional_edge_boundaries.py.\nexport const {name} = [\n{chunks}\n].join("");\n'
    )


def write_world_land(source: Path, output: Path) -> None:
    """Build the worldwide land mask from Natural Earth at 12 samples per degree."""
    north, south = 84, -58
    samples = 12
    width = 360 * samples
    height = (north - south) * samples
    land = union_all(
        [
            polygon if polygon.is_valid else make_valid(polygon)
            for polygon in natural_earth_land(source)
        ]
    )
    spans = raster_spans(land, [-180, south, 180, north], width, height)
    (output / "regional-edge-world-land.json.gz").write_bytes(compressed_payload(spans))


def write_metro_asset(path: Path, data: dict[str, dict[str, Any]]) -> None:
    """Write bundled metro boundaries and their independent coastline masks."""
    write_asset(
        path,
        "metroBoundaries",
        "// Boundary data derived from Overture Maps (2026-12-16.0), © OpenStreetMap contributors, ODbL 1.0.\n"
        "// https://docs.overturemaps.org/attribution/ · https://opendatacommons.org/licenses/odbl/1-0/\n"
        "// Coastal context: Natural Earth v5.1.2 (public domain). Ashburn: U.S. Census Bureau TIGERweb.\n"
        "// London: Office for National Statistics (Open Government Licence v3.0); contains OS data © Crown copyright and database right.",
        data,
    )


if __name__ == "__main__":
    mode = (
        sys.argv[1]
        if sys.argv[1:2] and sys.argv[1] in ("--admin", "--world-land", "--metro-land")
        else None
    )
    source, output = map(Path, sys.argv[2:] if mode else sys.argv[1:])
    metro_asset = output / "regional-edge-metro-boundary-data.generated.ts"
    if mode == "--metro-land":
        chunks = re.findall(
            r'^\s*"([A-Za-z0-9+/=]+)",$', metro_asset.read_text(), re.MULTILINE
        )
        prior = json.loads(gzip.decompress(b64decode("".join(chunks), validate=True)))
        write_metro_asset(metro_asset, with_metro_land(source, prior))
        sys.exit(0)
    if mode != "--admin":
        write_world_land(source, output)
    if mode == "--world-land":
        sys.exit(0)
    (output / "regional-edge-admin-boundary-data.json.gz").write_bytes(
        compressed_payload(admin_geometry(source))
    )
    if mode != "--admin":
        write_metro_asset(metro_asset, metro_geometry(source))
