#!/usr/bin/env python3
# ruff: noqa: PLR2004, T201
"""Extract inland water for the bundled PoP metros from Overture Base PMTiles.

Requires mapbox-vector-tile, numpy, pmtiles and Shapely. Pass the generated
regional-edge-metro-boundary-data.generated.ts and the output regional-edge-water-data.generated.ts.
Only tile ranges around the public city bounds are fetched. The release is pinned.
Use --base with the existing generated asset to reuse its detailed patches while
building any needed wider coverage. Pass --canada and an output path to build
the separately filtered Toronto and Montréal country snapshot.
"""

from __future__ import annotations

import gzip
import json
import math
import re
import sys
import textwrap
from argparse import ArgumentParser
from base64 import b64decode, b64encode
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.request import Request, urlopen

import numpy as np
from mapbox_vector_tile import decode
from mapbox_vector_tile.Mapbox import vector_tile_pb2
from pmtiles.reader import Reader
from shapely import contains_xy, line_merge, make_valid, prepare, transform, union_all
from shapely.geometry import box, shape

if TYPE_CHECKING:
    from collections.abc import Iterator, Sequence

    from numpy.typing import NDArray
    from shapely.geometry.base import BaseGeometry

    WaterFeature = tuple[str, BaseGeometry, dict[str, Any]]

WaterAsset = dict[str, Any]

RELEASE = "2026-12-16.0"
ATLAS = f"https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles/{RELEASE}/base.pmtiles"
WATER_TYPES = {"lake", "reservoir", "river", "canal", "stream"}
CANADA_WATER_TYPES = {"lake", "reservoir", "river", "water"}
CANADA_BOUNDS = [-81, 42, -72, 47]
CANADA_KM_PER_DEGREE = np.array([111.2 * math.cos(math.radians(44.5)), 111.2])
CANADA_KM2_PER_DEGREE2 = float(np.prod(CANADA_KM_PER_DEGREE))
CREEK_NAME = re.compile(r"\b(?:creeks?|brooks?|ruisseaux?)\b", re.IGNORECASE)
# Named main channels that can be distinguished at the country map scale.
CANADA_MAIN_RIVER = re.compile(
    r"\b(?:ottawa|outaouais|rideau|trent|richelieu|gatineau|petawawa|madawaska|"
    r"saint[- .]maurice|grand river|french river|rivi[eè]re des fran[çc]ais)\b",
    re.IGNORECASE,
)
EXCLUDED_CLASSES = {"ditch", "drain", "fishpond", "wastewater"}
TILE_ZOOM = 11
PATCH_WIDTH = 320
PATCH_HEIGHT = 224

# Scale the same public city-centered patch in fixed 0.5 steps where a site view
# needs room around the public city outline.
WIDE_COVERAGE = {
    "ae:dubai": (1.5, 1.5),
    "br:sao paulo": (2.5, 1.5),
    "ca:montreal": (2, 2),
    "ca:toronto": (1.5, 1.5),
    "de:frankfurt": (2, 1),
    "es:madrid": (2, 1.5),
    "fr:paris": (1.5, 1),
    "gb:london": (2.5, 2.5),
    "hk:hong kong": (1.5, 1),
    "id:jakarta": (3.5, 2.5),
    "il:tel aviv": (3, 2),
    "in:chennai": (2, 1.5),
    "in:mumbai": (1.5, 1),
    "it:milan": (1.5, 1),
    "jp:osaka": (1.5, 1),
    "jp:tokyo": (2.5, 2.5),
    "kr:seoul": (2.5, 1.5),
    "mx:queretaro": (1.5, 1),
    "nl:amsterdam": (1.5, 1),
    "pt:lisbon": (1.5, 1),
    "se:stockholm": (2.5, 1.5),
    "sg:singapore": (1.5, 1.5),
    "us:atlanta": (1.5, 1),
    "us:chicago": (1.5, 1),
    "us:dallas": (2, 1),
    "us:new york": (2, 1.5),
    "us:san jose": (2, 1.5),
    "us:seattle": (1.5, 1),
}


@lru_cache(maxsize=192)
def read_range(offset: int, size: int) -> bytes:
    """Read one byte range from the pinned public PMTiles archive."""
    header = {"Range": f"bytes={offset}-{offset + size - 1}"}
    request = Request(ATLAS, headers=header)  # noqa: S310 - the archive URL is a pinned HTTPS constant.
    with urlopen(request, timeout=45) as response:  # noqa: S310
        data = response.read(size + 1)
    if response.status != 206 or len(data) != size:
        message = f"Unexpected range response at byte {offset}"
        raise ValueError(message)
    return data


def load_metros(path: Path) -> dict[str, Any]:
    """Decode the metro bounds asset produced by the boundary generator."""
    encoded = "".join(
        re.findall(r'^\s+"([A-Za-z0-9+/=]+)",', path.read_text(), re.MULTILINE)
    )
    return json.loads(gzip.decompress(b64decode(encoded)))


def extraction_bounds(metro: dict[str, Any]) -> list[float]:
    """Calculate the detailed water footprint for the selected metro."""
    west, south, east, north = metro.get("bounds") or metro["land"]["bounds"]
    x, y = (west + east) / 2, (south + north) / 2
    width, height = (east - west, north - south) if "bounds" in metro else (0.36, 0.2)
    # Allow for terminal aspect ratios and some context beyond the usual city frame.
    dx = max(0.8, height * 4, width * 1.55) / 2
    dy = max(0.5, height * 1.65, dx * 0.85) / 2
    return [round(value, 6) for value in (x - dx, y - dy, x + dx, y + dy)]


def world_tile(lon: float, lat: float, zoom: int) -> tuple[int, int]:
    """Project a geographic point into a Web Mercator tile."""
    scale = 2**zoom
    x = (lon + 180) / 360
    y = (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2
    return math.floor(x * scale), math.floor(y * scale)


def tiles(bounds: Sequence[float], zoom: int) -> list[tuple[int, int]]:
    """Find all tiles overlapping the extraction bounds."""
    west, south, east, north = bounds
    first_x, first_y = world_tile(west, north, zoom)
    last_x, last_y = world_tile(east, south, zoom)
    return [
        (x, y) for x in range(first_x, last_x + 1) for y in range(first_y, last_y + 1)
    ]


def fetch_tile(  # pylint: disable=too-many-locals
    reader: Reader, tile: tuple[int, int], zoom: int, regional: bool = False
) -> list[WaterFeature]:
    """Decode and reproject water features from a base-layer tile."""
    tx, ty = tile
    payload = reader.get(zoom, tx, ty)
    if payload is None:
        return []
    tile_data = vector_tile_pb2.tile.FromString(gzip.decompress(payload))
    source = next((layer for layer in tile_data.layers if layer.name == "water"), None)
    if source is None:
        return []
    # Decode the water features only, leaving out vector geometry from other layers
    # and categories that cannot contribute to the rendered metro map.
    allowed = CANADA_WATER_TYPES if regional else WATER_TYPES
    keys = source.keys
    values = source.values
    filtered = vector_tile_pb2.tile()
    layer = filtered.layers.add()
    layer.CopyFrom(source)
    del layer.features[:]
    for feature in source.features:
        if feature.type not in (2, 3):
            continue
        tags = {
            keys[k]: values[v].string_value
            for k, v in zip(feature.tags[::2], feature.tags[1::2], strict=True)
        }
        subtype = tags.get("subtype")
        if subtype not in allowed or tags.get("class") in EXCLUDED_CLASSES:
            continue
        if feature.type == 2 and subtype == "stream" and not tags.get("@name"):
            continue
        if regional and (
            tags.get("class") == "stream" or CREEK_NAME.search(tags.get("@name", ""))
        ):
            continue
        layer.features.add().CopyFrom(feature)
    water = decode(
        filtered.SerializeToString(), default_options={"y_coord_down": True}
    )["water"]
    extent = water["extent"]
    n = 2**zoom

    def to_lonlat(coords: NDArray) -> NDArray:
        x, y = coords.T
        lon = ((tx + x / extent) / n) * 360 - 180
        lat = np.degrees(np.arctan(np.sinh(np.pi * (1 - 2 * ((ty + y / extent) / n)))))
        return np.column_stack((lon, lat))

    features = []
    # At this latitude, both tile axes have about the same ground scale.
    tile_unit_km = CANADA_KM_PER_DEGREE[0] * 360 / (n * extent)
    for feature in water["features"]:
        kind = feature["geometry"]["type"]
        category = "area" if "Polygon" in kind else "line"
        geometry = shape(feature["geometry"])
        if regional and category == "area" and geometry.area * tile_unit_km**2 < 1:
            continue
        geometry = transform(geometry, to_lonlat)
        if not geometry.is_valid:
            geometry = make_valid(geometry)
        features.append((category, geometry, feature["properties"]))
    return features


def line_paths(
    geometry: BaseGeometry, minimum_length: float = 0.0008
) -> list[list[float]]:
    """Simplify lines and include their geographic bounds."""
    if geometry.is_empty or geometry.length < minimum_length:
        return []
    if geometry.geom_type == "LineString":
        line = geometry.simplify(0.00023)
        coords = [(round(lon, 5), round(lat, 5)) for lon, lat in line.coords]
        if len(set(coords)) < 2:
            return []
        return [
            [round(value, 5) for value in line.bounds]
            + [value for point in coords for value in point]
        ]
    if hasattr(geometry, "geoms"):
        return [
            path
            for member in geometry.geoms
            for path in line_paths(member, minimum_length)
        ]
    return []


def water_raster(
    surface: BaseGeometry, bounds: Sequence[float], width: int, height: int
) -> list[list[int]]:
    """Sample water coverage at raster pixel centers."""
    west, south, east, north = bounds
    prepare(surface)
    x = west + (np.arange(width) + 0.5) * (east - west) / width
    y = north - (np.arange(height) + 0.5) * (north - south) / height
    cells = contains_xy(surface, x[np.newaxis, :], y[:, np.newaxis])
    edges = np.diff(cells, axis=1, prepend=False, append=False)
    return [np.flatnonzero(row).tolist() for row in edges]


def water_features(
    reader: Reader, bounds: Sequence[float], zoom: int, regional: bool = False
) -> Iterator[WaterFeature]:
    """Read tiles in order and clip their features to the map frame."""
    frame = box(*bounds)
    with ThreadPoolExecutor(max_workers=6) as pool:
        for features in pool.map(
            lambda tile: fetch_tile(reader, tile, zoom, regional), tiles(bounds, zoom)
        ):
            for kind, geometry, properties in features:
                if not geometry.is_empty and frame.intersects(geometry):
                    clipped = (
                        geometry.intersection(frame, grid_size=0.0001)
                        if regional
                        else geometry.intersection(frame)
                    )
                    if regional:
                        clipped = clipped.simplify(0.002)
                    yield kind, clipped, properties


def metro_water(
    reader: Reader,
    bounds: list[float],
    zoom: int = TILE_ZOOM,
    width: int = PATCH_WIDTH,
    height: int = PATCH_HEIGHT,
) -> WaterAsset:
    """Build a water raster and line layer for one metro footprint."""
    areas: list[BaseGeometry] = []
    lines: list[BaseGeometry] = []
    for kind, geometry, _ in water_features(reader, bounds, zoom):
        (areas if kind == "area" else lines).append(geometry)
    surface = union_all(areas)
    waterways = line_merge(union_all(lines))
    if not surface.is_empty:
        waterways = waterways.difference(surface.buffer(0.00016))
    return {
        "bounds": bounds,
        "width": width,
        "spans": water_raster(surface, bounds, width, height),
        "paths": line_paths(waterways),
    }


def large_surfaces(
    areas: list[BaseGeometry], min_area_km2: float
) -> list[BaseGeometry]:
    """Dissolve adjacent fragments and filter by geographic area."""
    dissolved = union_all(areas, grid_size=0.0001)
    pieces = dissolved.geoms if hasattr(dissolved, "geoms") else [dissolved]
    return [
        piece for piece in pieces if piece.area * CANADA_KM2_PER_DEGREE2 >= min_area_km2
    ]


def canada_water(reader: Reader) -> WaterAsset:
    """Build the larger water bodies and main channels near Toronto and Montréal."""
    lakes: list[BaseGeometry] = []
    river_surfaces: list[BaseGeometry] = []
    river_lines: dict[str, list[BaseGeometry]] = defaultdict(list)
    for kind, geometry, props in water_features(
        reader, CANADA_BOUNDS, 9, regional=True
    ):
        subtype = props.get("subtype")
        if kind == "area":
            (river_surfaces if subtype == "river" else lakes).append(geometry)
        elif (
            subtype == "river"
            and (name := props.get("@name"))
            and CANADA_MAIN_RIVER.search(name)
        ):
            river_lines[name.casefold()].append(geometry)

    # Keep substantial water bodies and river polygons that survive the country scale.
    surface = union_all(
        large_surfaces(lakes, 60) + large_surfaces(river_surfaces, 8), grid_size=0.0001
    )
    channels = []
    for segments in river_lines.values():
        channel = line_merge(union_all(segments, grid_size=0.0001))
        if (
            transform(channel, lambda coords: coords * CANADA_KM_PER_DEGREE).length
            >= 45
        ):
            channels.append(channel)
    waterways = line_merge(union_all(channels, grid_size=0.0001))
    width, height = 864, 480
    return {
        "bounds": CANADA_BOUNDS,
        "width": width,
        "spans": water_raster(surface, CANADA_BOUNDS, width, height),
        "paths": line_paths(waterways, minimum_length=0.02),
    }


def write_canada_asset(output: Path) -> None:
    """Write the separate Toronto and Montréal water asset."""
    entry = canada_water(Reader(read_range))
    payload = gzip.compress(
        json.dumps(entry, separators=(",", ":"), sort_keys=True).encode(), mtime=0
    )
    lines = "\n".join(
        f'\t"{line}",' for line in textwrap.wrap(b64encode(payload).decode(), 112)
    )
    output.write_text(
        f"// Southern Ontario and Québec water from Overture Maps Base PMTiles ({RELEASE}).\n"
        "// © OpenStreetMap contributors. ODbL 1.0: https://www.openstreetmap.org/copyright\n"
        "// Generated by scripts/generate_regional_edge_water.py --canada.\n"
        "export const canadaWaterData = [\n" + lines + '\n].join("");\n'
    )


def load_water_data(path: Path) -> dict[str, WaterAsset]:
    """Decode an earlier generated water asset for build reuse."""
    text = path.read_text()
    entries = re.findall(
        r'^\t"([^"]+)": \[\n(.*?)^\t\]\.join\(""\),$', text, re.MULTILINE | re.DOTALL
    )
    if not entries:
        return load_metros(path)
    return {
        key: json.loads(
            gzip.decompress(
                b64decode("".join(re.findall(r'"([A-Za-z0-9+/=]+)"', body)))
            )
        )
        for key, body in entries
    }


def expanded_bounds(bounds: Sequence[float], scale: tuple[float, float]) -> list[float]:
    """Expand a footprint around the same geographic center."""
    west, south, east, north = bounds
    x, y = (west + east) / 2, (south + north) / 2
    dx = (east - west) * scale[0] / 2
    dy = (north - south) * scale[1] / 2
    return [round(value, 6) for value in (x - dx, y - dy, x + dx, y + dy)]


def write_asset(metros_path: Path, output: Path, base: Path | None = None) -> None:
    """Write detailed and expanded water coverage for the configured metros."""
    metros = load_metros(metros_path)
    previous = load_water_data(base) if base else {}
    reader = Reader(read_range)
    data = {}
    for metro, entry in sorted(metros.items()):
        water = previous.get(metro) or metro_water(reader, extraction_bounds(entry))
        scale = WIDE_COVERAGE.get(metro)
        if scale:
            bounds = expanded_bounds(water["bounds"], scale)
            if water.get("wide", {}).get("bounds") != bounds:
                span = bounds[2] - bounds[0]
                zoom = 9 if span > 3.5 else 10
                width = min(768, math.ceil(PATCH_WIDTH * scale[0]))
                height = min(544, math.ceil(PATCH_HEIGHT * scale[1]))
                water["wide"] = metro_water(reader, bounds, zoom, width, height)
        data[metro] = water
        print(
            f"{metro}: {'extended' if scale else 'detailed'}",
            file=sys.stderr,
            flush=True,
        )
    entries = []
    for metro, entry in data.items():
        payload = b64encode(
            gzip.compress(
                json.dumps(entry, separators=(",", ":"), sort_keys=True).encode(),
                mtime=0,
            )
        ).decode()
        lines = "\n".join(f'\t\t"{line}",' for line in textwrap.wrap(payload, 112))
        entries.append(f'\t"{metro}": [\n{lines}\n\t].join(""),')
    output.write_text(
        f"// Inland water derived from Overture Maps Base PMTiles ({RELEASE}), © OpenStreetMap contributors.\n"
        "// ODbL 1.0: https://opendatacommons.org/licenses/odbl/1-0/\n"
        "// Attribution: https://docs.overturemaps.org/attribution/\n"
        "// Generated by scripts/generate_regional_edge_water.py.\n"
        "export const metroWaterData: Readonly<Record<string, string>> = {\n"
        + "\n".join(entries)
        + "\n};\n"
    )


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("metros", type=Path, nargs="?")
    parser.add_argument("output", type=Path)
    parser.add_argument("--base", type=Path)
    parser.add_argument("--canada", action="store_true")
    options = parser.parse_args()
    if options.canada:
        write_canada_asset(options.output)
    elif options.metros:
        write_asset(options.metros, options.output, options.base)
    else:
        parser.error("metros is required to generate metro water data")
