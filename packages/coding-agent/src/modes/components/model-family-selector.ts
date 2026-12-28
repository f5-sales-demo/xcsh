import {
	Container,
	Input,
	isKeyRepeat,
	matchesKey,
	type SgrMouseEvent,
	type TUI,
	visibleWidth,
} from "@f5-sales-demo/pi-tui";
import {
	completeFamilyReview,
	getModelFamilyDefinition,
	isModelFamilyId,
	MODEL_FAMILIES,
	type ModelFamilyId,
	type ModelFamilyPickerState,
	type ModelFamilyProvider,
	type ModelFamilyReview,
	modelSelector,
} from "../../routing/model-families";
import { MODEL_FAMILY_TIERS, sameModelRoute } from "../../routing/model-family-registry";
import type { AgentSession } from "../../session/agent-session";
import {
	matchesSelectorKey,
	SelectorDetailPager,
	type SelectorFrameLine,
	SelectorGroupSelection,
	selectorFrame,
	selectorFrameContentWidth,
	selectorPickerHints,
	selectorProse,
	selectorRow,
} from "./selector-frame";

type Providers = readonly ModelFamilyProvider[];
const actionLabels = { refresh: "Refresh provider catalog", login: "Reconnect provider" } as const;
type FamilyAction = keyof typeof actionLabels;
type Recovery = NonNullable<ModelFamilyPickerState["recovery"]>;
const recoveryLabels: Record<Recovery["kind"], string> = {
	login: "Sign-in required",
	checking: "Checking catalog",
	refresh: "Refresh catalog",
	unqualified: "No approved route",
};

export interface FamilyPickerPosition {
	query: string;
	cursor: number;
	family?: ModelFamilyId;
}

interface FamilySelectorOptions {
	providers: () => Providers;
	initialProvider?: string;
	position?: FamilyPickerPosition;
	scope: readonly string[];
	scopeUnavailable?: boolean;
	getStatus: AgentSession["getModelPickerStatus"];
	inspect: (id: ModelFamilyId) => ModelFamilyPickerState;
	prepare: (id: ModelFamilyId) => Promise<ModelFamilyReview>;
	apply: (id: ModelFamilyId, review: ModelFamilyReview) => Promise<void>;
	refresh: (id: ModelFamilyId) => Promise<void>;
	onLogin: (position: FamilyPickerPosition, provider?: string) => void;
	onCancel: () => void;
}

function sameAssignments(displayed: ModelFamilyReview, checked: ModelFamilyReview): boolean {
	return (
		MODEL_FAMILY_TIERS.every(tier => sameModelRoute(displayed.models[tier], checked.models[tier])) &&
		sameModelRoute(displayed.plan, checked.plan) &&
		(displayed.credentialBinding === undefined || displayed.credentialBinding === checked.credentialBinding) &&
		String(displayed.fallback ?? []) === String(checked.fallback ?? [])
	);
}

export class ModelFamilySelectorComponent extends Container {
	#search = new Input();
	#details = new SelectorDetailPager();
	#selection: SelectorGroupSelection<ModelFamilyId, FamilyAction>;
	#displayed?: { id: ModelFamilyId } & ModelFamilyPickerState;
	#verified?: { id: ModelFamilyId; catalog: ModelFamilyReview; review: ModelFamilyReview };
	#hitRows = new Map<number, { id: ModelFamilyId; recovery?: Recovery }>();
	#message?: string;
	#pending = false;
	#closed = false;
	readonly inlineMouseTracking = true;

	get focused(): boolean {
		return this.#search.focused;
	}

	set focused(value: boolean) {
		this.#search.focused = value;
	}

	constructor(
		private tui: Pick<TUI, "terminal" | "requestRender">,
		private options: FamilySelectorOptions,
	) {
		super();
		const status = options.getStatus();
		const providers = options.providers();
		const families = providers.flatMap(provider => provider.families);
		const preferred = providers.find(provider => provider.id === options.initialProvider);
		const candidates = preferred?.families ?? families;
		if (options.position) {
			this.#search.setValue(options.position.query);
			this.#search.setCursorPosition(options.position.cursor);
		}
		const result =
			options.position?.family ??
			[status.family, status.savedFamily].find(
				(id): id is ModelFamilyId => isModelFamilyId(id) && candidates.includes(id),
			) ??
			candidates.find(id => completeFamilyReview(options.inspect(id).review)) ??
			candidates[0];
		this.#selection = new SelectorGroupSelection({ group: result ? "results" : "actions", result });
	}

	#view() {
		const query = this.#search.getValue().trim().toLowerCase();
		const groups = this.options
			.providers()
			.map(provider => ({
				...provider,
				visible: provider.families.filter(id =>
					`${provider.label} ${MODEL_FAMILIES[id].name}`.toLowerCase().includes(query),
				),
			}))
			.filter(provider => provider.visible.length > 0);
		const ids = groups.flatMap(provider => provider.visible);
		const id = this.#selection.result(ids);
		const state = id ? this.options.inspect(id) : undefined;
		const actions: FamilyAction[] = state && !state.recovery ? ["login", "refresh"] : ["login"];
		return { groups, ids, id, state, actions } as const;
	}

	override render(width: number): string[] {
		this.#hitRows.clear();
		const { scope, scopeUnavailable } = this.options;
		const height = this.tui.terminal?.rows ?? 24;
		const inner = selectorFrameContentWidth(width);
		const status = this.options.getStatus();
		const active = status.family
			? MODEL_FAMILIES[status.family].label
			: status.model
				? modelSelector(status.model)
				: "None";
		const saved = status.savedFamily !== "none" ? MODEL_FAMILIES[status.savedFamily].label : "None";
		const summary =
			(status.family ?? "none") === status.savedFamily && (!status.model || !!status.family)
				? [`Current and default · ${active}`]
				: [`Current · ${active}`, `Default · ${saved}`];
		if (scope.length) {
			return selectorFrame(
				width,
				height,
				"Launch restriction · --models",
				"",
				summary,
				[...(scopeUnavailable ? ["No qualified models match the launch scope"] : []), ...scope].map(value =>
					selectorProse(value),
				),
				[],
				selectorPickerHints(undefined, false, "close"),
			);
		}

		const { groups, ids, id, state, actions } = this.#view();
		const directReview =
			!!this.options.initialProvider && this.options.providers().flatMap(group => group.families).length === 1;
		if (!ids.length) this.#selection.focusActions();
		const inResults = this.#selection.state.group === "results";
		const selectedAction = this.#selection.action(actions);
		const catalog = state?.review;
		const review =
			id &&
			catalog &&
			this.#verified?.id === id &&
			!catalog.error &&
			sameAssignments(this.#verified.catalog, catalog)
				? this.#verified.review
				: catalog;
		const recovery = state?.recovery;
		this.#displayed = id && review ? { id, review, recovery } : undefined;
		const labels = new Map<ModelFamilyId, string>();
		for (const provider of groups) {
			for (const family of provider.visible) {
				const definition = MODEL_FAMILIES[family];
				labels.set(
					family,
					provider.subscription || definition.name === provider.label ? provider.label : definition.name,
				);
			}
		}
		const names = [...labels.values()];
		const body: SelectorFrameLine[] = [];
		const hits = new Map<number, { id: ModelFamilyId; recovery?: Recovery }>();
		let selectedBodyIndex: number | undefined;
		let selectedBodyStartIndex: number | undefined;
		let selectedLabel: string | undefined;
		for (const provider of groups) {
			const start = body.length;
			const heading = provider.visible.length > 1;
			if (heading) body.push(selectorProse(provider.label, "muted"));
			for (const family of provider.visible) {
				const blocked = family === id ? recovery : this.options.inspect(family).recovery;
				const name = labels.get(family)!;
				const label = names.indexOf(name) === names.lastIndexOf(name) ? name : `${name} · ${provider.label}`;
				const suffix = blocked ? recoveryLabels[blocked.kind] : undefined;
				const rowLabel = suffix ? `${label} · ${suffix}` : label;
				const narrow = visibleWidth(rowLabel) > inner - 2;
				if (family === id) {
					selectedBodyIndex = body.length;
					selectedBodyStartIndex = heading ? start : undefined;
					if (narrow) selectedLabel = rowLabel;
				}
				hits.set(body.length, { id: family, recovery: blocked });
				const focused = inResults && family === id;
				if (suffix && narrow && visibleWidth(suffix) < inner - 5) {
					body.push(
						selectorRow(
							[label, suffix],
							[inner - 4 - visibleWidth(suffix), visibleWidth(suffix)],
							focused,
							"muted",
						),
					);
				} else {
					body.push(selectorRow([rowLabel], [inner - 2], focused, blocked ? "muted" : "text"));
				}
			}
		}
		if (!body.length) {
			body.push(
				selectorProse(
					this.#search.getValue() ? "No matching families." : "No families match your provider settings.",
				),
			);
		}
		const details = [
			...(this.#message && this.#message !== review?.error
				? [this.#message]
				: status.pending
					? ["Model family change pending"]
					: []),
			...(selectedLabel ? [selectedLabel] : []),
			...(id && review ? this.#assignmentDetails(id, review) : []),
		];
		let primary: string | undefined;
		if (!this.#pending) {
			if (!inResults && selectedAction) primary = "select";
			else if (recovery?.kind === "login") primary = "sign in";
			else if (recovery?.kind === "refresh" || recovery?.kind === "unqualified") primary = "refresh catalog";
			else if (review && completeFamilyReview(review)) primary = "apply and save";
		}
		return selectorFrame(
			width,
			height,
			directReview ? "Review model family" : "Model families",
			"",
			directReview ? [] : this.#search.render(inner, "Search families: "),
			body,
			details,
			[],
			{
				selectedBodyIndex,
				selectedBodyStartIndex,
				selectedDetail: "provided",
				detailPager: this.#details,
				onBodyLine: (row, index) => {
					const hit = hits.get(index);
					if (hit) this.#hitRows.set(row, hit);
				},
				pickerLayout: {
					actionRows: Object.keys(actionLabels).length,
					selectedActionIndex: selectedAction === undefined ? undefined : actions.indexOf(selectedAction),
					confirm: primary,
					confirmLabels: ["select", "sign in", "refresh catalog", "apply and save"],
					cancel: this.#search.getValue() ? "clear search" : this.options.initialProvider ? "back" : "close",
					summary,
				},
				actions: actions.map(action =>
					selectorRow([actionLabels[action]], [inner - 2], !inResults && action === selectedAction),
				),
			},
		);
	}

	#assignmentDetails(id: ModelFamilyId, review: ModelFamilyReview): string[] {
		const { alternativeLabel, tierEfforts, tierLabels } = getModelFamilyDefinition(id);
		const assignment = (
			tier: (typeof MODEL_FAMILY_TIERS)[number] | "plan",
			model: NonNullable<ModelFamilyReview["plan"]>,
		) => {
			const name = tier === "plan" ? "Plan" : (tierLabels?.[tier] ?? tier[0].toUpperCase() + tier.slice(1));
			const fallback = review.fallback?.includes(tier) ? ` · ${alternativeLabel ?? "Uses default"}` : "";
			const effort = tierEfforts ? ` · ${tierEfforts[tier]}` : "";
			return `${name}${fallback} · ${modelSelector(model)}${effort} · ${model.api}`;
		};
		return [
			...(review.error ? [review.error] : []),
			...(["balanced", "utility", "frontier"] as const).flatMap(tier => {
				const model = review.models[tier];
				return model ? [assignment(tier, model)] : [];
			}),
			...(review.plan &&
			(tierEfforts || !sameModelRoute(review.plan, review.models.frontier) || review.fallback?.includes("plan"))
				? [assignment("plan", review.plan)]
				: []),
			...(!review.error ? ["Applies to this conversation and saves as default."] : []),
		];
	}

	async #apply(id: ModelFamilyId, displayed: ModelFamilyReview): Promise<void> {
		this.#pending = true;
		this.#message = "Checking qualified routes…";
		this.tui.requestRender();
		try {
			const review = await this.options.prepare(id);
			if (!completeFamilyReview(review)) {
				this.#verified = undefined;
				this.#message = review.error ?? "A qualified route is unavailable.";
				return;
			}
			if (!sameAssignments(displayed, review)) {
				this.#verified = { id, catalog: this.options.inspect(id).review, review };
				this.#message = "Assignments changed. Check the updated routes before applying.";
				return;
			}
			await this.options.apply(id, review);
			this.#closed = true;
		} catch (error) {
			this.#verified = undefined;
			this.#message = error instanceof Error ? error.message : "Could not verify the connection.";
		} finally {
			this.#hitRows.clear();
			this.#displayed = undefined;
			this.#pending = false;
			this.tui.requestRender();
		}
	}

	async #refresh(id: ModelFamilyId): Promise<void> {
		this.#pending = true;
		this.#message = "Refreshing provider catalog…";
		this.tui.requestRender();
		try {
			await this.options.refresh(id);
			this.#message = undefined;
		} catch {
			this.#message = "Could not refresh the provider catalog. Press Enter to retry.";
		} finally {
			this.#hitRows.clear();
			this.#displayed = undefined;
			this.#verified = undefined;
			this.#pending = false;
			this.tui.requestRender();
		}
	}

	#login(family?: ModelFamilyId, provider?: string): void {
		this.#closed = true;
		this.options.onLogin(
			{
				query: this.#search.getValue(),
				cursor: this.#search.getCursorPosition(),
				family,
			},
			provider,
		);
	}

	#recover(id: ModelFamilyId, recovery: Recovery): void {
		const current = this.options.inspect(id).recovery;
		if (current?.kind !== recovery.kind || current.provider !== recovery.provider) return;
		if (recovery.kind === "login") this.#login(id, recovery.provider);
		if (recovery.kind === "refresh" || recovery.kind === "unqualified") void this.#refresh(id);
	}

	routeMouse(event: SgrMouseEvent, row: number, col: number): void {
		if (
			this.#closed ||
			this.#pending ||
			!event.leftClick ||
			col <= 0 ||
			col >= Math.min(100, this.tui.terminal.columns) - 1
		)
			return;
		const hit = this.#hitRows.get(row);
		if (!hit || !this.#view().ids.includes(hit.id)) return;
		this.#selection.selectResult(hit.id);
		this.#clearSelectionRender();
		if (hit.recovery) this.#recover(hit.id, hit.recovery);
		this.tui.requestRender();
	}

	#clearSelectionRender(): void {
		this.#displayed = undefined;
		this.#hitRows.clear();
		this.#message = undefined;
	}

	handleInput(data: string): void {
		if (this.#closed || this.#pending || (matchesSelectorKey(data, "confirm") && isKeyRepeat(data))) return;
		const { ids, id, actions } = this.#view();
		if (matchesSelectorKey(data, "cancel")) {
			if (this.#search.getValue()) {
				this.#search.setValue("");
				this.#selection.focusResults();
				this.#clearSelectionRender();
			} else {
				this.#closed = true;
				this.options.onCancel();
			}
		} else if (!this.options.scope.length) {
			if (!ids.length) this.#selection.focusActions();
			if (this.#details.handleInput(data)) {
				this.tui.requestRender();
				return;
			}
			if (this.#selection.handleInput(data, ids, actions)) {
				this.#clearSelectionRender();
			} else if (matchesSelectorKey(data, "confirm") || matchesKey(data, "ctrl+l")) {
				const action = this.#selection.state.group === "actions" ? this.#selection.action(actions) : undefined;
				if (matchesKey(data, "ctrl+l") || action === "login") {
					this.#login(id);
				} else if (action === "refresh" && id) {
					void this.#refresh(id);
				} else {
					const displayed = this.#displayed;
					if (displayed && displayed.id === id) {
						if (displayed.recovery) this.#recover(id, displayed.recovery);
						else if (completeFamilyReview(displayed.review)) void this.#apply(id, displayed.review);
					}
				}
			} else {
				if (this.options.initialProvider && this.options.providers().flatMap(group => group.families).length === 1)
					return;
				const previous = this.#search.getValue();
				this.#search.handleInput(data);
				if (this.#search.getValue() !== previous) {
					this.#selection.focusResults();
					this.#clearSelectionRender();
				}
			}
		}
		this.tui.requestRender();
	}
}
