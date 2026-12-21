import {
	Container,
	getKeybindings,
	Input,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { formatKeyHints } from "../../config/keybindings";
import type { XcTenantScope } from "../../services/tenant-session-binding";
import type { ContextTarget } from "../../services/xcsh-context";
import { theme } from "../theme/theme";
import { type ContextProfileChoice, cleanProfileText, contextProfileRows } from "./context-profile-display";
import {
	matchesSelectorKey,
	SelectorDetailPager,
	selectorCancelHint,
	selectorCompactRow,
	selectorFrame,
	selectorFrameContentWidth,
	selectorKeys,
	selectorNavigationHint,
	selectorProse,
	selectorRow,
} from "./selector-frame";

export type ContextPickerChoice = ContextProfileChoice;

const commandLabels = { create: "Create profile", manage: "Manage profiles", clear: "Clear search" } as const;
type PickerCommand = keyof typeof commandLabels;

export type ContextPickerResult =
	| { target: ContextTarget; action: "activate" | "actions"; scope?: XcTenantScope; origin?: string }
	| { action: "create" | "manage" };

export interface ContextPickerState {
	search: string;
	searchCursor: number;
	focus: "profiles" | "commands";
	profile?: string;
	command: PickerCommand;
}

type ProfileRow = ReturnType<typeof contextProfileRows>[number];

export function contextActionsKey(): string {
	const keys = getKeybindings();
	return keys.getDefinition("app.context.actions") ? formatKeyHints(keys.getKeys("app.context.actions")) : "Ctrl+O";
}

export class ContextPicker extends Container {
	#search = new Input();

	#profiles: ProfileRow[];
	#selection: Omit<ContextPickerState, "search" | "searchCursor">;
	#pageSize = 1;
	#details = new SelectorDetailPager();
	#suggestedTarget?: ContextTarget;

	get focused(): boolean {
		return this.#search.focused;
	}

	set focused(focused: boolean) {
		this.#search.focused = focused;
	}

	constructor(
		choices: ContextPickerChoice[],
		private readonly active: ContextTarget | null,
		private readonly done: (value?: ContextPickerResult) => void,
		private readonly rows: () => number = () => process.stdout.rows || 24,
		state?: ContextPickerState,
		private readonly directoryWarnings: string[] = [],
		private readonly activeManagedTenantId?: string,
	) {
		super();
		this.#profiles = contextProfileRows(choices, this.active, this.activeManagedTenantId, this.#suggestedTarget);
		const profile = this.#profiles.find(row => row.active) ?? this.#profiles[0];
		this.#selection = state
			? { focus: state.focus, profile: state.profile, command: state.command }
			: { focus: "profiles", profile: profile?.key, command: "create" };
		if (state) {
			this.#search.setValue(state.search);
			this.#search.setCursorPosition(state.searchCursor);
		}
		this.#reconcileSelection();
	}

	get state(): ContextPickerState {
		return { search: this.#search.getValue(), searchCursor: this.#search.getCursorPosition(), ...this.#selection };
	}

	setSuggestedTarget(target: ContextTarget | undefined): void {
		this.#suggestedTarget = target;
		this.refresh(this.#profiles.map(row => row.choice));
	}

	refresh(choices: ContextPickerChoice[]): void {
		this.#profiles = contextProfileRows(choices, this.active, this.activeManagedTenantId, this.#suggestedTarget);
		this.#reconcileSelection();
	}

	#filtered(): ProfileRow[] {
		const query = cleanProfileText(this.#search.getValue()).toLowerCase();
		return this.#profiles.filter(row => row.search.some(value => value.includes(query)));
	}

	#commands(): PickerCommand[] {
		return this.#search.getValue() ? ["create", "manage", "clear"] : ["create", "manage"];
	}

	#rememberProfile(profile: ProfileRow): void {
		if (this.#selection.profile !== profile.key) {
			this.#selection.profile = profile.key;
			this.#details.reset();
		}
	}

	#reconcileSelection(): void {
		const filtered = this.#filtered();
		if (filtered.length && !filtered.some(row => row.key === this.#selection.profile)) {
			this.#rememberProfile(filtered[0]);
		}
		if (!this.#search.getValue() && this.#selection.command === "clear") this.#selection.command = "create";
		if (!filtered.length && this.#selection.focus === "profiles") {
			this.#selection.focus = "commands";
			this.#selection.command = this.#search.getValue() ? "clear" : "create";
		}
	}

	override render(width: number): string[] {
		const height = this.rows();
		const inner = selectorFrameContentWidth(width);
		const filtered = this.#filtered();
		const commands = this.#commands();
		const index = filtered.findIndex(row => row.key === this.#selection.profile);
		const profile = filtered[index];
		const profileFocused = this.#selection.focus === "profiles";
		if (width < 4 || height < 4) {
			return height > 0 ? [truncateToWidth("Choose a profile", width)] : [];
		}

		const details = this.#details.render(
			profile ? [...(visibleWidth(profile.summary) > inner - 2 ? [profile.summary] : []), ...profile.details] : [],
			inner,
			Math.max(1, Math.floor(height / 5)),
		);
		const warnings = this.directoryWarnings
			.flatMap(warning => wrapTextWithAnsi(theme.fg("warning", cleanProfileText(warning)), inner))
			.slice(0, Math.max(0, Math.floor((height - 16) / 3)));
		const body = filtered.map(row => selectorRow([row.summary], [inner - 2], profileFocused && row === profile));
		return selectorFrame(
			width,
			height,
			"Choose a profile",
			"",
			[...this.#search.render(inner, "Search: "), ...warnings],
			body.length ? body : [selectorProse(this.#search.getValue() ? "No matches" : "No saved profiles", "muted")],
			details,
			[
				selectorNavigationHint(),
				[
					filtered.length ? "Tab: switch group" : "",
					selectorCancelHint(this.#search.getValue() ? "clear search" : "close"),
				]
					.filter(Boolean)
					.join(" · "),
				...this.#details.pagingHint("Ctrl+N/P"),
			],
			{
				bodyHeading: "Saved profiles",
				detailHeading: "Details",
				selectedBodyIndex: index,
				selectedDetail: "provided",
				onBodyViewport: capacity => {
					this.#pageSize = Math.max(1, capacity);
				},
				overflowHint: `${selectorKeys("pageUp")}/${selectorKeys("pageDown")}: profiles`,
				actions: [
					...commands.map(command =>
						selectorRow(
							[commandLabels[command]],
							[inner - 2],
							!profileFocused && this.#selection.command === command,
						),
					),
					...(profile?.available ? [selectorProse(`${contextActionsKey()}: Profile actions`, "muted")] : []),
				],
			},
		);
	}

	handleInput(data: string): void {
		if (matchesSelectorKey(data, "cancel")) {
			if (this.#search.getValue()) {
				this.#search.setValue("");
				this.#selection.focus = "profiles";
				this.#reconcileSelection();
			} else this.done();
			return;
		}
		const nextDetails = matchesKey(data, "ctrl+n");
		if (nextDetails || matchesKey(data, "ctrl+p")) {
			this.#details.page(nextDetails ? 1 : -1);
			return;
		}

		const profiles = this.#filtered();
		const commands = this.#commands();
		const profileIndex = profiles.findIndex(row => row.key === this.#selection.profile);
		const profileFocused = this.#selection.focus === "profiles";
		if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
			if (profiles.length) this.#selection.focus = profileFocused ? "commands" : "profiles";
			return;
		}

		const pageUp = matchesSelectorKey(data, "pageUp");
		const pageDown = matchesSelectorKey(data, "pageDown");
		if (pageUp || pageDown) {
			if (profiles.length) {
				const next = Math.max(
					0,
					Math.min(profiles.length - 1, profileIndex + (pageUp ? -this.#pageSize : this.#pageSize)),
				);
				this.#selection.focus = "profiles";
				this.#rememberProfile(profiles[next]);
			}
			return;
		}
		const up = matchesSelectorKey(data, "up");
		if (up || matchesSelectorKey(data, "down")) {
			const index = profileFocused ? profileIndex : profiles.length + commands.indexOf(this.#selection.command);
			const next = Math.max(0, Math.min(profiles.length + commands.length - 1, index + (up ? -1 : 1)));
			if (next < profiles.length) {
				this.#selection.focus = "profiles";
				this.#rememberProfile(profiles[next]);
			} else {
				this.#selection.focus = "commands";
				this.#selection.command = commands[next - profiles.length];
			}
			return;
		}

		const keys = getKeybindings();
		const actions = keys.getDefinition("app.context.actions")
			? keys.matches(data, "app.context.actions")
			: matchesKey(data, "ctrl+o");
		if (matchesSelectorKey(data, "confirm") || actions) {
			if (profileFocused) {
				const selected = profiles[profileIndex];
				const choice = selected?.choice;
				if (!selected?.available || !choice?.context) return;
				this.done({
					target: choice.target,
					action: actions ? "actions" : "activate",
					scope: choice.scope,
					origin: choice.context.apiUrl,
				});
			} else if (!actions) {
				if (this.#selection.command === "clear") {
					this.#search.setValue("");
					this.#selection.focus = "profiles";
					this.#reconcileSelection();
				} else this.done({ action: this.#selection.command });
			}
			return;
		}
		const before = this.#search.getValue();
		this.#search.handleInput(data);
		if (this.#search.getValue() !== before) {
			this.#selection.focus = "profiles";
			this.#reconcileSelection();
		}
	}
}

/** Small shared adapter for guided text input and action choices. */
export class ContextInput extends Container {
	#input = new Input();

	get focused(): boolean {
		return this.#input.focused;
	}

	set focused(focused: boolean) {
		this.#input.focused = focused;
	}

	constructor(
		private title: string,
		private detail: string,
		value: string,
		masked: boolean,
		private done: (value?: string) => void,
		private rows: () => number = () => process.stdout.rows || 24,
	) {
		super();
		this.#input.setValue(value);
		this.#input.setMasked(masked);
	}
	override render(width: number): string[] {
		return selectorFrame(
			width,
			this.rows(),
			this.title,
			this.detail,
			[],
			this.#input.render(selectorFrameContentWidth(width)).map(line => selectorCompactRow(line)),
			[],
			[selectorNavigationHint("continue"), selectorCancelHint("back")],
		);
	}
	handleInput(data: string): void {
		if (matchesSelectorKey(data, "cancel")) this.done();
		else if (matchesSelectorKey(data, "confirm")) this.done(this.#input.getValue());
		else this.#input.handleInput(data);
	}
}

export class ContextMenu extends Container {
	#selected = 0;
	constructor(
		private title: string,
		private options: string[],
		private done: (index?: number) => void,
		private rows: () => number = () => process.stdout.rows || 24,
	) {
		super();
	}
	override render(width: number): string[] {
		const inner = selectorFrameContentWidth(width);
		let selectedStart = 0;
		let selectedEnd = 0;
		const body = this.options.flatMap((label, index) => {
			const selected = index === this.#selected;
			const lines = wrapTextWithAnsi(label, Math.max(1, inner - 2));
			if (index < this.#selected) selectedStart += lines.length;
			if (selected) selectedEnd = selectedStart + lines.length - 1;
			return lines.map((line, i) =>
				selectorCompactRow((selected && i === 0 ? `${theme.nav.cursor} ` : "  ") + line, selected),
			);
		});
		return selectorFrame(
			width,
			this.rows(),
			this.title,
			"",
			[],
			body,
			[],
			[selectorNavigationHint(), selectorCancelHint("back")],
			{ selectedBodyIndex: selectedStart, selectedBodyEndIndex: selectedEnd },
		);
	}
	handleInput(data: string): void {
		if (matchesSelectorKey(data, "cancel")) this.done();
		else if (matchesSelectorKey(data, "confirm")) this.done(this.#selected);
		else if (matchesSelectorKey(data, "up")) this.#selected = Math.max(0, this.#selected - 1);
		else if (matchesSelectorKey(data, "down")) this.#selected = Math.min(this.options.length - 1, this.#selected + 1);
	}
}
