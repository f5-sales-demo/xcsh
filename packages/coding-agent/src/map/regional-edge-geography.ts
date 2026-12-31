import type { RegionalEdge } from "../services/regional-edges";
import { countryBounds } from "./regional-edge-country-bounds.generated";
import { regionalEdgeLand } from "./regional-edge-map-land";

export type MapBounds = readonly [west: number, south: number, east: number, north: number];

export const mapAspect = 16 / 9;
export const atlasBounds: MapBounds = [-180, regionalEdgeLand.south, 180, regionalEdgeLand.north];
// Include Ketchikan, Tasmania, Yelizovo, and Tampere.
const defaultWorldBounds: MapBounds = [-133, -44, 160, 62];

const radians = Math.PI / 180;
const polarLimit = 89.999999;

/** Spherical Mercator Y in the same units as longitude. */
export function projectLatitude(latitude: number): number {
	const clamped = Math.max(-polarLimit, Math.min(polarLimit, latitude));
	return Math.asinh(Math.tan(clamped * radians)) / radians;
}

export function unprojectLatitude(y: number): number {
	return Math.atan(Math.sinh(y * radians)) / radians;
}

const atlasSouth = projectLatitude(atlasBounds[1]);
const atlasNorth = projectLatitude(atlasBounds[3]);

export function fitMercatorFrame(
	[west, south, east, north]: MapBounds,
	aspect: number,
	keepCenter: boolean,
): MapBounds {
	const bottom = projectLatitude(south);
	const top = projectLatitude(north);
	const fitWidth = Math.max(east - west, (top - bottom) * aspect);
	const x = (west + east) / 2;
	const y = (bottom + top) / 2;
	if (keepCenter) {
		// A site-centered view can extend beyond the source raster.
		const halfHeight = fitWidth / (2 * aspect);
		return [x - fitWidth / 2, unprojectLatitude(y - halfHeight), x + fitWidth / 2, unprojectLatitude(y + halfHeight)];
	}
	const width = Math.min(360, (atlasNorth - atlasSouth) * aspect, fitWidth);
	const height = width / aspect;
	const left = Math.max(-180, Math.min(180 - width, x - width / 2));
	const base = Math.max(atlasSouth, Math.min(atlasNorth - height, y - height / 2));
	return [left, unprojectLatitude(base), left + width, unprojectLatitude(base + height)];
}

export function fitNorthAnchoredFrame([west, south, east, north]: MapBounds, aspect: number): MapBounds {
	const top = projectLatitude(north);
	const width = Math.min(360, Math.max(east - west, (top - projectLatitude(south)) * aspect));
	const left = Math.max(-180, Math.min(180 - width, (west + east - width) / 2));
	// Hold the northern edge and give any extra viewport height to the south.
	return [left, unprojectLatitude(top - width / aspect), left + width, north];
}

// Frame the geography around each region's PoPs. Asia's north edge includes Hokkaido.
const regions: Readonly<Record<string, MapBounds>> = {
	africa: [-20, -36, 54, 38],
	asia: [66, -8, 149, 46],
	europe: [-13, 35, 31, 62],
	"middle east": [30, 20, 62, 36],
	"north america": [-132, 15, -53, 52],
	oceania: [111, -44, 155, -10],
	"south america": [-81, -39, -31, 12],
};

const names = new Intl.DisplayNames(["en"], { type: "region" });
const countryCodes = new Map(
	Object.keys(countryBounds).map(code => [names.of(code)?.toLowerCase() ?? code.toLowerCase(), code]),
);
countryCodes.set("hong kong", "HK");
countryCodes.set("united states of america", "US");

function latitudeLongitude(site: RegionalEdge): [latitude: number, longitude: number] | undefined {
	const { latitude, longitude } = site;
	if (
		latitude === undefined ||
		longitude === undefined ||
		!Number.isFinite(latitude) ||
		!Number.isFinite(longitude) ||
		Math.abs(latitude) > 90 ||
		Math.abs(longitude) > 180
	)
		return;
	return [latitude, longitude];
}

function includeSites(bounds: MapBounds, sites: readonly RegionalEdge[]): MapBounds {
	let [west, south, east, north] = bounds;
	const [atlasWest, atlasBottom, atlasEast, atlasTop] = atlasBounds;
	for (const site of sites) {
		const point = latitudeLongitude(site);
		if (!point) continue;
		const [lat, lon] = point;
		if (lon < atlasWest || lon > atlasEast || lat < atlasBottom || lat > atlasTop) continue;
		west = Math.min(west, lon - 1);
		south = Math.min(south, lat - 1);
		east = Math.max(east, lon + 1);
		north = Math.max(north, lat + 1);
	}
	return [
		Math.max(west, atlasWest),
		Math.max(south, atlasBottom),
		Math.min(east, atlasEast),
		Math.min(north, atlasTop),
	];
}

export function worldBounds(sites: readonly RegionalEdge[] = []): MapBounds {
	return includeSites(defaultWorldBounds, sites);
}

function siteBounds(sites: readonly RegionalEdge[]): MapBounds | undefined {
	const coordinates = sites.flatMap(site => {
		const point = latitudeLongitude(site);
		return point ? [point] : [];
	});
	if (!coordinates.length) return;
	const x = coordinates.map(([, longitude]) => longitude);
	const y = coordinates.map(([latitude]) => latitude);
	return [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)];
}

function fitBounds([west, south, east, north]: MapBounds, minWidth = 7, minHeight = 3): MapBounds {
	const width = Math.min(360, Math.max(minWidth, (east - west) * 1.12));
	const bottom = projectLatitude(south);
	const top = projectLatitude(north);
	const height = Math.min(atlasNorth - atlasSouth, Math.max(minHeight, (top - bottom) * 1.12));
	const left = Math.max(-180, Math.min(180 - width, (west + east - width) / 2));
	const base = Math.max(atlasSouth, Math.min(atlasNorth - height, (bottom + top - height) / 2));
	return [left, unprojectLatitude(base), left + width, unprojectLatitude(base + height)];
}

export function matchingSitesCamera(sites: readonly RegionalEdge[]): MapBounds | undefined {
	const bounds = siteBounds(sites);
	return bounds && fitBounds(bounds);
}

export function regionCamera(name: string, sites: readonly RegionalEdge[]): MapBounds | undefined {
	const key = name.trim().toLowerCase();
	if (Object.hasOwn(regions, key)) return includeSites(regions[key]!, sites);
	const points = siteBounds(sites);
	return points && fitBounds(points);
}

export function countryCode(name: string): string | undefined {
	const normalized = name.trim();
	return (
		countryCodes.get(normalized.toLowerCase()) ??
		(/^[a-z]{2}$/i.test(normalized) ? normalized.toUpperCase() : undefined)
	);
}

export function countryCamera(
	name: string,
	sites: readonly RegionalEdge[],
	territoryBounds?: MapBounds,
): MapBounds | undefined {
	const points = siteBounds(sites);
	if (territoryBounds) {
		const territory = metroCamera(territoryBounds, sites);
		if (
			territory &&
			(!points ||
				(points[0] >= territory[0] &&
					points[1] >= territory[1] &&
					points[2] <= territory[2] &&
					points[3] <= territory[3]))
		)
			return territory;
	}
	const code = countryCode(name);
	const bounds = points ?? (code ? countryBounds[code] : undefined);
	return bounds && fitBounds(bounds);
}

export function metroCamera(
	limits: MapBounds | undefined,
	sites: readonly RegionalEdge[],
	selected?: RegionalEdge,
): MapBounds | undefined {
	const center = selected && latitudeLongitude(selected);
	if (center) {
		const [lat, lon] = center;
		const y = projectLatitude(lat);
		const [west, south, east, north] = limits ?? [lon, lat - 0.1, lon, lat + 0.1];
		// Size each axis by the city edge farthest from the selected site in projected space.
		const dx = limits ? Math.max(0.08, 1.12 * Math.max(Math.abs(west - lon), Math.abs(east - lon))) : 0.18;
		const dy = Math.max(0.05, (limits ? 1.12 : 1) * Math.max(y - projectLatitude(south), projectLatitude(north) - y));
		return [lon - dx, unprojectLatitude(y - dy), lon + dx, unprojectLatitude(y + dy)];
	}
	if (!limits) {
		const nearby = siteBounds(sites);
		return nearby && fitBounds(nearby, 0.36, 0.2);
	}
	let [west, south, east, north] = limits;
	for (const site of sites) {
		const point = latitudeLongitude(site);
		if (!point) continue;
		const [lat, lon] = point;
		if (lon < west - 0.65 || lon > east + 0.65 || lat < south - 0.65 || lat > north + 0.65) continue;
		west = Math.min(west, lon);
		south = Math.min(south, lat);
		east = Math.max(east, lon);
		north = Math.max(north, lat);
	}
	return fitBounds([west, south, east, north], 0.16, 0.1);
}

const peakZoomSpeed = 1.5; // Relative to the average speed over the move.
// Size the two ramps so the total distance stays one at this peak speed.
const zoomRampOffset = (1 - 1 / peakZoomSpeed) / 2;
const zoomRampDuration = zoomRampOffset / (1 - Math.log1p(3) / 3);

export function zoomProgress(elapsed: number, duration: number): number {
	const t = Math.max(0, Math.min(1, elapsed / duration));
	const fromEndpoint = Math.min(t, 1 - t);
	const phase = fromEndpoint / zoomRampDuration;
	// The logarithmic ramp meets the steady middle at matching speed and zero acceleration.
	const distance =
		fromEndpoint < zoomRampDuration
			? (zoomRampDuration * Math.log1p(3 * phase ** 4)) / 3
			: fromEndpoint - zoomRampOffset;
	const progress = distance * peakZoomSpeed;
	return t <= 0.5 ? progress : 1 - progress;
}

export function interpolateCamera(
	from: MapBounds,
	to: MapBounds,
	elapsed: number,
	duration: number,
	metroReframe = false,
): MapBounds {
	const ease = zoomProgress(elapsed, duration);
	if (ease === 0) return from;
	if (ease === 1) return to;
	const fromSouth = projectLatitude(from[1]);
	const fromNorth = projectLatitude(from[3]);
	const toSouth = projectLatitude(to[1]);
	const toNorth = projectLatitude(to[3]);
	const fromWidth = from[2] - from[0];
	const fromHeight = fromNorth - fromSouth;
	const widthRatio = (to[2] - to[0]) / fromWidth;
	const heightRatio = (toNorth - toSouth) / fromHeight;
	// Shift scaling toward the wider view. On a metro move, shift centering the other way.
	const scaleBias = Math.sign(widthRatio * heightRatio - 1) * ease * (1 - ease);
	const scaleProgress = ease + scaleBias;
	const centerProgress = metroReframe ? ease - scaleBias : ease;
	const mix = (a: number, b: number) => a + (b - a) * centerProgress;
	const cx = mix((from[0] + from[2]) / 2, (to[0] + to[2]) / 2);
	const cy = mix((fromSouth + fromNorth) / 2, (toSouth + toNorth) / 2);
	const rx = (fromWidth * widthRatio ** scaleProgress) / 2;
	const ry = (fromHeight * heightRatio ** scaleProgress) / 2;
	return [cx - rx, unprojectLatitude(cy - ry), cx + rx, unprojectLatitude(cy + ry)];
}

export interface CameraLeg {
	from: MapBounds;
	to: MapBounds;
	duration: number;
	metroReframe: boolean;
}

function cameraCoordinates([west, south, east, north]: MapBounds): readonly number[] {
	const bottom = projectLatitude(south);
	const top = projectLatitude(north);
	return [(west + east) / 2, (bottom + top) / 2, Math.log(east - west), Math.log(top - bottom)];
}

function waypointVelocity(before: number, after: number, beforeTime: number, afterTime: number): number {
	if (before * after <= 0) return 0;
	const beforeWeight = 2 * afterTime + beforeTime;
	const afterWeight = afterTime + 2 * beforeTime;
	const velocity = (beforeWeight + afterWeight) / (beforeWeight / before + afterWeight / after);
	// Bound the quintic Bézier handles so they stay ordered on each axis.
	const limit = 1.25 * Math.min(Math.abs(before), Math.abs(after));
	return Math.sign(velocity) * Math.min(Math.abs(velocity), limit);
}

export function createCameraPath(legs: readonly [CameraLeg, ...CameraLeg[]]): (elapsed: number) => MapBounds {
	const first = legs[0];
	if (legs.length === 1) {
		return elapsed => interpolateCamera(first.from, first.to, elapsed, first.duration, first.metroReframe);
	}

	const knots: { time: number; bounds: MapBounds; coordinates: readonly number[] }[] = [];
	const add = (time: number, bounds: MapBounds) =>
		knots.push({ time, bounds, coordinates: cameraCoordinates(bounds) });
	add(0, first.from);
	let duration = 0;
	for (const [index, leg] of legs.entries()) {
		const sample = (fraction: number) => {
			const elapsed = leg.duration * fraction;
			add(duration + elapsed, interpolateCamera(leg.from, leg.to, elapsed, leg.duration, leg.metroReframe));
		};
		// Keep the gentle endpoints and the approved midpoint split between pan and magnification.
		if (index === 0) sample(0.2);
		sample(0.5);
		if (index === legs.length - 1) sample(0.8);
		duration += leg.duration;
		add(duration, leg.to);
	}

	const velocities = knots.map((knot, index) => {
		const previous = knots[index - 1];
		const next = knots[index + 1];
		if (!previous || !next) return [0, 0, 0, 0];
		const beforeTime = knot.time - previous.time;
		const afterTime = next.time - knot.time;
		return knot.coordinates.map((value, axis) =>
			waypointVelocity(
				(value - previous.coordinates[axis]!) / beforeTime,
				(next.coordinates[axis]! - value) / afterTime,
				beforeTime,
				afterTime,
			),
		);
	});

	return elapsed => {
		if (elapsed <= 0) return first.from;
		if (elapsed >= duration) return knots.at(-1)!.bounds;
		const index = knots.findIndex(knot => knot.time > elapsed);
		const from = knots[index - 1]!;
		const to = knots[index]!;
		if (from.time === elapsed) return from.bounds;
		const span = to.time - from.time;
		const t = (elapsed - from.time) / span;
		const t3 = t ** 3;
		const blend = t3 * (10 - 15 * t + 6 * t * t);
		const beforeVelocity = span * t * (1 - t) ** 3 * (1 + 3 * t);
		const afterVelocity = -span * t3 * (1 - t) * (4 - 3 * t);
		// Quintic Hermite interpolation shares velocity and zero acceleration at the joins.
		const coordinate = (axis: number) =>
			from.coordinates[axis]! +
			blend * (to.coordinates[axis]! - from.coordinates[axis]!) +
			beforeVelocity * velocities[index - 1]![axis]! +
			afterVelocity * velocities[index]![axis]!;
		const cx = coordinate(0);
		const cy = coordinate(1);
		const rx = Math.exp(coordinate(2)) / 2;
		const ry = Math.exp(coordinate(3)) / 2;
		return [cx - rx, unprojectLatitude(cy - ry), cx + rx, unprojectLatitude(cy + ry)];
	};
}
