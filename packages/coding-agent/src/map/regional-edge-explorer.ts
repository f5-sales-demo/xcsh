import { type Component, matchesKey, type SgrMouseEvent, truncateToWidth, visibleWidth } from "@f5-sales-demo/pi-tui";
import { ImageProtocol, TERMINAL } from "@f5-sales-demo/pi-tui/terminal-capabilities";
import { statusGlyph } from "../modes/components/service-status-symbols";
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
	transitionWaterFrame,
	type WaterFrame,
} from "./regional-edge-boundaries";
import type { RegionalEdgeMapData } from "./regional-edge-data";
import {
	type CameraLeg,
	countryCamera,
	countryCode,
	createCameraPath,
	fitMercatorFrame,
	fitNorthAnchoredFrame,
	type MapBounds,
	mapAspect,
	matchingSitesCamera,
	metroCamera,
	regionCamera,
	worldBounds,
	zoomProgress,
} from "./regional-edge-geography";
import {
	type MapImageCutout,
	RegionalEdgeMapImage,
	type RegionalEdgeMapStyle,
	regionalEdgeMapSize,
	renderRegionalEdgeMap,
} from "./regional-edge-map";

const frameInterval = 16;
const zoomDuration = 1_200;
const metroZoomDuration = 1_500;
const maxZoomAdvance = 4 * frameInterval;
const countryInternationalBorder: BoundaryRgb = [227, 187, 121];
const countrySubdivisionBorder: BoundaryRgb = [145, 191, 229];
const order = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

interface Entry {
	id: string;
	parent?: Entry;
	title: string;
	depth: number;
	status?: string;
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

interface ZoomLeg extends CameraLeg {
	origin: Entry;
	target: Entry;
	start: number;
}

interface ExplorerOptions {
	data(): RegionalEdgeMapData;
	maxRows?(): number;
	suspend?(): void;
	mapStyle(): RegionalEdgeMapStyle;
	reducedMotion(): boolean;
	showImages?(): boolean;
	requestRender(): void;
}

function pathToWorld(entry: Entry): Entry[] {
	const path = [entry];
	for (let parent = entry.parent; parent; parent = parent.parent) path.push(parent);
	return path;
}

function zoomStops(from: Entry, to: Entry): Entry[] {
	const source = pathToWorld(from);
	const destination = pathToWorld(to);
	const ancestor = source.findIndex(entry => destination.includes(entry));
	return [...source.slice(1, ancestor + 1), ...destination.slice(0, destination.indexOf(source[ancestor]!)).reverse()];
}

function regionalEntries(data: RegionalEdgeMapData, world: Entry): { entries: Entry[]; sites: RegionalEdge[] } {
	const regions = data.groups.toSorted((a, b) => order.compare(a.name, b.name));
	const matched = data.matched;
	const national = matched && administrativeLayer();
	const countryBorders = national ? [national] : [];
	const countryZoomBorders = national ? [{ ...national, color: countryInternationalBorder }] : [];
	const entries: Entry[] = [];
	const sites: RegionalEdge[] = [];
	for (const region of regions) {
		const title = region.name.replace(/\s+PoPs$/i, "");
		const regionSites = region.members.flatMap(member => matched?.[member.id] ?? []);
		const affected = region.members.filter(member => member.status !== "operational").length;
		const count = affected ? `${affected} of ${region.members.length} affected` : region.members.length;
		const continent: Entry = {
			id: `region:${region.id}`,
			parent: world,
			title: `${title} · ${count}`,
			depth: 0,
			status: region.status,
			bounds: regionCamera(title, regionSites),
			anchorNorth: true,
			boundaries: countryBorders,
			sites: regionSites,
			mapLabel: title,
		};
		entries.push(continent);
		sites.push(...regionSites);
		const countries = Map.groupBy(
			region.members.map(member => ({
				member,
				...regionalEdgeLocation(member.name),
			})),
			item => item.country,
		);
		for (const [country, locations] of [...countries].sort(([a], [b]) => order.compare(a, b))) {
			const countrySites = locations.flatMap(({ member }) => matched?.[member.id] ?? []);
			const code = countryCode(country);
			const subdivisions = matched && code ? administrativeLayer(code) : undefined;
			const boundaries = subdivisions
				? [{ ...subdivisions, color: countrySubdivisionBorder }, ...countryZoomBorders]
				: countryZoomBorders;
			const detail = matched && code === "CA" ? canadaWater() : undefined;
			const cities = Map.groupBy(locations, location => location.metro);
			// City-territories share the detailed shoreline and outline with their metro view.
			const territory = matched && code && cities.has(country) ? metroBoundary(code, country) : undefined;
			const countryEntry: Entry = {
				id: `country:${region.id}:${country}`,
				parent: continent,
				title: country,
				depth: 1,
				bounds: territory?.bounds
					? metroCamera(territory.bounds, countrySites)
					: countryCamera(country, countrySites),
				boundaries: territory?.layer ? [{ ...territory.layer, color: countryInternationalBorder }] : boundaries,
				land: territory?.land ?? detail?.land,
				water: territory && code ? () => metroWater(code, country) : detail && (() => detail.water),
				sites: countrySites,
				mapLabel: country,
			};
			entries.push(countryEntry);
			locations.sort((a, b) =>
				order.compare(
					[a.state, a.metro, matched?.[a.member.id]?.name].join(", "),
					[b.state, b.metro, matched?.[b.member.id]?.name].join(", "),
				),
			);
			for (const location of locations) {
				const { member, metro, state, networkOnly } = location;
				const site = matched?.[member.id];
				const metroSites = cities.get(metro)!.flatMap(({ member }) => matched?.[member.id] ?? []);
				const limits = matched && code ? metroBoundary(code, metro) : undefined;
				const label = limits?.label ?? metro;
				entries.push({
					id: `pop:${member.id}`,
					parent: countryEntry,
					title: site
						? [metro + (networkOnly ? " (Network)" : ""), state, site.name].filter(Boolean).join(", ")
						: member.name,
					depth: 2,
					status: member.status,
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

export class RegionalEdgeExplorer implements Component {
	#data?: RegionalEdgeMapData;
	#entries: Entry[] = [];
	#open = false;
	#alignFocus = false;
	#userSelection?: string;
	#bar = { toggleStart: 0, toggleEnd: 0, closeStart: 0, closeEnd: 0 };
	#sites: RegionalEdge[] = [];
	#offset = 0;
	#listHeight = 0;
	#menuTop = 0;
	readonly #world = { id: "world", title: "World", depth: 0, bounds: worldBounds(), anchorNorth: true };
	#focus = this.#world.id;
	#selected: Entry = this.#world;
	#aspect = mapAspect;
	#motion?: {
		leg: ZoomLeg;
		remaining: ZoomLeg[];
		camera(elapsed: number): MapBounds;
		frame: MapBounds;
		lastTick: number;
		elapsed: number;
		retainedLand?: MetroLand;
		boundaries: BoundaryFrame[];
		water?: WaterFrame;
	};
	#timer?: ReturnType<typeof setTimeout>;
	#pressed?: Entry;
	#hover?: Entry;
	#hasCoordinates = false;
	#dropdown?: { top: number; left: number; width: number; lines: string[] };
	#renderingImage?: RegionalEdgeMapImage;
	readonly #image: RegionalEdgeMapImage;
	readonly #menuImage: RegionalEdgeMapImage;

	constructor(private readonly options: ExplorerOptions) {
		const showImages = () => options.showImages?.() === true;
		this.#image = new RegionalEdgeMapImage(options.requestRender, showImages);
		this.#menuImage = new RegionalEdgeMapImage(options.requestRender, showImages);
	}

	get dropdown() {
		return this.#dropdown;
	}

	get bar() {
		return this.#bar;
	}

	get dropdownOpen(): boolean {
		return this.#open;
	}

	openDropdown(height: number): void {
		this.#open = true;
		this.#alignFocus = true;
		this.#listHeight = Math.min(this.#entries.length, height - Number(height > 1) - Number(height > 2));
		this.#focus = this.#selected.id === "matches" ? this.#world.id : this.#selected.id;
	}

	dismissDropdown(): boolean {
		if (!this.#open) return false;
		this.#open = false;
		this.#pressed = this.#hover = undefined;
		this.options.requestRender();
		return true;
	}

	invalidate(): void {}

	unmount(): void {
		this.options.suspend?.();
		this.reset();
	}

	reset(): void {
		this.dismissDropdown();
		this.#userSelection = undefined;
		this.#data = undefined;
		this.#settle();
		this.#disposeImages();
	}

	#disposeImages(): void {
		this.#image.dispose();
		this.#menuImage.dispose();
		this.#renderingImage = undefined;
	}

	#settle(): void {
		if (this.#timer !== undefined) clearTimeout(this.#timer);
		this.#timer = this.#motion = undefined;
	}

	#schedule(): void {
		const motion = this.#motion;
		if (this.#timer !== undefined || !motion || this.#renderingImage?.pending) return;
		const delay = Math.min(frameInterval, motion.leg.duration - motion.elapsed);
		this.#timer = setTimeout(
			() => {
				this.#timer = undefined;
				// The image-ready redraw schedules the next pose once the previous pose is placed.
				if (this.#renderingImage?.pending) return;
				const now = performance.now();
				// A pending raster can outlast the timeline. Resume with a bounded camera step.
				motion.elapsed += Math.min(now - motion.lastTick, maxZoomAdvance);
				motion.lastTick = now;
				if (this.options.reducedMotion()) this.#settle();
				else if (motion.elapsed >= motion.leg.duration) {
					const next = motion.remaining.shift();
					if (next)
						this.#beginLeg(next, motion.remaining, motion.camera, now, motion.elapsed - motion.leg.duration);
					else this.#settle();
				} else motion.frame = motion.camera(motion.leg.start + motion.elapsed);
				this.options.requestRender();
				this.#schedule();
			},
			Math.max(0, motion.lastTick + delay - performance.now()),
		);
	}

	#fit(entry: Entry): MapBounds {
		return !entry.bounds || entry.anchorNorth
			? fitNorthAnchoredFrame(entry.bounds ?? this.#world.bounds, this.#aspect)
			: fitMercatorFrame(entry.bounds, this.#aspect, entry.keepCenter === true);
	}

	#zoomLegs(origin: Entry, from: MapBounds, stops: readonly Entry[]): ZoomLeg[] {
		const legs: ZoomLeg[] = [];
		let start = 0;
		for (const target of stops) {
			if (!target.bounds) continue;
			const to = this.#fit(target);
			if (from.every((value, axis) => value === to[axis])) {
				origin = target;
				continue;
			}
			const fromMetro = origin.depth === 2;
			const toMetro = target.depth === 2;
			const duration = fromMetro || toMetro ? metroZoomDuration : zoomDuration;
			legs.push({ origin, target, from, to, start, duration, metroReframe: fromMetro !== toMetro });
			origin = target;
			from = to;
			start += duration;
		}
		return legs;
	}

	#beginLeg(
		leg: ZoomLeg,
		remaining: ZoomLeg[],
		camera: (elapsed: number) => MapBounds,
		now: number,
		elapsed = 0,
	): void {
		const previous = this.#motion;
		const retained = previous && previous.elapsed < previous.leg.duration ? previous.retainedLand : undefined;
		this.#motion = {
			leg,
			remaining,
			camera,
			frame: camera(leg.start + elapsed),
			lastTick: now,
			elapsed,
			retainedLand:
				leg.target.depth === 2 ? undefined : (retained ?? (leg.origin.depth === 2 ? leg.origin.land : undefined)),
			boundaries: this.#boundaryFrames().filter(frame => frame.opacity > 0),
			water: this.#waterFrame(),
		};
	}

	#select(entry: Entry): void {
		this.#focus = this.#userSelection = entry.id;
		this.dismissDropdown();
		if (entry.id === this.#selected.id) return;
		const motion = this.#motion;
		if (!this.#hasCoordinates || !entry.bounds || this.options.reducedMotion()) {
			this.#settle();
		} else {
			const origin = motion
				? motion.elapsed < motion.leg.duration / 2
					? motion.leg.origin
					: motion.leg.target
				: this.#selected;
			const stops = zoomStops(origin, entry);
			if (!stops.length) stops.push(entry);
			if (this.#timer !== undefined) clearTimeout(this.#timer);
			this.#timer = undefined;
			const [first, ...remaining] = this.#zoomLegs(origin, motion?.frame ?? this.#fit(origin), stops);
			if (first) this.#beginLeg(first, remaining, createCameraPath([first, ...remaining]), performance.now());
			else this.#settle();
		}
		this.#selected = entry;
		this.options.requestRender();
		this.#schedule();
	}

	#boundaryFrames(): BoundaryFrame[] {
		const active = (this.#motion?.leg.target ?? this.#selected).boundaries ?? [];
		if (!this.#motion) return active.map(layer => ({ layer, opacity: 1 }));
		const progress = zoomProgress(this.#motion.elapsed, this.#motion.leg.duration);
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
		const active = (this.#motion?.leg.target ?? this.#selected).water?.();
		if (!this.#motion) return active && { data: active, opacity: 1 };
		const progress = zoomProgress(this.#motion.elapsed, this.#motion.leg.duration);
		return transitionWaterFrame(this.#motion.water, active, progress);
	}

	#scroll(offset: number): void {
		this.#offset = Math.max(0, Math.min(offset, this.#entries.length - this.#listHeight));
		this.#hover = this.#pressed = undefined;
	}

	#syncData(): void {
		const data = this.options.data();
		if (this.#data === data) return;
		this.#data = data;
		const { entries, sites } = regionalEntries(data, this.#world);
		this.#entries = [this.#world, ...entries];
		this.#sites = sites;
		this.#world.bounds = worldBounds(sites);
		this.#hasCoordinates = sites.some(site => site.latitude !== undefined && site.longitude !== undefined);
		const focus = entries.find(entry => entry.id === data.focus);
		const matches = data.queryMatches?.flatMap(id => data.matched?.[id] ?? []);
		const overview: Entry =
			data.queryMatches?.length && !focus
				? {
						id: "matches",
						parent: this.#world,
						title: "Matching Regional Edges",
						depth: 0,
						bounds: matchingSitesCamera(matches ?? []),
						sites: matches,
						mapLabel: "Matching Regional Edges",
					}
				: this.#world;
		const previous = this.#selected;
		this.#selected = this.#entries.find(entry => entry.id === this.#userSelection) ?? focus ?? overview;
		if (
			!this.#open ||
			!this.#entries.some(entry => entry.id === this.#focus) ||
			(this.#focus === previous.id && this.#selected.id !== previous.id)
		) {
			this.#focus = this.#selected.id === "matches" ? this.#world.id : this.#selected.id;
			this.#alignFocus = true;
		}
		this.#settle();
		this.#disposeImages();
		this.#pressed = this.#hover = undefined;
	}

	render(width: number, dropdownHeight?: number, closeFocused = false): string[] {
		this.#syncData();
		if (this.#motion && this.options.reducedMotion()) this.#settle();
		const framed = width >= 8;
		const maxRows = this.options.maxRows?.();
		const size = regionalEdgeMapSize(width, maxRows, framed);
		const toggleStart = framed ? 3 : 0;
		const style = this.options.mapStyle();
		let cutout: MapImageCutout | undefined;
		this.#dropdown = undefined;
		if (this.#open && dropdownHeight !== undefined) {
			const supportsCutout =
				this.#hasCoordinates &&
				this.#selected.bounds &&
				size.columns >= 20 &&
				size.rows > 1 &&
				TERMINAL.imageProtocol === ImageProtocol.Kitty &&
				theme.getSymbolPreset() !== "ascii" &&
				style !== "quadrants" &&
				this.options.showImages?.();
			const menuWidth = Math.min(46, width - toggleStart);
			// The image placement command lives on the final canvas row.
			const height = supportsCutout ? Math.min(dropdownHeight, size.rows - 1) : dropdownHeight;
			if (menuWidth < 6 || height < 1) this.dismissDropdown();
			else {
				const lines = this.renderDropdown(menuWidth, height);
				this.#dropdown = { top: 1, left: toggleStart, width: menuWidth, lines };
				if (supportsCutout) cutout = { left: toggleStart, width: menuWidth, rows: lines.length };
			}
		}
		const { count, rows } = this.#renderCanvas(width, maxRows, framed, style, cutout);
		this.#schedule();
		const box = theme.boxRound;
		const border = (text: string) => theme.fg("borderMuted", text);
		const foreground = (text: string) => theme.fg("contentAccent", text);
		const panel = (text: string) => theme.bg("toolPendingBg", text);
		const inside = width - (framed ? 5 : 0);
		const title = this.#selected.mapLabel ?? this.#world.title;
		const ascii = theme.getSymbolPreset() === "ascii";
		const arrow = this.#open ? (ascii ? "^" : "▴") : ascii ? "v" : "▾";
		const cursor = `${theme.nav.cursor} `;
		const marker = (focused: boolean) => (focused && !this.#open ? cursor : " ".repeat(visibleWidth(cursor)));
		const close = truncateToWidth(`${marker(closeFocused)}${width >= 38 ? "Close" : ascii ? "x" : "×"}`, inside);
		const closeWidth = visibleWidth(close);
		const toggle = truncateToWidth(
			`${marker(!closeFocused)}Regional Edges ${arrow}`,
			Math.max(0, inside - closeWidth - 1),
		);
		const toggleWidth = visibleWidth(toggle);
		const room = Math.max(0, inside - toggleWidth - closeWidth - 4);
		const full = [title, count, count && this.#selected.limitUnavailable && "City limits unavailable"]
			.filter(Boolean)
			.join(" · ");
		const shortCount = count?.replace(/^(?:●|o) /, "").replace(" API", "");
		const titleRoom = Math.max(0, room - (shortCount ? visibleWidth(shortCount) + 3 : 0));
		const shortTitle = visibleWidth(title) <= titleRoom ? title : (title.split(" · ").at(-1) ?? title);
		const summary =
			visibleWidth(full) <= room
				? full
				: [truncateToWidth(shortTitle, titleRoom), shortCount].filter(Boolean).join(" · ");
		const compact = truncateToWidth(safeToolText(summary), room);
		const context = compact ? `  ${foreground(compact)}` : "";
		const gap = Math.min(2, Math.max(0, inside - toggleWidth - visibleWidth(context) - closeWidth));
		const closeStart = toggleStart + toggleWidth + visibleWidth(context) + gap;
		this.#bar = { toggleStart, toggleEnd: toggleStart + toggleWidth, closeStart, closeEnd: closeStart + closeWidth };
		const controls = foreground(theme.bold(toggle)) + context + " ".repeat(gap) + foreground(close);
		if (!framed) return ["", panel(controls), ...rows];
		const rule = (start: string, content: string, end: string) => {
			const cap = box.horizontal.repeat(Math.max(0, width - visibleWidth(content) - 5));
			return panel(border(`${start}${box.horizontal} `) + content + border(` ${cap}${end}`));
		};
		const heading = rule(box.topLeft, controls, box.topRight);
		const imageEnd = rows.findLastIndex(row => TERMINAL.isImageLine(row));
		const rail = panel(border(box.vertical));
		const body = rows.map((row, index) =>
			index <= imageEnd ? row : rail + row + panel(" ".repeat(Math.max(0, width - visibleWidth(row) - 2))) + rail,
		);
		const hints = this.#keyHints(inside, ascii, closeFocused);
		const bottom = rule(box.bottomLeft, foreground(hints), box.bottomRight);
		return ["", heading, ...body, bottom];
	}

	#keyHints(width: number, ascii: boolean, closeFocused: boolean): string {
		const horizontal = ascii ? "Left/Right" : "←/→";
		const move = ascii ? "Up/Down" : "↑/↓";
		const enter = this.#open ? "Select" : closeFocused ? "Close" : "Open";
		const esc = this.#open ? "Back" : "Close";
		const essential = `Enter ${enter}  Esc ${esc}`;
		if (!this.#open) {
			const hints = `${horizontal}/Tab Focus  ${essential}`;
			return visibleWidth(hints) <= width ? hints : truncateToWidth(essential, width);
		}
		const overflow = this.#entries.length > this.#listHeight;
		const paging = overflow ? "PgUp/Dn Page  " : "";
		const full = `${move}/Tab Move  ${horizontal} Level  ${paging}Home/End Jump  ${essential}`;
		const compact = `${ascii ? "Up/Dn" : move} Tab ${ascii ? "L/R" : horizontal} ${overflow ? "PgUp/Dn " : ""}Home/End  ${essential}`;
		return [full, compact, essential].find(hint => visibleWidth(hint) <= width) ?? truncateToWidth(essential, width);
	}

	#renderCanvas(
		width: number,
		maxRows: number | undefined,
		framed: boolean,
		style: RegionalEdgeMapStyle,
		cutout?: MapImageCutout,
	): { count?: string; rows: string[] } {
		const size = regionalEdgeMapSize(width, maxRows, framed);
		const { columns, aspect } = size;
		const messageLine = (message: string) =>
			theme.bg("toolPendingBg", theme.fg("contentAccent", truncateToWidth(safeToolText(message), columns)));
		if (!this.#hasCoordinates || !this.#selected.bounds || columns < 20) {
			this.#disposeImages();
			const message =
				this.#data?.message ??
				(this.#entries.length === 1
					? "No published Regional Edges available."
					: columns < 20
						? "Widen the terminal to view the map."
						: "Regional Edge coordinates unavailable.");
			return { rows: [messageLine(message)] };
		}
		this.#aspect = aspect;
		const useBrailleText =
			this.#dropdown && !cutout && style === "auto" && TERMINAL.imageProtocol && this.options.showImages?.();
		this.#renderingImage = cutout ? this.#menuImage : this.#dropdown ? undefined : this.#image;
		const [mapLabel = "", ...map] = renderRegionalEdgeMap(
			this.#motion ? this.#sites : (this.#selected.sites ?? this.#sites),
			width,
			useBrailleText ? "braille" : style,
			this.#renderingImage,
			{
				cutout,
				bounds: this.#motion?.frame ?? this.#fit(this.#selected),
				keepCenter: true,
				maxRows,
				framed,
				boundaries: this.#boundaryFrames(),
				moving: this.#motion !== undefined,
				land: this.#motion?.retainedLand ?? (this.#motion?.leg.target ?? this.#selected).land,
				water: this.#waterFrame(),
			},
		);
		let canvas = map;
		if (cutout && this.#menuImage.pending && !map.some(line => TERMINAL.isImageLine(line))) {
			const held = this.#image.heldFrame(width, size.rows);
			if (held) {
				// Keep the last full image until the version with a cutout is ready to accept the menu.
				canvas = held;
				this.#dropdown = undefined;
			}
		}
		return {
			count: Bun.stripANSI(mapLabel).replace(/^Regional Edge map · /, ""),
			rows: this.#data?.message ? [...canvas, messageLine(this.#data.message)] : canvas,
		};
	}

	renderDropdown(width: number, height: number): string[] {
		const ascii = theme.getSymbolPreset() === "ascii";
		const box = theme.boxRound;
		const border = (text: string) => theme.fg("borderMuted", text);
		const panel = (text: string) => theme.bg("toolPendingBg", text);
		const bottom = height > 1;
		this.#menuTop = Number(height > 2);
		const previousHeight = this.#listHeight;
		this.#listHeight = Math.min(this.#entries.length, height - Number(bottom) - this.#menuTop);
		const focus = this.#focusIndex();
		if (this.#alignFocus || previousHeight !== this.#listHeight) {
			this.#scroll(focus - Math.floor(this.#listHeight / 2));
			this.#alignFocus = false;
		} else if (focus < this.#offset) this.#scroll(focus);
		else if (focus >= this.#offset + this.#listHeight) this.#scroll(focus - this.#listHeight + 1);
		else this.#offset = Math.max(0, Math.min(this.#offset, this.#entries.length - this.#listHeight));

		const rail = box.vertical;
		const cursor = `${theme.nav.cursor} `;
		const cursorWidth = visibleWidth(cursor);
		const lines = this.#entries.slice(this.#offset, this.#offset + this.#listHeight).map((entry, index) => {
			const marker = entry.id === this.#focus ? cursor : " ".repeat(cursorWidth);
			const selected = entry.id === this.#selected.id;
			const current = selected && width >= 24 ? " [current]" : selected && width >= 12 ? " *" : "";
			const badge = entry.status && width >= 16 ? ` ${statusGlyph(entry.status)}` : "";
			const available = Math.max(0, width - 4 - cursorWidth - visibleWidth(current + badge));
			const prefix = " ".repeat(Math.min(entry.depth * 2, Math.max(0, available - 1)));
			const label = truncateToWidth(safeToolText(entry.title), available - prefix.length);
			const text = selected ? theme.bold(label) : entry.id === this.#hover?.id ? theme.underline(label) : label;
			const right =
				index === 0 && this.#offset > 0
					? ascii
						? "^"
						: "↑"
					: index === this.#listHeight - 1 && this.#offset + this.#listHeight < this.#entries.length
						? ascii
							? "v"
							: "↓"
						: rail;
			const padding = " ".repeat(Math.max(0, available - prefix.length - visibleWidth(label)));
			const row = marker + prefix + text + current + padding + badge;
			const edge = right === rail ? border(right) : theme.fg("contentAccent", right);
			return panel(`${border(rail)} ${theme.fg("contentAccent", row)} ${edge}`);
		});
		const rule = box.horizontal.repeat(width - 2);
		if (this.#menuTop) lines.unshift(panel(border(box.topLeft + rule + box.topRight)));
		if (bottom) lines.push(panel(border(box.bottomLeft + rule + box.bottomRight)));
		return lines;
	}

	leaveDropdown(): void {
		this.#pressed = this.#hover = undefined;
	}

	#focusIndex(): number {
		return Math.max(
			0,
			this.#entries.findIndex(entry => entry.id === this.#focus),
		);
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape")) {
			this.dismissDropdown();
			return;
		}
		const index = this.#focusIndex();
		if (matchesKey(data, "enter")) {
			const entry = this.#entries[index];
			if (entry) this.#select(entry);
			return;
		}
		let next = index;
		const page = Math.max(1, this.#listHeight - 1);
		if (matchesKey(data, "up") || matchesKey(data, "shift+tab")) next--;
		else if (matchesKey(data, "down") || matchesKey(data, "tab")) next++;
		else if (matchesKey(data, "pageUp")) next -= page;
		else if (matchesKey(data, "pageDown")) next += page;
		else if (matchesKey(data, "left") && index > 0) {
			const depth = this.#entries[index]!.depth;
			next = this.#entries.findLastIndex((entry, i) => i < index && entry.depth < depth);
		} else if (matchesKey(data, "right")) {
			const child = this.#entries[index + 1];
			if (child && (index === 0 || child.depth > this.#entries[index]!.depth)) next++;
		} else if (matchesKey(data, "home")) next = 0;
		else if (matchesKey(data, "end")) next = this.#entries.length - 1;
		this.#focus = this.#entries[Math.max(0, Math.min(next, this.#entries.length - 1))]?.id ?? this.#world.id;
	}

	routeMouse(event: SgrMouseEvent, row: number): void {
		if (event.wheel !== null) {
			this.#scroll(this.#offset + event.wheel * 3);
			const focus = Math.max(this.#offset, Math.min(this.#focusIndex(), this.#offset + this.#listHeight - 1));
			this.#focus = this.#entries[focus]?.id ?? this.#world.id;
			return;
		}
		const item = row - this.#menuTop;
		const entry = item >= 0 && item < this.#listHeight ? this.#entries[item + this.#offset] : undefined;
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
