import {
	Container,
	getKeybindings,
	Input,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { isContextId } from "@f5-sales-demo/pi-utils";
import { formatKeyHints } from "../../config/keybindings";
import { savedContextOrigin } from "../../services/saved-context-schema";
import type { XcTenantScope } from "../../services/tenant-session-binding";
import { type ContextChoice, type ContextTarget, contextSelectionCommands } from "../../services/xcsh-context";
import { delegatedApiBase, isDelegatedTenant } from "../../services/xcsh-delegated-access";
import { theme } from "../theme/theme";
import {
	matchesSelectorKey,
	selectorCancelHint,
	selectorCompactRow,
	selectorFrame,
	selectorFrameContentWidth,
	selectorKeys,
	selectorRow,
} from "./selector-frame";

export interface ContextPickerChoice extends ContextChoice {
	scope?: XcTenantScope;
	earlierSession?: boolean;
}

const commandLabels = { create: "Create profile", manage: "Manage profiles", clear: "Clear search" } as const;
type PickerCommand = keyof typeof commandLabels;

export type ContextPickerResult =
	| { target: ContextTarget; action: "activate" | "actions"; scope?: XcTenantScope; origin?: string }
	| { action: "create" | "manage" };

export interface ContextPickerState {
	search: string;
	focus: "profiles" | "commands";
	profile?: string;
	command: PickerCommand;
}

interface ProfileRow {
	choice: ContextPickerChoice;
	key: string;
	label: string;
	search: string[];
	details: string[];
}

const clean = (value: string) => Bun.stripANSI(value).replace(/[\p{Cc}\p{Bidi_Control}]/gu, "");

function profileRows(choices: ContextPickerChoice[]): ProfileRow[] {
	const unique = new Map(
		choices
			.filter(({ target, context }) => context && isContextId(target.name) && savedContextOrigin(context.apiUrl))
			.map(choice => [choice.target.name, choice]),
	);
	const commands = new Map(
		contextSelectionCommands({ choices: [...unique.values()] }).map(entry => [entry.target.name, entry]),
	);
	return choices.map(choice => {
		const { target, context, scope, error, duplicates } = choice;
		const command = commands.get(target.name);
		const origin = context && savedContextOrigin(context.apiUrl);
		const route = isDelegatedTenant(scope) ? scope : undefined;
		const url = origin && (scope?.kind !== "managed" || route) ? delegatedApiBase(origin, route) : undefined;
		const id = clean(target.name);
		const name = command?.scope ?? id;
		const label = route
			? `${route.routeName} · ${name}`
			: scope?.kind === "operating"
				? `Operating tenant · ${name}`
				: name;
		const expiry = context?.metadata?.expiresAt;
		const expiresAt = expiry ? Date.parse(expiry) : Number.NaN;
		// Saved origins and validated route identifiers are the only inputs to the displayed URL.
		const details = [
			`API URL: ${url ?? "Unavailable"}`,
			...(route
				? [`Operating connection: ${name}`, `Route: ${route.routeName}`, `Tenant ID: ${route.tenantId}`]
				: []),
			...(command?.needsId ? [`Profile ID: ${command.idPrefix}`] : []),
			...(Number.isFinite(expiresAt) ? [`Credential expiry: ${new Date(expiresAt).toISOString()}`] : []),
			...(error ? [clean(error)] : []),
			...(duplicates?.length ? ["Duplicate credentials"] : []),
		];
		return {
			choice,
			key: JSON.stringify([target.name, scope?.kind, route?.tenantId]),
			label: command?.needsId ? `${command.idPrefix} · ${label}` : label,
			search: [label, id, command?.exactValue ?? "", origin ?? "", url ?? ""].map(value => value.toLowerCase()),
			details,
		};
	});
}

export function contextActionsKey(): string {
	const keys = getKeybindings();
	return keys.getDefinition("app.context.actions") ? formatKeyHints(keys.getKeys("app.context.actions")) : "Ctrl+O";
}

export class ContextPicker extends Container {
	#search = new Input();

	get focused(): boolean {
		return this.#search.focused;
	}

	set focused(focused: boolean) {
		this.#search.focused = focused;
	}
	#profiles: ProfileRow[];
	#selection: Omit<ContextPickerState, "search">;
	#profileOffset = 0;
	#pageSize = 1;
	#detailOffset = 0;
	#detailLength = 0;
	#detailCapacity = 1;
	#suggestedTarget?: ContextTarget;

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
		this.#profiles = profileRows(choices);
		const profile = this.#profiles.find(row => this.#isActive(row.choice)) ?? this.#profiles[0];
		this.#selection = state
			? { focus: state.focus, profile: state.profile, command: state.command }
			: { focus: "profiles", profile: profile?.key, command: "create" };
		if (state) {
			this.#search.setValue(state.search);
			this.#search.setCursorToEnd();
		}
		this.#reconcileSelection();
	}

	get state(): ContextPickerState {
		return { search: this.#search.getValue(), ...this.#selection };
	}

	setSuggestedTarget(target: ContextTarget | undefined): void {
		this.#suggestedTarget = target;
	}

	refresh(choices: ContextPickerChoice[]): void {
		this.#profiles = profileRows(choices);
		this.#reconcileSelection();
	}

	#isActive(choice: ContextPickerChoice): boolean {
		return (
			this.active?.name === choice.target.name &&
			choice.scope?.kind !== "operating" &&
			this.activeManagedTenantId === (choice.scope?.kind === "managed" ? choice.scope.tenantId : undefined)
		);
	}

	#status(choice: ContextPickerChoice): string {
		if (choice.error) return "Unavailable";
		if (this.#isActive(choice)) return "Active";
		if (choice.duplicates?.length) return "Duplicate credentials";
		if (choice.earlierSession || choice.scope || this.#suggestedTarget?.name === choice.target.name)
			return "Earlier session";
		return "—";
	}

	#filtered(): ProfileRow[] {
		const query = clean(this.#search.getValue()).toLowerCase();
		return this.#profiles.filter(row => row.search.some(value => value.includes(query)));
	}

	#commands(): PickerCommand[] {
		return this.#search.getValue() ? ["create", "manage", "clear"] : ["create", "manage"];
	}

	#rememberProfile(profile: ProfileRow): void {
		if (this.#selection.profile !== profile.key) {
			this.#selection.profile = profile.key;
			this.#detailOffset = 0;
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
		const commandRows = commands.map(command => {
			const focused = !profileFocused && this.#selection.command === command;
			const row = selectorRow([commandLabels[command]], [inner - 2], focused).content;
			return focused ? theme.bg("selectedBg", row) : row;
		});
		const frame = (lines: string[]) =>
			selectorFrame(
				width,
				height,
				"Choose a profile",
				"",
				[],
				lines.map(line => selectorCompactRow(line)),
				[],
				[],
			);
		if (width < 4 || height < 4) {
			return height > 0 ? [truncateToWidth("Choose a profile", width)] : [];
		}
		if (inner < 14 || height < 12) {
			const selected = profileFocused ? profile?.label : commandLabels[this.#selection.command];
			return frame([
				`${theme.nav.cursor} ${selected ?? ""}`,
				...commandRows.filter((_, i) => profileFocused || commands[i] !== this.#selection.command),
			]);
		}

		const wide = width >= 80;
		const gap = "   ";
		const tableWidth = wide ? Math.max(37, Math.floor((inner - gap.length) * 0.44)) : inner;
		const detailsWidth = wide ? inner - tableWidth - gap.length : inner;
		const statusWidth = Math.min(21, Math.max(6, tableWidth - 16));
		const nameWidth = tableWidth - statusWidth - 4;
		const tableRow = (name: string, status: string, focused = false, heading = false) => {
			const label = status === "Duplicate credentials" && statusWidth < 21 ? "Duplicate creds" : status;
			const row = selectorRow([name, label], [nameWidth, statusWidth], focused, heading ? "muted" : "text");
			return focused ? theme.bg("selectedBg", row.content) : row.content;
		};

		// The frame uses four structural rows. Reserve section headings and commands before paging either pane.
		const commandsHeight = commands.length + 1;
		const mainHeight = height - 4 - commandsHeight;
		const hints = [
			`${selectorKeys("up")}/${selectorKeys("down")} · Tab · ${selectorCancelHint(this.#search.getValue() ? "clear search" : "close")}`,
			`${selectorKeys("confirm")}: select · ${contextActionsKey()}: actions`,
			`${selectorKeys("pageUp").replace(/pageup/gi, "PgUp")}/${selectorKeys("pageDown").replace(/pagedown/gi, "PgDn")} · Ctrl+N/P details`,
		].flatMap(hint => wrapTextWithAnsi(hint, inner));
		const headers = wide ? 2 : 3;
		const warnings = this.directoryWarnings.slice(0, Math.max(0, mainHeight - headers - 2)).map(clean);
		const showColumns = mainHeight > headers + warnings.length + 1;
		const fixedRows = headers + warnings.length + Number(showColumns);
		const visibleHints = hints.slice(0, Math.max(0, mainHeight - fixedRows - (wide ? 3 : 4)));
		const available = mainHeight - fixedRows - visibleHints.length;

		const details = (profile?.details ?? []).flatMap(line => wrapTextWithAnsi(line, detailsWidth));
		this.#detailLength = details.length;
		this.#detailCapacity = wide ? available : Math.min(details.length, Math.floor((available - 1) / 2));
		this.#detailOffset = Math.min(this.#detailOffset, Math.max(0, details.length - this.#detailCapacity));
		const preview = details.slice(this.#detailOffset, this.#detailOffset + this.#detailCapacity);
		this.#pageSize = Math.max(1, wide ? available : available - preview.length);
		this.#profileOffset = Math.max(
			0,
			Math.min(this.#profileOffset, index, filtered.length - this.#pageSize),
			index - this.#pageSize + 1,
		);

		const [search] = this.#search.render(inner, "Search: ");
		const table = [
			theme.bold("Saved profiles"),
			...(showColumns ? [tableRow(nameWidth >= 10 ? "Connection" : "Name", "Status", false, true)] : []),
			...filtered
				.slice(this.#profileOffset, this.#profileOffset + this.#pageSize)
				.map(row => tableRow(row.label, this.#status(row.choice), profileFocused && row === profile)),
			...(!filtered.length ? [theme.fg("muted", this.#search.getValue() ? "No matches" : "No saved profiles")] : []),
		];
		const detailLines = [theme.bold("Profile details"), ...preview];
		const sections = wide
			? Array.from({ length: Math.max(table.length, detailLines.length) }, (_, i) => {
					const left = table[i] ?? "";
					const padding = " ".repeat(Math.max(0, tableWidth - visibleWidth(left)));
					return `${left}${padding}${gap}${detailLines[i] ?? ""}`;
				})
			: [...table, ...detailLines];
		return frame([
			search,
			...warnings.map(warning => theme.fg("warning", warning)),
			...sections,
			theme.bold("Commands"),
			...commandRows,
			...visibleHints.map(hint => theme.fg("muted", hint)),
		]);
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
			const step = Math.max(1, this.#detailCapacity);
			this.#detailOffset = Math.max(
				0,
				Math.min(this.#detailLength - step, this.#detailOffset + (nextDetails ? step : -step)),
			);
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
				const choice = profiles[profileIndex]?.choice;
				if (!choice?.context || choice.error) return;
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
			"",
			[],
			this.#input.render(Math.max(1, width - 6)).map(line => selectorCompactRow(line)),
			[this.detail],
			["Enter: continue", selectorCancelHint("back")],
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
		return selectorFrame(
			width,
			this.rows(),
			this.title,
			"",
			[],
			this.options.map((label, index) => selectorCompactRow(label, index === this.#selected)),
			[],
			[
				`${selectorKeys("up")}/${selectorKeys("down")}: navigate · ${selectorKeys("confirm")}: select`,
				selectorCancelHint("back"),
			],
			{ selectedBodyIndex: this.#selected },
		);
	}
	handleInput(data: string): void {
		if (matchesSelectorKey(data, "cancel")) this.done();
		else if (matchesSelectorKey(data, "confirm")) this.done(this.#selected);
		else if (matchesSelectorKey(data, "up")) this.#selected = Math.max(0, this.#selected - 1);
		else if (matchesSelectorKey(data, "down")) this.#selected = Math.min(this.options.length - 1, this.#selected + 1);
	}
}
