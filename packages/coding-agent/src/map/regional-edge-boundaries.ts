import { readFileSync } from "node:fs";
// Natural Earth v5.1.2 boundary lines (public domain). UK country boundaries are from
// the Office for National Statistics (Open Government Licence v3.0).
import adminBoundariesPath from "./regional-edge-admin-boundary-data.json.gz" with { type: "file" };
import { canadaWaterData } from "./regional-edge-canada-water";
import { type MapBounds, projectLatitude } from "./regional-edge-geography";
import { lakeOutflowData } from "./regional-edge-lake-outflows.generated";
import { majorLakeData } from "./regional-edge-major-lakes";
import { metroBoundaries } from "./regional-edge-metro-boundary-data.generated";
import { metroWaterData } from "./regional-edge-water-data.generated";

type Path = readonly number[]; // Bounds, followed by longitude/latitude pairs
type BoundaryKind = "countries" | "subdivisions" | "metro" | "waterways";
export type BoundaryRgb = [number, number, number];
export const regionalEdgeWaterColor: BoundaryRgb = [4, 13, 32];

export interface BoundaryLayer {
	id: string;
	kind: BoundaryKind;
	paths: readonly Path[];
	color?: BoundaryRgb;
}

export interface BoundaryFrame {
	layer: BoundaryLayer;
	opacity: number;
}

export interface MetroLand {
	bounds: MapBounds;
	width: number;
	spans: readonly (readonly number[])[];
}

type WaterRaster = MetroLand & { paths: Path[] };

interface MetroWaterData extends WaterRaster {
	wide?: WaterRaster;
}

export interface MetroWater {
	id: string;
	raster: MetroLand;
	rivers?: BoundaryLayer;
	wide?: MetroWater;
}

export interface WaterFrame {
	data: MetroWater;
	opacity: number;
}

interface MetroData {
	bounds?: MapBounds;
	paths?: Path[];
	label?: string;
	land?: MetroLand;
}

interface AdminData {
	countries: Path[];
	subdivisions: Record<string, Path[]>;
}

let admin: AdminData | undefined;
let metros: Record<string, MetroData> | undefined;
let lakes: readonly MetroLand[] | undefined;
let lakeOutflows: BoundaryLayer | undefined;
let canada: { land: MetroLand; water: MetroWater } | undefined;
const water = new Map<string, MetroWater>();

function unpack<T>(encoded: string | Uint8Array<ArrayBuffer>): T {
	const compressed = typeof encoded === "string" ? Buffer.from(encoded, "base64") : encoded;
	return JSON.parse(Buffer.from(Bun.gunzipSync(compressed)).toString("utf8")) as T;
}

export function majorLakeRasters(): readonly MetroLand[] {
	lakes ??= unpack<MetroLand[]>(majorLakeData);
	return lakes;
}

export function lakeOutflowLayer(): BoundaryLayer {
	lakeOutflows ??= { id: "water:lake-outflows", kind: "waterways", paths: unpack<Path[]>(lakeOutflowData) };
	return lakeOutflows;
}

export function administrativeLayer(country?: string): BoundaryLayer | undefined {
	admin ??= unpack<AdminData>(readFileSync(adminBoundariesPath));
	const paths = country ? admin.subdivisions[country] : admin.countries;
	const kind = country ? "subdivisions" : "countries";
	return paths?.length ? { id: country ?? kind, kind, paths } : undefined;
}

function metroKey(country: string, name: string): string {
	const key = name.normalize("NFKD").replace(/\p{M}/gu, "").trim().toLowerCase();
	return [country.toLowerCase(), key].join(":");
}

export function metroBoundary(
	country: string,
	name: string,
): { bounds?: MapBounds; layer?: BoundaryLayer; label?: string; land?: MetroLand } | undefined {
	const id = metroKey(country, name);
	metros ??= unpack<Record<string, MetroData>>(metroBoundaries);
	const shape = metros[id];
	if (shape)
		return {
			bounds: shape.bounds,
			layer: shape.paths?.length ? { id, kind: "metro", paths: shape.paths } : undefined,
			label: shape.label,
			land: shape.land,
		};
}

function waterLayer(raster: WaterRaster, id: string): MetroWater {
	return { id, raster, rivers: raster.paths.length ? { id, kind: "waterways", paths: raster.paths } : undefined };
}

export function canadaWater(): { land: MetroLand; water: MetroWater } {
	if (!canada) {
		const raster = unpack<WaterRaster>(canadaWaterData);
		// This snapshot is entirely inland. Its water masks define the shorelines.
		const land = { bounds: raster.bounds, width: raster.width, spans: [[0, raster.width]] };
		canada = { land, water: waterLayer(raster, "water:ca:country") };
	}
	return canada;
}

export function metroWater(country: string, name: string): MetroWater | undefined {
	const key = metroKey(country, name);
	const cached = water.get(key);
	if (cached) return cached;
	const encoded = metroWaterData[key];
	if (!encoded) return;
	const data = unpack<MetroWaterData>(encoded);
	const id = `water:${key}`;
	const atlas = { ...waterLayer(data, id), wide: data.wide && waterLayer(data.wide, `${id}:wide`) };
	water.set(key, atlas);
	return atlas;
}

export function waterForViewport(data: MetroWater, [west, south, east, north]: MapBounds): MetroWater {
	const [left, bottom, right, top] = data.raster.bounds;
	if (west >= left && south >= bottom && east <= right && north <= top) return data;
	return data.wide ?? data;
}

export interface ProjectedBoundary {
	id: string;
	kind: BoundaryKind;
	opacity: number;
	color: BoundaryRgb;
	strokeWidth: number;
	segments: [number, number, number, number][];
}

const lineTones: Record<BoundaryKind, { color: BoundaryRgb; strokeWidth: number }> = {
	countries: { color: [111, 140, 163], strokeWidth: 0.95 },
	subdivisions: { color: [137, 153, 175], strokeWidth: 0.95 },
	metro: { color: [178, 198, 217], strokeWidth: 1.2 },
	waterways: { color: regionalEdgeWaterColor, strokeWidth: 1.15 },
};

export function transitionBoundaryLayer(
	layer: BoundaryLayer,
	previous: BoundaryLayer | undefined,
	progress: number,
): BoundaryLayer {
	if (!previous || previous.color === layer.color) return layer;
	const from = previous.color ?? lineTones[previous.kind].color;
	const to = layer.color ?? lineTones[layer.kind].color;
	const color: BoundaryRgb = [
		Math.round(from[0] + (to[0] - from[0]) * progress),
		Math.round(from[1] + (to[1] - from[1]) * progress),
		Math.round(from[2] + (to[2] - from[2]) * progress),
	];
	return { ...layer, color };
}

export function transitionWaterFrame(
	previous: WaterFrame | undefined,
	active: MetroWater | undefined,
	progress: number,
): WaterFrame | undefined {
	if (!previous) return active && { data: active, opacity: progress };
	if (!active) return { data: previous.data, opacity: previous.opacity * (1 - progress) };
	if (previous.data.id === active.id) return { data: active, opacity: previous.opacity * (1 - progress) + progress };
	// Only one detail layer is drawn at a time. Fade through zero before replacing it.
	const phase = Math.abs(2 * progress - 1);
	const opacity = phase * phase * (3 - 2 * phase);
	return progress < 0.5 ? { data: previous.data, opacity: previous.opacity * opacity } : { data: active, opacity };
}

function clipSegment(x: number, y: number, dx: number, dy: number, width: number, height: number) {
	const endX = x + dx;
	const endY = y + dy;
	if (x >= 0 && x <= width && y >= 0 && y <= height && endX >= 0 && endX <= width && endY >= 0 && endY <= height) {
		return [x, y, endX, endY] as [number, number, number, number];
	}
	let first = 0;
	let last = 1;
	for (const [p, q] of [
		[-dx, x],
		[dx, width - x],
		[-dy, y],
		[dy, height - y],
	] as const) {
		if (p === 0 && q < 0) return;
		if (p < 0) first = Math.max(first, q / p);
		if (p > 0) last = Math.min(last, q / p);
		if (first > last) return;
	}
	return [x + first * dx, y + first * dy, x + last * dx, y + last * dy] as [number, number, number, number];
}

export function projectBoundaries(
	frames: readonly BoundaryFrame[],
	[west, south, east, north]: MapBounds,
	width: number,
	height: number,
	moving = false,
): ProjectedBoundary[] {
	const sx = width / (east - west);
	const top = projectLatitude(north);
	const sy = height / (top - projectLatitude(south));
	return frames.flatMap(({ layer, opacity }) => {
		if (opacity < 0.025) return [];
		const segments: ProjectedBoundary["segments"] = [];
		for (const path of layer.paths) {
			if (path[0]! > east || path[1]! > north || path[2]! < west || path[3]! < south) continue;
			if (moving && layer.kind === "waterways") {
				// Tiny waterways resolve at rest. During zoom, omit paths smaller than a Braille dot.
				const spanX = (Math.min(east, path[2]!) - Math.max(west, path[0]!)) * sx;
				const spanY =
					(projectLatitude(Math.min(north, path[3]!)) - projectLatitude(Math.max(south, path[1]!))) * sy;
				if (spanX < 1 && spanY < 1) continue;
			}
			let lon = path[4]!;
			let lat = path[5]!;
			for (let i = 6; i < path.length; i += 2) {
				const nextLon = path[i]!;
				const nextLat = path[i + 1]!;
				if (
					Math.min(lon, nextLon) <= east &&
					Math.max(lon, nextLon) >= west &&
					Math.min(lat, nextLat) <= north &&
					Math.max(lat, nextLat) >= south &&
					Math.abs(nextLon - lon) <= 180
				) {
					const y = projectLatitude(lat);
					const line = clipSegment(
						(lon - west) * sx,
						(top - y) * sy,
						(nextLon - lon) * sx,
						(y - projectLatitude(nextLat)) * sy,
						width,
						height,
					);
					if (line) segments.push(line);
				}
				lon = nextLon;
				lat = nextLat;
			}
		}
		if (!segments.length) return [];
		const style = lineTones[layer.kind];
		return [{ id: layer.id, kind: layer.kind, opacity, ...style, color: layer.color ?? style.color, segments }];
	});
}
