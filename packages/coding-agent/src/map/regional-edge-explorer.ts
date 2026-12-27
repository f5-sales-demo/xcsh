import { matchesKey, type SgrMouseEvent, truncateToWidth, visibleWidth } from "@f5-sales-demo/pi-tui";
import type { ArtifactPanel } from "../modes/components/artifact-reader";
import { statusColor, statusGlyph } from "../modes/components/service-status-symbols";
import { safeToolText } from "../modes/components/tool-evidence";
import { theme } from "../modes/theme/theme";
import { type RegionalEdge, regionalEdgeLocation } from "../services/regional-edges";
import {
	administrativeLayer,
	type BoundaryFrame,
	type BoundaryLayer,
	type BoundaryRgb,
	canadaWater,
	type MetroLand,
	type MetroWater,
	metroBoundary,
	metroWater,
	transitionBoundaryLayer,
	type WaterFrame,
} from "./regional-edge-boundaries";
import type { RegionalEdgeMapData } from "./regional-edge-data";
import {
	countryCamera,
	countryCode,
	fitMercatorFrame,
	fitNorthAnchoredFrame,
	interpolateCamera,
	type MapBounds,
	mapAspect,
	matchingSitesCamera,
	metroCamera,
	regionCamera,
	worldBounds,
	zoomProgress,
} from "./regional-edge-geography";
import {
	RegionalEdgeMapImage,
	type RegionalEdgeMapStyle,
	regionalEdgeMapSize,
	renderRegionalEdgeMap,
} from "./regional-edge-map";

const frameInterval = 16;
const zoomDuration = 400;
const canadaInternationalBorder: BoundaryRgb = [227, 187, 121];
const canadaProvincialBorder: BoundaryRgb = [145, 191, 229];
const order = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

interface Entry {
	id: string;
	title: string;
	depth: number;
	status?: string;
	muted?: boolean;
	bounds?: MapBounds;
	keepCenter?: boolean;
	anchorNorth?: boolean;
	sites?: readonly RegionalEdge[];
	boundaries?: readonly BoundaryLayer[];
	land?: MetroLand;
	water?: () => MetroWater | undefined;
	mapLabel?: string;
	limitUnavailable?: boolean;
}

interface ExplorerOptions {
	data(): RegionalEdgeMapData;
	query?: string;
	suspend?(): void;
	mapStyle(): RegionalEdgeMapStyle;
	reducedMotion(): boolean;
	showImages?(): boolean;
	requestRender(): void;
}

function regionalEntries(data: RegionalEdgeMapData): { entries: Entry[]; sites: RegionalEdge[] } {
	const regions = data.groups.toSorted((a, b) => order.compare(a.name, b.name));
	const matched = data.matched;
	const national = matched ? administrativeLayer() : undefined;
	const countryBorders = national ? [national] : [];
	const entries: Entry[] = [];
	const sites: RegionalEdge[] = [];
	for (const region of regions) {
		const title = region.name.replace(/\s+PoPs$/i, "");
		const regionSites = region.members.flatMap(member => matched?.[member.id] ?? []);
		const affected = region.members.filter(member => member.status !== "operational").length;
		const count = affected ? `${affected} of ${region.members.length} affected` : region.members.length;
		entries.push({
			id: `region:${region.id}`,
			title: `${title} · ${count}`,
			depth: 0,
			status: region.status,
			bounds: regionCamera(title, regionSites),
			anchorNorth: true,
			boundaries: countryBorders,
			sites: regionSites,
			mapLabel: title,
		});
		sites.push(...regionSites);
		if (!matched) {
			for (const member of region.members) {
				entries.push({
					id: `pop:${member.id}`,
					title: member.name,
					depth: 1,
					status: member.status,
					muted: regionalEdgeLocation(member.name).networkOnly,
				});
			}
			continue;
		}
		const countries = Map.groupBy(
			region.members.map(member => ({
				member,
				...regionalEdgeLocation(member.name),
			})),
			item => item.country,
		);
		for (const [country, locations] of [...countries].sort(([a], [b]) => order.compare(a, b))) {
			const countrySites = locations.flatMap(({ member }) => matched[member.id] ?? []);
			const code = countryCode(country);
			const subdivisions = code ? administrativeLayer(code) : undefined;
			const boundaries = subdivisions ? [subdivisions, ...countryBorders] : countryBorders;
			const detail = code === "CA" ? canadaWater() : undefined;
			const cities = Map.groupBy(locations, location => location.metro);
			entries.push({
				id: `country:${region.id}:${country}`,
				title: country,
				depth: 1,
				bounds: countryCamera(country, countrySites),
				boundaries:
					code === "CA"
						? boundaries.map(layer => ({
								...layer,
								color: layer.kind === "countries" ? canadaInternationalBorder : canadaProvincialBorder,
							}))
						: boundaries,
				land: detail?.land,
				water: detail && (() => detail.water),
				sites: countrySites,
				mapLabel: country,
			});
			locations.sort((a, b) =>
				order.compare(
					[a.state, a.metro, matched[a.member.id]?.name].join(", "),
					[b.state, b.metro, matched[b.member.id]?.name].join(", "),
				),
			);
			for (const location of locations) {
				const { member, metro, state, networkOnly } = location;
				const site = matched[member.id];
				const metroSites = cities.get(metro)!.flatMap(({ member }) => matched[member.id] ?? []);
				const limits = code ? metroBoundary(code, metro) : undefined;
				const label = limits?.label ?? metro;
				entries.push({
					id: `pop:${member.id}`,
					title: [metro + (networkOnly ? " (Network)" : ""), state, site?.name].filter(Boolean).join(", "),
					depth: 2,
					status: member.status,
					muted: networkOnly,
					bounds: metroCamera(limits?.bounds, metroSites, site),
					keepCenter: site?.latitude !== undefined && site.longitude !== undefined,
					sites: metroSites,
					boundaries: limits?.layer ? [limits.layer] : undefined,
					land: limits?.land,
					water: code ? () => metroWater(code, metro) : undefined,
					mapLabel: country === metro ? label : `${country} · ${label}`,
					limitUnavailable: !limits?.layer,
				});
			}
		}
	}
	return { entries, sites };
}

export class RegionalEdgeExplorer implements ArtifactPanel {
	#data?: RegionalEdgeMapData;
	#entries: Entry[] = [];
	#sites: RegionalEdge[] = [];
	#offset = 0;
	#listHeight = 0;
	readonly #world = { id: "world", title: "World", depth: 0, bounds: worldBounds(), anchorNorth: true };
	#focus = this.#world.id;
	#selected: Entry = this.#world;
	#aspect = mapAspect;
	#motion?: {
		from: MapBounds;
		to: MapBounds;
		frame: MapBounds;
		started: number;
		elapsed: number;
		boundaries: BoundaryFrame[];
		water?: WaterFrame;
	};
	#timer?: ReturnType<typeof setTimeout>;
	#pressed?: Entry;
	#hover?: Entry;
	#hits = new Map<number, { entry: Entry; start: number; end: number }>();
	#hasCoordinates = false;
	readonly #image: RegionalEdgeMapImage;

	constructor(private readonly options: ExplorerOptions) {
		this.#image = new RegionalEdgeMapImage(options.requestRender, () => options.showImages?.() === true);
	}

	get footer(): string {
		return this.#hasCoordinates ? "↑/↓ select · Enter zoom · Esc close" : "↑/↓ scroll · Esc close";
	}

	get hasMouseCapture(): boolean {
		return this.#pressed !== undefined;
	}

	suspend(): void {
		this.options.suspend?.();
		this.#resetPresentation();
	}

	#resetPresentation(): void {
		this.#settle();
		this.#image.dispose();
		this.#pressed = this.#hover = undefined;
		this.#hits.clear();
	}

	leaveMouse(): void {
		this.#hover = undefined;
	}

	#settle(): void {
		if (this.#timer !== undefined) clearTimeout(this.#timer);
		this.#timer = this.#motion = undefined;
	}

	#schedule(): void {
		if (this.#timer !== undefined || !this.#motion) return;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			const motion = this.#motion;
			if (!motion) return;
			if (this.options.reducedMotion()) {
				this.#settle();
			} else if (this.#image.pending) {
				// Let the next pose and its border opacity reach the canvas together.
				this.#schedule();
				return;
			} else {
				motion.elapsed = performance.now() - motion.started;
				if (motion.elapsed >= zoomDuration) this.#settle();
				else motion.frame = interpolateCamera(motion.from, motion.to, motion.elapsed, zoomDuration);
			}
			this.options.requestRender();
			this.#schedule();
		}, frameInterval);
	}

	#fit(entry: Entry): MapBounds {
		return entry.anchorNorth
			? fitNorthAnchoredFrame(entry.bounds!, this.#aspect)
			: fitMercatorFrame(entry.bounds!, this.#aspect, entry.keepCenter === true);
	}

	#select(entry: Entry): void {
		this.#focus = entry.id;
		if (!entry.bounds || entry.id === this.#selected.id) return;
		const boundaries = this.#boundaryFrames().filter(frame => frame.opacity > 0);
		const water = this.#waterFrame();
		const from = this.#motion?.frame ?? this.#fit(this.#selected);
		const to = this.#fit(entry);
		this.#selected = entry;
		if (this.options.reducedMotion() || from.every((value, i) => value === to[i])) {
			this.#settle();
		} else {
			this.#motion = { from, to, frame: from, started: performance.now(), elapsed: 0, boundaries, water };
			this.#schedule();
		}
		this.options.requestRender();
	}

	#boundaryFrames(): BoundaryFrame[] {
		const active = this.#selected.boundaries ?? [];
		if (!this.#motion) return active.map(layer => ({ layer, opacity: 1 }));
		const progress = zoomProgress(this.#motion.elapsed, zoomDuration);
		const previous = new Map(this.#motion.boundaries.map(frame => [frame.layer.id, frame]));
		const next = active.map(layer => {
			const from = previous.get(layer.id);
			previous.delete(layer.id);
			const opacity = from?.opacity ?? 0;
			return {
				layer: transitionBoundaryLayer(layer, from?.layer, progress),
				opacity: opacity + (1 - opacity) * progress,
			};
		});
		const outgoing = [...previous.values()].map(({ layer, opacity }) => ({
			layer,
			opacity: opacity * (1 - progress),
		}));
		return [...outgoing, ...next];
	}

	#waterFrame(): WaterFrame | undefined {
		const active = this.#selected.water?.();
		if (!this.#motion) return active && { data: active, opacity: 1 };
		const previous = this.#motion.water;
		const progress = zoomProgress(this.#motion.elapsed, zoomDuration);
		if (active && previous?.data.id === active.id)
			return { data: active, opacity: previous.opacity * (1 - progress) + progress };
		if (previous && (!active || progress < 0.5))
			return { data: previous.data, opacity: previous.opacity * (1 - progress) };
		return active && { data: active, opacity: progress };
	}

	#scroll(offset: number): void {
		this.#offset = Math.max(0, Math.min(offset, this.#entries.length - this.#listHeight));
		this.leaveMouse();
	}

	#syncData(): void {
		const data = this.options.data();
		if (this.#data === data) return;
		const previous = this.#data;
		this.#data = data;
		const { entries, sites } = regionalEntries(data);
		this.#entries = entries;
		this.#sites = sites;
		this.#world.bounds = worldBounds(sites);
		this.#hasCoordinates = sites.some(site => site.latitude !== undefined && site.longitude !== undefined);
		const focus = entries.find(entry => entry.id === data.focus);
		const bounds =
			this.options.query && this.options.query.toLowerCase() !== "world" && !focus
				? matchingSitesCamera(sites)
				: undefined;
		const overview = bounds
			? { ...this.#world, bounds, anchorNorth: false, mapLabel: "Matching Regional Edges" }
			: this.#world;
		const preferred = focus?.bounds ? focus : overview;
		this.#selected =
			previous?.matched && data.matched && !data.focus
				? (entries.find(entry => entry.id === this.#selected.id && entry.bounds) ?? preferred)
				: preferred;
		this.#focus = focus?.id ?? this.#selected.id;
		this.#offset = Math.max(0, entries.indexOf(focus ?? this.#selected));
		this.#resetPresentation();
	}

	renderMap(width: number, maxRows?: number): string[] {
		this.#syncData();
		const { columns, aspect } = regionalEdgeMapSize(width, maxRows);
		if (!this.#hasCoordinates || columns < 20) {
			this.#image.dispose();
			const message =
				this.#data?.message ??
				(this.#entries.length
					? `${this.options.query || "World"} · PoP names in the sidebar`
					: this.options.query
						? `No Regional Edges match “${this.options.query}”.`
						: "No published Regional Edges match.");
			return [theme.fg("muted", truncateToWidth(safeToolText(message), width))];
		}
		this.#aspect = aspect;
		const style = this.options.mapStyle();
		const [mapLabel = "", ...map] = renderRegionalEdgeMap(
			this.#motion ? this.#sites : (this.#selected.sites ?? this.#sites),
			width,
			style === "auto" ? "braille" : style,
			this.#image,
			{
				bounds: this.#motion?.frame ?? this.#fit(this.#selected),
				keepCenter: true,
				maxRows,
				boundaries: this.#boundaryFrames(),
				moving: this.#motion !== undefined,
				land: this.#selected.land,
				water: this.#waterFrame(),
			},
		);
		if (!map.length) return [];
		const count = Bun.stripANSI(mapLabel).replace(/^Regional Edge map · /, "");
		const title = this.#selected.mapLabel ?? this.#world.title;
		const label = truncateToWidth(
			safeToolText(
				[title, count, this.#selected.limitUnavailable && "City limits unavailable"].filter(Boolean).join(" · "),
			),
			width,
		);
		return [
			theme.fg("muted", label),
			...map,
			...(this.#data?.message ? [theme.fg("muted", truncateToWidth(this.#data.message, width))] : []),
		];
	}

	render(width: number, height: number): string[] {
		this.#hits.clear();
		this.#syncData();
		const lines: string[] = [];
		if (this.#hasCoordinates && width > 4 && height > 0) {
			const label = this.#link(this.#world, this.#world.title);
			this.#hits.set(0, { entry: this.#world, start: 0, end: visibleWidth(label) });
			lines.push(label);
		}
		this.#listHeight = Math.max(0, height - lines.length);
		this.#offset = Math.max(0, Math.min(this.#offset, this.#entries.length - this.#listHeight));
		for (const entry of this.#entries.slice(this.#offset, this.#offset + this.#listHeight)) {
			const prefix = " ".repeat(Math.min(entry.depth * 2, Math.max(0, width - 1)));
			const room = width - prefix.length;
			const badge = entry.status && room >= 10 ? theme.fg(statusColor(entry.status), statusGlyph(entry.status)) : "";
			const titleWidth = room - (visibleWidth(badge) + 2);
			const label = truncateToWidth(safeToolText(entry.title), Math.max(1, titleWidth));
			const actionable = this.#hasCoordinates && Boolean(entry.bounds);
			const text = actionable ? this.#link(entry, label) : theme.fg(entry.muted ? "muted" : "text", label);
			if (actionable)
				this.#hits.set(lines.length, { entry, start: prefix.length, end: prefix.length + visibleWidth(label) });
			lines.push(
				prefix +
					text +
					(badge ? " ".repeat(Math.max(0, room - visibleWidth(label) - visibleWidth(badge))) + badge : ""),
			);
		}
		return lines;
	}

	#link(entry: Entry, label: string): string {
		const focused = entry.id === this.#focus || entry.id === this.#hover?.id;
		const text = entry.id === this.#selected.id ? theme.bold(label) : label;
		const line = theme.fg(entry.muted ? "muted" : "text", theme.underline(text));
		return focused ? theme.inverse(line) : line;
	}

	handleInput(data: string): void {
		const up = matchesKey(data, "up") || matchesKey(data, "shift+tab");
		const down = matchesKey(data, "down") || matchesKey(data, "tab");
		if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
			this.#scroll(this.#offset + (matchesKey(data, "pageUp") ? -1 : 1) * Math.max(1, this.#listHeight - 1));
			return;
		}
		if (!this.#hasCoordinates) {
			if (up || down) this.#scroll(this.#offset + (up ? -1 : 1));
			return;
		}
		const links = [this.#world, ...this.#entries.filter(entry => entry.bounds)];
		const index = Math.max(
			0,
			links.findIndex(entry => entry.id === this.#focus),
		);
		if (matchesKey(data, "enter")) this.#select(links[index]!);
		if (!up && !down) return;
		const entry = links[Math.max(0, Math.min(links.length - 1, index + (up ? -1 : 1)))]!;
		this.#focus = entry.id;
		const row = this.#entries.indexOf(entry);
		if (row < 0) return;
		if (row < this.#offset) this.#scroll(row);
		else if (row >= this.#offset + this.#listHeight) this.#scroll(row - this.#listHeight + 1);
	}

	routeMouse(event: SgrMouseEvent, row: number, col: number): void {
		if (event.wheel !== null) {
			this.#scroll(this.#offset + event.wheel * 3);
			return;
		}
		const hit = this.#hits.get(row);
		const entry = hit && col >= hit.start && col < hit.end ? hit.entry : undefined;
		if (event.motion) {
			this.#hover = (event.button & 3) === 3 ? entry : undefined;
			if (entry !== this.#pressed) this.#pressed = undefined;
		}
		if (event.leftClick) this.#pressed = entry;
		if (!event.release) return;
		if (event.button === 0 && entry && entry === this.#pressed) this.#select(entry);
		this.#pressed = undefined;
	}
}
