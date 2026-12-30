import { setImmediate as yieldToInput } from "node:timers/promises";
import { getCellDimensions, Image, TERMINAL } from "@f5-sales-demo/pi-tui";
import type { SettingValue } from "../config/settings-schema";
import { type Theme, theme } from "../modes/theme/theme";
import type { RegionalEdge } from "../services/regional-edges";
import {
	type BoundaryFrame,
	lakeOutflowLayer,
	type MetroLand,
	majorLakeRasters,
	regionalEdgeWaterColor as ocean,
	type ProjectedBoundary,
	projectBoundaries,
	type WaterFrame,
	waterForViewport,
} from "./regional-edge-boundaries";
import {
	atlasBounds,
	fitMercatorFrame,
	fitNorthAnchoredFrame,
	type MapBounds,
	mapAspect,
	projectLatitude,
	unprojectLatitude,
	worldBounds,
} from "./regional-edge-geography";
import { regionalEdgeLand } from "./regional-edge-map-land";
import { RegionalEdgeMapRaster } from "./regional-edge-map-raster";
import { terrainHeight, terrainRuns, terrainWidth } from "./regional-edge-map-terrain";

export type RegionalEdgeMapStyle = SettingValue<"tui.regionalEdgeMapStyle">;
type MapStyle = "ascii" | Exclude<RegionalEdgeMapStyle, "auto">;

export interface MapImageCutout {
	left: number;
	width: number;
	rows: number;
}

interface MapViewport {
	framed?: boolean;
	cutout?: MapImageCutout;
	bounds?: MapBounds;
	keepCenter?: boolean;
	maxRows?: number;
	boundaries?: readonly BoundaryFrame[];
	moving?: boolean;
	land?: MetroLand;
	water?: WaterFrame;
}

const { north, south, width: landWidth } = regionalEdgeLand;
const worldLand: MetroLand = {
	bounds: atlasBounds,
	width: landWidth,
	get spans() {
		return regionalEdgeLand.spans;
	},
};
const shadeSteps = 16;
const brailleDots = [1, 8, 2, 16, 4, 32, 64, 128] as const;
const blocks = " ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█";
const asciiLand = " .:+#";
type Rgb = [number, number, number];
const ocean256: Rgb = [0, 0, 95];
const popGreen: Rgb = [150, 255, 108];
const markerOpacity = [1, 0.65, 0.38] as const;
const terrainColors: Rgb[] = [
	ocean,
	[93, 101, 99], // Vegetation
	[99, 101, 98], // Steppe
	[112, 108, 101], // Desert
	[110, 109, 114], // Mountains
	[218, 223, 228], // Ice
];
const vegetation = terrainColors[1]!;

interface MapCell {
	glyph: string;
	ink: number;
	paper: number;
}

interface Coastline {
	bounds: MapBounds;
	land: MetroLand;
	columns: number;
	rows: number;
	quadrants?: MapCell[];
	braille: MapCell[];
	coverage: number[];
	terrain: Rgb[];
	dots: { color: Rgb; coverage: number }[];
	latitudeEdges: number[];
	lakeDots: Uint8Array;
	outlets: ProjectedBoundary[];
}

let lastCoastline: Coastline | undefined;
let terrainGrid: Uint8Array | undefined;
interface LandIntegral {
	width: number;
	height: number;
	stride: number;
	sums: Uint32Array;
}
const integrals = new WeakMap<MetroLand, LandIntegral>();

function landIntegral(land: MetroLand): LandIntegral {
	const cached = integrals.get(land);
	if (cached) return cached;
	const { width, spans } = land;
	const height = spans.length;
	const stride = width + 1;
	const sums = new Uint32Array(stride * (height + 1));
	for (const [row, edges] of spans.entries()) {
		let edge = 0;
		let filled = 0;
		let rowSum = 0;
		for (let col = 0; col < width; col++) {
			if (col === edges[edge]) {
				filled = 1 - filled;
				edge++;
			}
			rowSum += filled;
			sums[(row + 1) * stride + col + 1] = sums[row * stride + col + 1]! + rowSum;
		}
	}
	const result = { width, height, stride, sums };
	integrals.set(land, result);
	return result;
}

/** Interpolate the summed area so samples can land between source pixels. */
function summedArea({ width, height, stride, sums }: LandIntegral, x: number, y: number): number {
	const col = Math.min(width - 1, Math.floor(x));
	const row = Math.min(height - 1, Math.floor(y));
	const dx = x - col;
	const dy = y - row;
	const index = row * stride + col;
	const top = sums[index]! * (1 - dx) + sums[index + 1]! * dx;
	const bottom = sums[index + stride]! * (1 - dx) + sums[index + stride + 1]! * dx;
	return top * (1 - dy) + bottom * dy;
}

function rasterArea(sum: LandIntegral, x: number, y: number, dx: number, dy: number): number {
	const left = Math.max(0, x);
	const top = Math.max(0, y);
	const right = Math.min(sum.width, x + dx);
	const bottom = Math.min(sum.height, y + dy);
	if (right <= left || bottom <= top) return 0;
	return (
		summedArea(sum, right, bottom) -
		summedArea(sum, left, bottom) -
		summedArea(sum, right, top) +
		summedArea(sum, left, top)
	);
}

function shadeQuadrants(samples: readonly number[], mean: number): MapCell {
	const sum = samples.reduce((total, value) => total + value, 0);
	let best = (sum * sum) / 4;
	let mask = 0;
	let ink = 0;
	let paper = mean;
	// Each glyph can represent two shades. Try each partition once, including uniform paper above.
	for (let candidate = 1; candidate < 8; candidate++) {
		let count = 0;
		let inkSum = 0;
		for (const [index, value] of samples.entries()) {
			if ((candidate & (1 << index)) === 0) continue;
			count++;
			inkSum += value;
		}
		const paperSum = sum - inkSum;
		const score = (inkSum * inkSum) / count + (paperSum * paperSum) / (4 - count);
		if (score <= best) continue;
		best = score;
		mask = candidate;
		ink = Math.round(inkSum / count);
		paper = Math.round(paperSum / (4 - count));
	}
	// Using paper for the lighter lower edge fills the gaps introduced by terminal line spacing.
	if ((mask & 4) !== 0 && ink > paper) {
		mask ^= 15;
		[ink, paper] = [paper, ink];
	}
	return { glyph: blocks[mask]!, ink, paper };
}

function unpackTerrain(): Uint8Array {
	const grid = new Uint8Array(terrainWidth * terrainHeight);
	let start = 0;
	for (const run of Buffer.from(terrainRuns, "base64")) {
		const end = start + (run & 31) + 1;
		grid.fill(run >> 5, start, end);
		start = end;
	}
	return grid;
}

type TerrainSum = [red: number, green: number, blue: number, weight: number];

interface TerrainColumn {
	indexes: number[];
	weights: number[];
	rows: TerrainSum[];
}

/** Reuse each horizontal half of the tent filter across neighboring screen rows. */
function terrainSampler(grid: Uint8Array, radiusX: number) {
	const columns: TerrainColumn[] = [];
	return (column: number, x: number, y: number, radiusY: number): Rgb => {
		let sample = columns[column];
		if (!sample) {
			const indexes: number[] = [];
			const weights: number[] = [];
			for (let col = Math.ceil(x - radiusX); col <= x + radiusX; col++) {
				indexes.push((col + terrainWidth) % terrainWidth);
				weights.push(1 - Math.abs(col - x) / radiusX);
			}
			sample = columns[column] = { indexes, weights, rows: [] };
		}
		let red = 0;
		let green = 0;
		let blue = 0;
		let total = 0;
		const last = Math.min(terrainHeight - 1, Math.floor(y + radiusY));
		for (let row = Math.max(0, Math.ceil(y - radiusY)); row <= last; row++) {
			let sum = sample.rows[row];
			if (!sum) {
				sum = sample.rows[row] = [0, 0, 0, 0];
				const offset = row * terrainWidth;
				for (let i = 0; i < sample.indexes.length; i++) {
					const kind = grid[offset + sample.indexes[i]!];
					if (!kind) continue;
					const [r, g, b] = terrainColors[kind]!;
					const weight = sample.weights[i]!;
					sum[0] += r * weight;
					sum[1] += g * weight;
					sum[2] += b * weight;
					sum[3] += weight;
				}
			}
			const vertical = 1 - Math.abs(row - y) / radiusY;
			red += sum[0] * vertical;
			green += sum[1] * vertical;
			blue += sum[2] * vertical;
			total += sum[3] * vertical;
		}
		return total ? [red / total, green / total, blue / total] : vegetation;
	};
}

function buildCoastline(columns: number, rows: number, bounds: MapBounds, land: MetroLand): Coastline {
	const cached = lastCoastline;
	if (
		cached?.columns === columns &&
		cached.rows === rows &&
		cached.land === land &&
		bounds.every((value, i) => cached.bounds[i] === value)
	)
		return cached;
	const sums = landIntegral(land);
	terrainGrid ??= unpackTerrain();
	const grid = terrainGrid;
	const terrain: Coastline["terrain"] = [];
	const dots: Coastline["dots"] = [];
	const [west, bottom, east, top] = land.bounds;
	const longitudePerPixel = (east - west) / sums.width;
	const latitudePerPixel = (top - bottom) / sums.height;
	const extendsPastLand = bounds[0] < west || bounds[1] < bottom || bounds[2] > east || bounds[3] > top;
	const atlas = land !== worldLand && extendsPastLand ? landIntegral(worldLand) : undefined;
	const [atlasWest, atlasSouth, atlasEast, atlasNorth] = worldLand.bounds;
	const scaleX = atlas ? (longitudePerPixel * atlas.width) / (atlasEast - atlasWest) : 0;
	const scaleY = atlas ? (latitudePerPixel * atlas.height) / (atlasNorth - atlasSouth) : 0;
	const offsetX = ((west - atlasWest) / longitudePerPixel) * scaleX;
	const offsetY = ((atlasNorth - top) / latitudePerPixel) * scaleY;
	const originX = (bounds[0] - west) / longitudePerPixel;
	const endX = (bounds[2] - west) / longitudePerPixel;
	const dx = (endX - originX) / (columns * 2);
	const projectedTop = projectLatitude(bounds[3]);
	const projectedStep = (projectedTop - projectLatitude(bounds[1])) / (rows * 4);
	// Source rasters are geographic. Each screen dot covers a different latitude interval.
	const latitudeEdges = Array.from({ length: rows * 4 + 1 }, (_, i) =>
		unprojectLatitude(projectedTop - i * projectedStep),
	);
	const lakeDots = new Uint8Array(columns * rows * brailleDots.length);
	const gridBounds = { bounds, columns, latitudeEdges };
	for (const lake of majorLakeRasters()) addWaterCoverage(gridBounds, lake, lakeDots);
	const sourceRows = latitudeEdges.map(latitude => (top - latitude) / latitudePerPixel);
	const terrainScaleX = (longitudePerPixel * terrainWidth) / 360;
	const terrainScaleY = (latitudePerPixel * terrainHeight) / (north - south);
	const terrainOffsetX = ((west + 180) * terrainWidth) / 360;
	const terrainOffsetY = ((north - top) * terrainHeight) / (north - south);
	const sampleTerrain = terrainSampler(grid, Math.max(4, dx * terrainScaleX));
	const rowSamples = sourceRows.slice(0, -1).map((y, i) => {
		const dy = sourceRows[i + 1]! - y;
		return { y, dy, scale: shadeSteps / (dx * dy), radiusY: Math.max(4, dy * terrainScaleY) };
	});
	const braille: MapCell[] = [];
	const coverage: number[] = [];
	for (let row = 0; row < rows; row++) {
		for (let col = 0; col < columns; col++) {
			let red = 0;
			let green = 0;
			let blue = 0;
			let total = 0;
			const samples = brailleDots.map((_, index) => {
				const column = col * 2 + (index % 2);
				const x = originX + column * dx;
				const { y, dy, scale, radiusY } = rowSamples[row * 4 + Math.floor(index / 2)]!;
				let area = rasterArea(sums, x, y, dx, dy);
				if (atlas && (x < 0 || y < 0 || x + dx > sums.width || y + dy > sums.height)) {
					// Subtract the atlas coverage inside the detailed footprint before adding its surroundings.
					const left = Math.max(0, x);
					const upper = Math.max(0, y);
					const insideWidth = Math.min(sums.width, x + dx) - left;
					const insideHeight = Math.min(sums.height, y + dy) - upper;
					const all = rasterArea(atlas, offsetX + x * scaleX, offsetY + y * scaleY, dx * scaleX, dy * scaleY);
					const overlap = rasterArea(
						atlas,
						offsetX + left * scaleX,
						offsetY + upper * scaleY,
						insideWidth * scaleX,
						insideHeight * scaleY,
					);
					area += (all - overlap) / (scaleX * scaleY);
				}
				const lake = lakeDots[(row * columns + col) * brailleDots.length + index]!;
				// Cap land by the lake mask. The original atlas may already contain some of this water.
				const coverage = Math.min(shadeSteps - lake, Math.max(0, Math.round(area * scale)));
				const color = coverage
					? sampleTerrain(
							column,
							terrainOffsetX + (x + dx / 2) * terrainScaleX - 0.5,
							terrainOffsetY + (y + dy / 2) * terrainScaleY - 0.5,
							radiusY,
						)
					: ocean;
				dots.push({ color, coverage });
				red += color[0] * coverage;
				green += color[1] * coverage;
				blue += color[2] * coverage;
				total += coverage;
				return coverage;
			});
			const mean = Math.round(total / samples.length);
			terrain.push(total ? [red / total, green / total, blue / total] : ocean);
			coverage.push(mean);

			let mask = 0;
			let ink = 0;
			let count = 0;
			for (const [index, sample] of samples.entries()) {
				if (sample < 5) continue;
				mask |= brailleDots[index]!;
				ink += sample;
				count++;
			}
			braille.push({
				glyph: mask ? String.fromCodePoint(0x2800 + mask) : " ",
				ink: count ? Math.round(ink / count) : 0,
				paper: 0,
			});
		}
	}
	const outlets = projectBoundaries([{ layer: lakeOutflowLayer(), opacity: 1 }], bounds, columns * 2, rows * 4);
	lastCoastline = { bounds, land, columns, rows, braille, coverage, terrain, dots, latitudeEdges, lakeDots, outlets };
	return lastCoastline;
}

interface VisibleWater {
	frame: WaterFrame;
	dots: Uint8Array;
}

let cachedWater: { coastline: Coastline; raster: MetroLand; dots: Uint8Array } | undefined;

function addWaterCoverage(
	{ bounds, columns, latitudeEdges }: Pick<Coastline, "bounds" | "columns" | "latitudeEdges">,
	raster: MetroLand,
	dots: Uint8Array,
): boolean {
	const [left, base, right, ceiling] = raster.bounds;
	const [west, bottom, east, top] = bounds;
	if (west >= right || bottom >= ceiling || east <= left || top <= base) return false;
	const sum = landIntegral(raster);
	const width = columns * 2;
	const xScale = sum.width / (right - left);
	const yScale = sum.height / (ceiling - base);
	const longitudePerDot = (east - west) / width;
	const startX = (west - left) * xScale;
	const dx = longitudePerDot * xScale;
	const firstCol = Math.max(0, Math.floor((left - west) / longitudePerDot));
	const lastCol = Math.min(width, Math.ceil((right - west) / longitudePerDot));
	for (let row = 0; row < latitudeEdges.length - 1; row++) {
		const north = latitudeEdges[row]!;
		const south = latitudeEdges[row + 1]!;
		if (north <= base || south >= ceiling) continue;
		const y = (ceiling - north) * yScale;
		const dy = (north - south) * yScale;
		const areaScale = shadeSteps / (dx * dy);
		const firstCell = Math.floor(row / 4) * columns;
		const dotRow = (row % 4) * 2;
		for (let col = firstCol; col < lastCol; col++) {
			const area = rasterArea(sum, startX + col * dx, y, dx, dy);
			const index = (firstCell + Math.floor(col / 2)) * brailleDots.length + dotRow + (col % 2);
			dots[index] = Math.min(shadeSteps, dots[index]! + Math.max(0, Math.round(area * areaScale)));
		}
	}
	return true;
}

function visibleWater(coastline: Coastline, frame?: WaterFrame): VisibleWater | undefined {
	if (!frame || frame.opacity < 0.025) return;
	const data = waterForViewport(frame.data, coastline.bounds);
	frame = { ...frame, data };
	const { raster } = data;
	if (cachedWater?.coastline === coastline && cachedWater.raster === raster) return { frame, dots: cachedWater.dots };
	const dots = new Uint8Array(coastline.dots.length);
	// City water stays visible in the overlap if a site-centered viewport expands past the snapshot.
	if (!addWaterCoverage(coastline, raster, dots)) return;
	cachedWater = { coastline, raster, dots };
	return { frame, dots };
}

function brailleMask(cell: MapCell): number {
	return cell.glyph === " " ? 0 : cell.glyph.charCodeAt(0) - 0x2800;
}

function nearestLandDot(
	coastline: Coastline,
	x: number,
	y: number,
	radius: number,
	wetDots?: Uint8Array,
): [number, number] | undefined {
	const { rows } = coastline;
	let nearest: [number, number] | undefined;
	let bestDistance = radius * radius + 1;
	for (let row = Math.max(0, y - radius); row <= Math.min(rows * 4 - 1, y + radius); row++) {
		for (let col = Math.max(0, x - radius); col <= Math.min(coastline.columns * 2 - 1, x + radius); col++) {
			const distance = (row - y) ** 2 + (col - x) ** 2;
			if (distance >= bestDistance) continue;
			const cell = Math.floor(row / 4) * coastline.columns + Math.floor(col / 2);
			const dot = (row % 4) * 2 + (col % 2);
			if ((brailleMask(coastline.braille[cell]!) & brailleDots[dot]!) === 0) continue;
			const index = cell * brailleDots.length + dot;
			if (Math.max(coastline.lakeDots[index]!, wetDots?.[index] ?? 0) >= shadeSteps / 2) continue;
			if (distance === 0) return [col, row];
			bestDistance = distance;
			nearest = [col, row];
		}
	}
	return nearest;
}

function placeMarker(markers: Map<number, number[]>, columns: number, rows: number, x: number, y: number): void {
	for (let row = Math.max(0, y - 1); row <= Math.min(rows * 4 - 1, y + 1); row++) {
		for (let col = Math.max(0, x - 1); col <= Math.min(columns * 2 - 1, x + 1); col++) {
			const index = Math.floor(row / 4) * columns + Math.floor(col / 2);
			const dot = (row % 4) * 2 + (col % 2);
			const opacity = markerOpacity[Math.abs(col - x) + Math.abs(row - y)]!;
			let cell = markers.get(index);
			if (!cell) {
				cell = Array<number>(brailleDots.length).fill(0);
				markers.set(index, cell);
			}
			// Keep the brightest contribution so overlapping halos cannot wash out either center.
			cell[dot] = Math.max(cell[dot]!, opacity);
		}
	}
}

function blend(from: Rgb, to: Rgb, amount: number): Rgb {
	return [
		Math.round(from[0] + (to[0] - from[0]) * amount),
		Math.round(from[1] + (to[1] - from[1]) * amount),
		Math.round(from[2] + (to[2] - from[2]) * amount),
	];
}

interface BoundaryCell {
	mask: number;
	layer: ProjectedBoundary;
}

function boundaryCells(layers: readonly ProjectedBoundary[], columns: number, rows: number): Map<number, BoundaryCell> {
	const cells = new Map<number, BoundaryCell>();
	for (const layer of layers) {
		if (layer.opacity < 0.12) continue;
		for (const [x, y, right, bottom] of layer.segments) {
			const steps = Math.max(1, Math.ceil(Math.max(Math.abs(right - x), Math.abs(bottom - y))));
			for (let i = 0; i <= steps; i++) {
				const col = Math.min(columns * 2 - 1, Math.max(0, Math.floor(x + ((right - x) * i) / steps)));
				const row = Math.min(rows * 4 - 1, Math.max(0, Math.floor(y + ((bottom - y) * i) / steps)));
				const index = Math.floor(row / 4) * columns + Math.floor(col / 2);
				const bit = brailleDots[(row % 4) * 2 + (col % 2)]!;
				const placed = cells.get(index);
				if (placed?.layer === layer) placed.mask |= bit;
				else if (!placed || placed.layer.opacity <= layer.opacity) cells.set(index, { mask: bit, layer });
			}
		}
	}
	return cells;
}

function waterGlyph(style: MapStyle, mask: number): string {
	if (style === "ascii") return "~";
	if (style === "braille") return String.fromCodePoint(0x2800 + mask);
	// Braille pairs in the upper and lower rows of each quadrant.
	const quadrants = [3, 24, 68, 160].reduce((bits, dots, i) => bits | (mask & dots ? 1 << i : 0), 0);
	return blocks[quadrants]!;
}

function paintRow(
	coastline: Coastline,
	row: number,
	style: MapStyle,
	markers: ReadonlyMap<number, readonly number[]>,
	borders: ReadonlyMap<number, BoundaryCell>,
	truecolor: boolean,
	wet?: VisibleWater,
): string {
	const water = truecolor ? ocean : ocean256;
	const format = truecolor ? "ansi-16m" : "ansi-256";
	let cells = coastline.braille;
	if (style === "quadrants") {
		coastline.quadrants ??= coastline.coverage.map((mean, index) => {
			const base = index * brailleDots.length;
			const samples = [0, 1, 4, 5].map(
				dot => (coastline.dots[base + dot]!.coverage + coastline.dots[base + dot + 2]!.coverage) / 2,
			);
			return shadeQuadrants(samples, mean);
		});
		cells = coastline.quadrants;
	}
	let line = "";
	let foreground = "";
	let background = "";
	for (let col = 0; col < coastline.columns; col++) {
		const index = row * coastline.columns + col;
		const marker = markers.get(index);
		const border = borders.get(index);
		let wetMask = 0;
		if (wet && wet.frame.opacity >= 0.12) {
			for (let dot = 0; dot < brailleDots.length; dot++) {
				if (wet.dots[index * brailleDots.length + dot]! >= 4) wetMask |= brailleDots[dot]!;
			}
		}
		const cell = cells[index]!;
		const coverage = coastline.coverage[index]!;
		const land = coastline.terrain[index]!;
		// A faint wash fills Braille font line spacing and gives markers the same
		// background as the land dots they replace.
		const paperShade = style === "braille" ? coverage / 4 : marker && style === "quadrants" ? coverage : cell.paper;
		const inkShade = style === "ascii" ? shadeSteps : cell.ink;
		const tone =
			border && border.layer.kind !== "waterways"
				? blend(water, border.layer.color, border.layer.opacity)
				: border || wetMask
					? water
					: blend(water, land, inkShade / shadeSteps);
		const paperColor = blend(water, land, (style === "ascii" ? 0 : paperShade) / shadeSteps);
		// A terminal character shares one foreground across all of its dots.
		const opacity = marker ? Math.max(...marker) : 0;
		const ink = Bun.color(marker ? blend(paperColor, popGreen, opacity) : tone, format)!;
		const paper = Bun.color(paperColor, format)!.replace("\x1b[38;", "\x1b[48;");
		if (background !== paper) line += paper;
		if (foreground !== ink) line += ink;
		background = paper;
		foreground = ink;
		if (marker) {
			if (style === "braille") {
				const mask = brailleDots.reduce((bits, bit, dot) => (marker[dot] ? bits | bit : bits), 0);
				line += String.fromCodePoint(0x2800 + mask);
			} else if (opacity === 1) line += style === "ascii" ? "o" : "●";
			else line += style === "ascii" ? "." : "·";
		} else if (border)
			line += style === "ascii" ? "+" : style === "braille" ? String.fromCodePoint(0x2800 + border.mask) : "·";
		else if (wetMask) line += waterGlyph(style, wetMask);
		else line += style === "ascii" ? asciiLand[Math.round(coverage / 4)]! : cell.glyph;
	}
	return `${line}\x1b[39;49m`;
}

function brailleMapPng(
	coastline: Coastline,
	rows: number,
	markers: ReadonlyMap<number, readonly number[]>,
	raster: RegionalEdgeMapRaster,
	borders: readonly ProjectedBoundary[],
	wet: VisibleWater | undefined,
	inset: number,
	cutout: Parameters<RegionalEdgeMapRaster["png"]>[0],
): Promise<Buffer> {
	const dx = (raster.width - inset * 2) / (coastline.columns * 2);
	const dy = raster.height / (rows * 4);
	// Keep dot centers subpixel-accurate to avoid periodic row gaps.
	const size = Math.max(1, Math.min(dx, dy) / 2);
	const plot = (index: number, dot: number, color: Rgb) => {
		const x = (index % coastline.columns) * 2 + (dot % 2);
		const y = Math.floor(index / coastline.columns) * 4 + Math.floor(dot / 2);
		raster.dot(inset + (x + 0.5) * dx - size / 2, (y + 0.5) * dy - size / 2, size, color);
	};
	// Carry fractional coastline coverage into the PNG, including dots below the text threshold.
	for (const index of coastline.braille.keys()) {
		for (let dot = 0; dot < brailleDots.length; dot++) {
			const indexDot = index * brailleDots.length + dot;
			const waterCoverage = wet?.dots[indexDot] ?? 0;
			const { color, coverage } = coastline.dots[indexDot]!;
			if (!coverage && waterCoverage < 2) continue;
			const background = blend(ocean, color, coverage / shadeSteps);
			const lake = coastline.lakeDots[indexDot]!;
			// Metro detail can add water to a dot already cut by the broader lake mask.
			const extraWater = wet ? Math.max(0, waterCoverage * wet.frame.opacity - lake) : 0;
			const tone =
				waterCoverage >= 2 && extraWater > 0
					? blend(background, ocean, extraWater / (shadeSteps - lake))
					: background;
			plot(index, dot, tone);
		}
	}
	for (const layer of borders) {
		// Dark channels need to clear a Braille dot to remain visible against land.
		const stroke = layer.kind === "waterways" ? { ...layer, strokeWidth: Math.max(size, layer.strokeWidth) } : layer;
		raster.stroke(stroke, dx, dy, inset);
	}
	const centers: [number, number][] = [];
	for (const [index, marker] of markers) {
		for (const [dot, opacity] of marker.entries()) {
			if (opacity !== 1) continue;
			const x = (index % coastline.columns) * 2 + (dot % 2);
			const y = Math.floor(index / coastline.columns) * 4 + Math.floor(dot / 2);
			centers.push([inset + (x + 0.5) * dx, (y + 0.5) * dy]);
		}
	}
	raster.markers(centers, dx, dy, popGreen);
	if (inset > 0) {
		const background = Bun.color(theme.getBgHex("toolPendingBg", "#171a21"), "[rgb]")!;
		const border = Bun.color(theme.getFgHex("borderMuted"), "[rgb]")!;
		raster.frameSides(inset, background, border);
	}
	return raster.png(cutout);
}

interface MapImageFrame {
	theme: Theme;
	key: string;
	image?: Image;
	prepare?: () => Promise<void>;
	status: "preparing" | "ready" | "settled";
}

/** Reuse the standard terminal image lifecycle for the composited Braille map. */
export class RegionalEdgeMapImage {
	#entry?: MapImageFrame;
	#preparing = false;
	#raster?: RegionalEdgeMapRaster;
	#displayed?: {
		width: number;
		height: number;
		image: Image;
		cutoutKey?: string;
		protocol: typeof TERMINAL.imageProtocol;
		lines: string[];
	};

	constructor(
		private readonly refresh: () => void,
		private readonly showImages: () => boolean,
	) {}

	get pending(): boolean {
		return this.#entry !== undefined && this.#entry.status !== "settled";
	}

	dispose(): void {
		if (this.#entry?.image !== this.#displayed?.image) this.#entry?.image?.dispose();
		this.#displayed?.image.dispose();
		this.#entry = this.#displayed = this.#raster = undefined;
	}

	heldFrame(columns: number, rows: number, cutoutKey?: string): string[] | undefined {
		const cells = getCellDimensions();
		const displayed = this.#displayed;
		if (
			displayed?.width === Math.round(columns * cells.widthPx) &&
			displayed.height === Math.round(rows * cells.heightPx) &&
			displayed.cutoutKey === cutoutKey &&
			displayed.protocol === TERMINAL.imageProtocol
		) {
			return displayed.lines.slice();
		}
	}

	#prepareLatest(): void {
		const entry = this.#entry;
		if (this.#preparing || !entry?.prepare) return;
		this.#preparing = true;
		const prepare = entry.prepare;
		entry.prepare = undefined;
		// Let the terminal process input between geometry preparation and rasterization.
		void yieldToInput()
			.then(async () => {
				if (this.#entry === entry) await prepare();
			})
			.catch(() => {
				if (this.#entry !== entry) return;
				entry.status = "settled";
				entry.image?.dispose();
				entry.image = undefined;
				this.#displayed?.image.dispose();
				this.#displayed = undefined;
				this.refresh();
			})
			.finally(() => {
				this.#preparing = false;
				this.#prepareLatest();
			});
	}

	render(
		coastline: Coastline,
		rows: number,
		markers: ReadonlyMap<number, readonly number[]>,
		borders: readonly ProjectedBoundary[],
		wet?: VisibleWater,
		framed = false,
		cutout?: MapImageCutout,
	): string[] | undefined {
		if (!this.showImages()) {
			this.dispose();
			return undefined;
		}
		const cells = getCellDimensions();
		const columns = coastline.columns + (framed ? 2 : 0);
		const inset = framed ? Math.round(cells.widthPx) : 0;
		const width = Math.round(columns * cells.widthPx);
		const height = Math.round(rows * cells.heightPx);
		const cutoutKey = cutout && JSON.stringify(cutout);
		const key = JSON.stringify([
			width,
			height,
			coastline.columns,
			rows,
			coastline.bounds,
			coastline.land.bounds,
			[...markers],
			borders.map(({ id, opacity, color }) => [id, opacity, color]),
			wet && [wet.frame.data.id, wet.frame.opacity],
			cutoutKey,
		]);
		if (this.#displayed && (this.#displayed.width !== width || this.#displayed.height !== height)) this.dispose();
		if (this.#entry?.theme !== theme || this.#entry.key !== key) {
			if (this.#entry?.image !== this.#displayed?.image) this.#entry?.image?.dispose();
			const entry: MapImageFrame = { theme, key, status: "preparing" };
			this.#entry = entry;
			entry.prepare = async () => {
				const pixels = cutout && {
					left: Math.round(cutout.left * cells.widthPx),
					right: Math.round((cutout.left + cutout.width) * cells.widthPx),
					bottom: Math.round(cutout.rows * cells.heightPx),
				};
				let raster = this.#raster;
				if (raster?.width === width && raster.height === height) raster.clear();
				else raster = this.#raster = new RegionalEdgeMapRaster(width, height, ocean);
				const png = await brailleMapPng(coastline, rows, markers, raster, borders, wet, inset, pixels);
				if (this.#entry !== entry) return;
				const data = png.toBase64();
				const previous = this.#displayed;
				// Nearby eased camera positions can rasterize to exactly the same pixels.
				if (previous && previous.cutoutKey === cutoutKey && previous.image.getSource().data === data) {
					entry.image = previous.image;
					entry.status = "ready";
					this.refresh();
					return;
				}
				entry.image = new Image(
					data,
					"image/png",
					{ fallbackColor: text => theme.fg("dim", text) },
					{
						filename: "Regional Edge map",
						maxWidthCells: columns,
						maxHeightCells: rows,
						previewMaxPixels: width * height,
					},
					{ widthPx: width, heightPx: height },
				);
				await entry.image.ready(columns + 2);
				if (this.#entry !== entry) return;
				entry.status = "ready";
				this.refresh();
			};
			this.#prepareLatest();
		}
		const entry = this.#entry;
		if (!entry?.image || entry.status === "preparing") {
			// Keep the placed frame while the next pose is rasterized and prepared.
			return this.heldFrame(columns, rows, cutoutKey);
		}
		const image = entry.image;
		const held = image === this.#displayed?.image ? this.heldFrame(columns, rows, cutoutKey) : undefined;
		entry.status = "settled";
		if (held) return held;
		const lines = image.render(columns + 2);
		if (this.#displayed?.image !== image) this.#displayed?.image.dispose();
		if (!lines.some(line => TERMINAL.isImageLine(line))) {
			this.#displayed = undefined;
			return undefined;
		}
		this.#displayed = { width, height, image, cutoutKey, protocol: TERMINAL.imageProtocol, lines: lines.slice() };
		return lines;
	}
}

export function regionalEdgeMapSize(width: number, maxRows = Infinity, framed = false) {
	const cells = getCellDimensions();
	const rowsPerColumn = cells.widthPx / (mapAspect * cells.heightPx);
	const columns = width - (framed ? 2 : 0);
	const rows = Math.max(1, Math.min(maxRows, Math.round(width * rowsPerColumn)));
	return { columns, rows, aspect: (columns * cells.widthPx) / (rows * cells.heightPx) };
}

export function renderRegionalEdgeMap(
	sites: readonly RegionalEdge[],
	width: number,
	preference: RegionalEdgeMapStyle = "auto",
	image?: RegionalEdgeMapImage,
	viewport: MapViewport = {},
): string[] {
	const { columns, rows, aspect } = regionalEdgeMapSize(width, viewport.maxRows, viewport.framed);
	if (columns < 20) {
		image?.dispose();
		return [];
	}
	const frame = viewport.bounds
		? fitMercatorFrame(viewport.bounds, aspect, viewport.keepCenter === true)
		: fitNorthAnchoredFrame(worldBounds(sites), aspect);
	const [west, bottom, east, top] = frame;
	const plottable = sites.filter(
		site =>
			site.longitude !== undefined &&
			site.longitude >= west &&
			site.longitude <= east &&
			site.latitude !== undefined &&
			site.latitude >= bottom &&
			site.latitude <= top,
	);
	if (!plottable.length && !viewport.bounds) {
		image?.dispose();
		return [];
	}

	const ascii = theme.getSymbolPreset() === "ascii";
	const local = viewport.land;
	const land =
		local && west < local.bounds[2] && bottom < local.bounds[3] && east > local.bounds[0] && top > local.bounds[1]
			? local
			: worldLand;
	const coastline = buildCoastline(columns, rows, frame, land);
	const wet = visibleWater(coastline, viewport.water);
	const span = east - west;
	const projectedTop = projectLatitude(top);
	const dotRowsPerUnit = (rows * 4) / (projectedTop - projectLatitude(bottom));
	// At country scale, allow a coastal point to resolve within one source-map pixel.
	const pixel = (land.bounds[2] - land.bounds[0]) / land.width;
	const snapRadius = Math.max(2, Math.min(10, Math.ceil((pixel * columns * 2) / span)));
	const markers = new Map<number, number[]>();
	let placed = 0;
	for (const site of plottable) {
		const x = Math.min(columns * 2 - 1, Math.floor(((site.longitude! - frame[0]) / span) * columns * 2));
		const y = Math.min(rows * 4 - 1, Math.floor((projectedTop - projectLatitude(site.latitude!)) * dotRowsPerUnit));
		const point = nearestLandDot(coastline, x, y, snapRadius, wet?.dots);
		if (!point) continue;
		placeMarker(markers, columns, rows, ...point);
		placed++;
	}
	const truecolor = theme.getColorMode() === "truecolor";
	const rivers = wet?.frame.data.rivers;
	const layers = rivers
		? [{ layer: rivers, opacity: wet!.frame.opacity }, ...(viewport.boundaries ?? [])]
		: viewport.boundaries;
	const borders = [...coastline.outlets];
	if (layers) borders.push(...projectBoundaries(layers, frame, columns * 2, rows * 4, viewport.moving));
	const canRenderGraphics = !ascii && preference !== "quadrants" && TERMINAL.imageProtocol;
	const graphics = canRenderGraphics
		? image?.render(coastline, rows, markers, borders, wet, viewport.framed, viewport.cutout)
		: undefined;
	if (!canRenderGraphics) image?.dispose();
	const textStyle = ascii ? "ascii" : preference === "braille" || image?.pending ? "braille" : "quadrants";
	const bordersByCell = graphics ? undefined : boundaryCells(borders, columns, rows);
	const map =
		graphics ??
		Array.from({ length: rows }, (_, row) =>
			paintRow(coastline, row, textStyle, markers, bordersByCell!, truecolor, wet),
		);
	if (map.length < rows) map.push(...Array<string>(rows - map.length).fill(""));
	const dot = theme.fg("success", ascii ? "o" : "●");
	const siteCount = placed === plottable.length ? String(placed) : `${placed}/${plottable.length}`;
	const count = [dot, siteCount, plottable.length === 1 ? "API site" : "API sites"].join(" ");
	const label = width >= 36 ? [theme.fg("muted", "Regional Edge map"), count].join(" · ") : count;
	return [label, ...map];
}
