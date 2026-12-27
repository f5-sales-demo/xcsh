#!/usr/bin/env python3
# ruff: noqa: PLR2004, T201
"""Generate the bundled terrain grid. Requires Pillow.

Download the four inputs into a scratch directory using the names below:
- terrain.zip: https://naturalearth.s3.amazonaws.com/50m_raster/HYP_50M_SR.zip
- countries.geojson: https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/ne_50m_admin_0_countries.geojson
- ice.geojson: https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/ne_50m_glaciated_areas.geojson
- etopo5.dat: https://www.ngdc.noaa.gov/mgg/global/relief/ETOPO5/TOPO/ETOPO5/ETOPO5.DAT

Run this script with the directory as its sole argument and redirect stdout to
src/modes/components/regional-edge-map-terrain.ts in the coding-agent package.
Pass --bounds before the directory to generate regional-edge-country-bounds.generated.ts
from countries.geojson alone. Pass --lakes and the directory containing lakes.geojson
from https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/ne_10m_lakes.geojson
to generate regional-edge-major-lakes.ts. For --outlets, use the pinned
ne_10m_rivers_lake_centerlines.geojson and ne_10m_rivers_europe.geojson as
rivers.geojson and rivers-europe.geojson. Download the OSM sources listed in
OUTLET_OSM under their given basename from /api/0.6/{type}/{id}/full.json.
Redirect --outlets output to regional-edge-lake-outflows.generated.ts.
"""

from __future__ import annotations

import gzip
import json
import math
import sys
import textwrap
from array import array
from base64 import b64encode
from itertools import groupby, pairwise
from pathlib import Path
from typing import TYPE_CHECKING, Any
from zipfile import ZipFile

from PIL import Image, ImageDraw

if TYPE_CHECKING:
    from collections.abc import Iterator, Sequence

Point = tuple[float, float]

NORTH, SOUTH = 84, -58
WIDTH, HEIGHT = 432, 168
WATER, VEGETATION, STEPPE, DESERT, MOUNTAIN, ICE = range(6)


def ice_mask(directory: Path) -> Image.Image:
    """Rasterize the glacier polygons and the Greenland ice mask."""
    mask = Image.new("1", (WIDTH, HEIGHT))
    for file, country in [("ice.geojson", None), ("countries.geojson", "GRL")]:
        data = json.loads((directory / file).read_text())
        for feature in data["features"]:
            if country and feature["properties"]["ADM0_A3"] != country:
                continue
            geometry = feature["geometry"]
            polygons = geometry["coordinates"]
            if geometry["type"] == "Polygon":
                polygons = [polygons]
            for outer, *holes in polygons:
                if (
                    min(lat for _, lat in outer) > NORTH
                    or max(lat for _, lat in outer) < SOUTH
                ):
                    continue
                shape = Image.new("1", mask.size)
                draw = ImageDraw.Draw(shape)
                for ring, fill in [(outer, 1), *((hole, 0) for hole in holes)]:
                    draw.polygon(
                        [
                            (
                                (lon + 180) * WIDTH / 360 - 0.5,
                                (NORTH - lat) * HEIGHT / (NORTH - SOUTH) - 0.5,
                            )
                            for lon, lat in ring
                        ],
                        fill=fill,
                    )
                mask.paste(1, mask=shape)
    return mask


def classify(directory: Path) -> bytearray:  # pylint: disable=too-many-locals
    """Classify land colors using the elevation and tint rasters."""
    with (
        ZipFile(directory / "terrain.zip") as archive,
        archive.open("HYP_50M_SR.tif") as raster,
        Image.open(raster) as image,
    ):
        # This raster has 30 pixels/degree with its upper-left edge at 180°W, 90°N.
        tints = image.crop((0, (90 - NORTH) * 30, 10800, (90 - SOUTH) * 30)).resize(
            (WIDTH, HEIGHT), Image.Resampling.BOX
        )
    ice = ice_mask(directory).load()
    heights = array("h", (directory / "etopo5.dat").read_bytes())
    if sys.byteorder == "little":
        heights.byteswap()
    if len(heights) != 2160 * 4320:
        message = "Unexpected ETOPO5 grid dimensions"
        raise ValueError(message)

    def elevation(lon: float, lat: float) -> int:
        return max(0, heights[round((90 - lat) * 12) * 4320 + (round(lon * 12) % 4320)])

    colors = tints.load()
    terrain = bytearray()
    for y in range(HEIGHT):
        lat = NORTH - (y + 0.5) * (NORTH - SOUTH) / HEIGHT
        for x in range(WIDTH):
            lon = -180 + (x + 0.5) * 360 / WIDTH
            red, green, blue = colors[x, y]
            height = elevation(lon, lat)
            if ice[x, y]:
                kind = ICE
            elif (
                min(red, green, blue) >= 245
                and max(red, green, blue) - min(red, green, blue) <= 2
            ):
                kind = WATER
            elif height >= 2800 or (
                height >= 950
                and height
                - min(
                    elevation(lon + dx, lat + dy)
                    for dx, dy in [(-0.5, 0), (0.5, 0), (0, -0.5), (0, 0.5)]
                )
                >= 550
            ):
                kind = MOUNTAIN
            elif red - green >= 6 and green - blue >= 6:
                kind = DESERT
            elif green - red < 9:
                kind = STEPPE
            else:
                kind = VEGETATION
            terrain.append(kind)

    # The separate vector coastline clips the result. Supply colors for small
    # islands and coastal dots where the climate raster sampled ocean.
    padded = terrain[:]
    neighbors = sorted(
        (dx * dx + dy * dy, dx, dy)
        for dy in range(-2, 3)
        for dx in range(-2, 3)
        if dx or dy
    )
    for y in range(HEIGHT):
        for x in range(WIDTH):
            index = y * WIDTH + x
            if terrain[index] == WATER:
                padded[index] = next(
                    (
                        terrain[(y + dy) * WIDTH + (x + dx) % WIDTH]
                        for _, dx, dy in neighbors
                        if 0 <= y + dy < HEIGHT
                        and terrain[(y + dy) * WIDTH + (x + dx) % WIDTH] != WATER
                    ),
                    WATER,
                )
    return padded


def main(directory: Path) -> None:
    """Write the run-length-encoded terrain grid to stdout."""
    runs = bytearray()
    for kind, points in groupby(classify(directory)):
        count = sum(1 for _ in points)
        while count:
            length = min(count, 32)
            runs.append((kind << 5) | (length - 1))
            count -= length

    print("""// Generated by scripts/generate_regional_edge_terrain.py.
// Natural Earth cross-blended elevation tints (HYP_50M_SR), 1:50m v5.1.2
// countries and glaciers (public domain), and NOAA ETOPO5 (doi:10.7289/V5D798BF).
// The equirectangular grid shares the coastline's longitude extent and latitude crop.
// Each byte stores a terrain class in the upper three bits and run length minus one
// in the lower five. Classes: ocean, vegetation, steppe, desert, mountains, ice.""")
    print(f"export const terrainWidth = {WIDTH};")
    print(f"export const terrainHeight = {HEIGHT};")
    print("export const terrainRuns = [")
    for line in textwrap.wrap(b64encode(runs).decode("ascii"), 112):
        print(f'\t"{line}",')
    print('].join("");')


def country_bounds(directory: Path) -> None:
    """Frame the main territory, excluding distant overseas polygons."""
    data = json.loads((directory / "countries.geojson").read_text())
    bounds = {}
    for feature in data["features"]:
        props = feature["properties"]
        code = props["ISO_A2_EH"]
        if len(code) != 2 or not code.isalpha():
            continue
        geometry = feature["geometry"]
        polygons = geometry["coordinates"]
        if geometry["type"] == "Polygon":
            polygons = [polygons]
        label_x = props["LABEL_X"]
        points = [
            (lon, lat)
            for outer, *_ in polygons
            if any(abs(lon - label_x) < 48 for lon, _ in outer)
            for lon, lat in outer
            if abs(lon - label_x) < 80
        ]
        if points:
            xs, ys = zip(*points, strict=True)
            bounds[code] = [min(xs), min(ys), max(xs), max(ys)]
    # Keep the contiguous US in a readable view of the connected regional edges.
    bounds["US"] = [-125, 24, -66, 50]
    bounds["FR"] = [-5, 41, 10, 52]
    print("// Natural Earth 1:50m admin-0 countries v5.1.2 (public domain).")
    print("// Generated by scripts/generate_regional_edge_terrain.py --bounds.")
    print(
        "// biome-ignore-all lint/suspicious/noApproximativeNumericConstant: These numbers are geographic coordinates."
    )
    print(
        "export const countryBounds: Readonly<Record<string, readonly [number, number, number, number]>> = {"
    )
    for code, box in sorted(bounds.items()):
        print(f"\t{code}: [{', '.join(str(round(v, 3)) for v in box)}],")
    print("};")


def ring_area_km2(ring: Sequence[Point]) -> float:
    """Area on the sphere, with longitude differences wrapped at the dateline."""
    total = 0.0
    for (x1, y1), (x2, y2) in pairwise(ring):
        longitude_delta = math.radians((x2 - x1 + 180) % 360 - 180)
        total += longitude_delta * (
            math.sin(math.radians(y1)) + math.sin(math.radians(y2))
        )
    return abs(total) * 6371.0088**2 / 2


def lake_raster(polygons: Sequence[Sequence[Sequence[Point]]]) -> dict[str, Any]:  # pylint: disable=too-many-locals
    """Rasterize lake coverage into horizontal spans."""
    points = [point for outer, *_ in polygons for point in outer]
    xs, ys = zip(*points, strict=True)
    west, south, east, north = [
        round(value, 6) for value in (min(xs), min(ys), max(xs), max(ys))
    ]
    width = math.ceil((east - west) * 80)
    height = math.ceil((north - south) * 80)
    mask = Image.new("1", (width, height))
    for outer, *holes in polygons:
        polygon = Image.new("1", mask.size)
        draw = ImageDraw.Draw(polygon)
        for ring, fill in [(outer, 1), *((hole, 0) for hole in holes)]:
            draw.polygon(
                [
                    (
                        (x - west) * width / (east - west) - 0.5,
                        (north - y) * height / (north - south) - 0.5,
                    )
                    for x, y in ring
                ],
                fill=fill,
            )
        mask.paste(1, mask=polygon)

    pixels = mask.load()
    spans = []
    for row in range(height):
        edges, filled = [], 0
        for col in range(width):
            pixel = pixels[col, row]
            if pixel != filled:
                edges.append(col)
                filled = pixel
        if filled:
            edges.append(width)
        spans.append(edges)
    return {"bounds": [west, south, east, north], "width": width, "spans": spans}


# Water surfaces between lakes in the Great Lakes, Nile, and Nelson systems.
CONNECTING_WATER = {
    "Lake Saint Clair",
    "St. Marys River",
    "Lake Kyoga",
    "Lake Manitoba",
}

# Natural Earth rivernum values are stable within the pinned v5.1.2 sources.
OUTLET_RIVERS = {
    "rivers.geojson": {
        89,  # St. Clair
        4,
        5,
        9,
        14,
        16,
        17,
        19,
        20,  # Victoria and Albert to the Mediterranean
        41,
        43,
        45,
        682,
        702,  # Tanganyika and Mweru to the Atlantic via the Congo
        28,
        32,
        113,  # Baikal, Angara, and Yenisey to the Kara Sea
        34,
        39,  # Great Bear, Great Slave and Athabasca to the Beaufort Sea
        70,
        71,  # Malawi, Shire, and Zambezi to the Indian Ocean
        275,
        629,  # Winnipeg and Reindeer to Hudson Bay
        168,
        174,  # Ladoga and Onega to the Baltic
        104,
        159,
        176,
        244,  # Sobradinho, Nicaragua, Volta, and Smallwood
    },
    "rivers-europe.geojson": {405632, 407848},  # Göta and Vuoksi (Vänern and Saimaa)
}

# Supplemental mapped centerlines used where the Natural Earth routes are
# absent or end short of the next water body.
# basename: (OSM element type, id, version)
OUTLET_OSM = {
    "stlawrence": ("relation", 6122656, 43),
    "detroit": ("relation", 7730524, 16),
    "niagara": ("relation", 2245991, 21),
    "greatbear": ("relation", 9175104, 8),
    "rochers": ("relation", 11777761, 8),
    "reindeer": ("relation", 15089895, 1),
    "koukdjuak": ("way", 391831634, 7),
    "waterhen": ("relation", 15070817, 3),
    "fairford": ("relation", 15046611, 1),
    "dauphin": ("relation", 15046592, 3),
}


def major_lakes(directory: Path) -> None:
    """Write the largest lakes and their connecting water rasters."""
    features = json.loads((directory / "lakes.geojson").read_text())["features"]
    rasters = []
    for feature in features:
        geometry = feature["geometry"]
        if not geometry:
            continue
        polygons = geometry["coordinates"]
        if geometry["type"] == "Polygon":
            polygons = [polygons]
        area = sum(
            ring_area_km2(outer) - sum(map(ring_area_km2, holes))
            for outer, *holes in polygons
        )
        if area >= 5000 or feature["properties"]["name"] in CONNECTING_WATER:
            rasters.append(lake_raster(polygons))

    payload = gzip.compress(
        json.dumps(rasters, separators=(",", ":")).encode(), mtime=0
    )
    print("""// Natural Earth 1:10m lakes v5.1.2 (public domain), >=5,000 km² and selected connecting waters.
// Generated by scripts/generate_regional_edge_terrain.py --lakes.
// Each lake is a geographic raster of horizontal water spans.
export const majorLakeData = [""")
    for line in textwrap.wrap(b64encode(payload).decode("ascii"), 112):
        print(f'	"{line}",')
    print('].join("");')


def packed_path(points: Sequence[Point]) -> list[float] | None:
    """Round a river path and prefix it with its bounds."""
    coords = [(round(x, 6), round(y, 6)) for x, y in points]
    if len(set(coords)) < 2:
        return None
    xs, ys = zip(*coords, strict=True)
    return [min(xs), min(ys), max(xs), max(ys)] + [
        value for point in coords for value in point
    ]


def osm_outlets(directory: Path) -> Iterator[list[Point]]:
    """Read main channels from the pinned OpenStreetMap snapshots."""
    for key, (kind, number, version) in OUTLET_OSM.items():
        elements = json.loads((directory / (key + ".json")).read_text())["elements"]
        data = {(element["type"], element["id"]): element for element in elements}
        source = data[kind, number]
        if source["version"] != version:
            message = f"Expected OSM {kind} {number} version {version}, received {source['version']}"
            raise ValueError(message)
        if kind == "way":
            ways = [number]
        else:
            ways = [
                member["ref"]
                for member in source["members"]
                if member["type"] == "way" and member["role"] in {"main_stream", ""}
            ]
            if key == "stlawrence":
                # This mapped branch closes the main-stream gap at Montréal.
                ways.append(118630155)
        for way in ways:
            nodes = [data["node", node] for node in data["way", way]["nodes"]]
            yield [(node["lon"], node["lat"]) for node in nodes]


def lake_outflows(directory: Path) -> None:
    """Write a layer of the mapped outflows and lake connectors."""
    paths: list[list[float]] = []
    for filename, numbers in OUTLET_RIVERS.items():
        features = json.loads((directory / filename).read_text())["features"]
        selected = set()
        for feature in features:
            number = feature["properties"]["rivernum"]
            geometry = feature["geometry"]
            if number not in numbers or not geometry:
                continue
            selected.add(number)
            lines = (
                [geometry["coordinates"]]
                if geometry["type"] == "LineString"
                else geometry["coordinates"]
            )
            paths.extend(path for line in lines if (path := packed_path(line)))
        if selected != numbers:
            message = f"Missing Natural Earth river numbers in {filename}: {sorted(numbers - selected)}"
            raise ValueError(message)
    paths.extend(path for line in osm_outlets(directory) if (path := packed_path(line)))

    payload = gzip.compress(json.dumps(paths, separators=(",", ":")).encode(), mtime=0)
    print("""// Main lake outlets derived from Natural Earth 1:10m rivers v5.1.2 (public domain).
// Supplemental channels: © OpenStreetMap contributors, ODbL 1.0.
// https://www.openstreetmap.org/copyright
// Generated by scripts/generate_regional_edge_terrain.py --outlets.
export const lakeOutflowData = [""")
    for line in textwrap.wrap(b64encode(payload).decode("ascii"), 112):
        print(f'	"{line}",')
    print('].join("");')


if __name__ == "__main__":
    if sys.argv[1] == "--bounds":
        country_bounds(Path(sys.argv[2]))
    elif sys.argv[1] == "--lakes":
        major_lakes(Path(sys.argv[2]))
    elif sys.argv[1] == "--outlets":
        lake_outflows(Path(sys.argv[2]))
    else:
        main(Path(sys.argv[1]))
