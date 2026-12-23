import { Container, Input, matchesKey, type TUI } from "@f5-sales-demo/pi-tui";
import {
	completeFamilyReview,
	getModelFamilyDefinition,
	isModelFamilyId,
	type listModelFamilyProviders,
	MODEL_FAMILIES,
	type ModelFamilyId,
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

type Providers = ReturnType<typeof listModelFamilyProviders>;
const actionLabels = { refresh: "Refresh qualified routes", login: "Open /login" } as const;
type FamilyAction = keyof typeof actionLabels;

interface FamilySelectorOptions {
	providers: () => Providers;
	initialProvider?: string;
	scope: readonly string[];
	scopeUnavailable?: boolean;
	getStatus: AgentSession["getModelPickerStatus"];
	inspect: (id: ModelFamilyId) => ModelFamilyReview;
	prepare: (id: ModelFamilyId) => Promise<ModelFamilyReview>;
	apply: (id: ModelFamilyId, review: ModelFamilyReview) => Promise<void>;
	refresh: () => Promise<void>;
	onLogin: () => void;
	onCancel: () => void;
}

function sameAssignments(displayed: ModelFamilyReview, checked: ModelFamilyReview): boolean {
	return (
		MODEL_FAMILY_TIERS.every(tier => sameModelRoute(displayed.models[tier], checked.models[tier])) &&
		sameModelRoute(displayed.plan, checked.plan) &&
		String(displayed.fallback ?? []) === String(checked.fallback ?? [])
	);
}

export class ModelFamilySelectorComponent extends Container {
	#search = new Input();
	#details = new SelectorDetailPager();
	#selection: SelectorGroupSelection<ModelFamilyId, FamilyAction>;
	#displayed?: { id: ModelFamilyId; review: ModelFamilyReview };
	#verified?: { id: ModelFamilyId; catalog: ModelFamilyReview; review: ModelFamilyReview };
	#message?: string;
	#pending = false;
	#closed = false;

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
		const result =
			[status.family, status.savedFamily].find(
				(id): id is ModelFamilyId => isModelFamilyId(id) && candidates.includes(id),
			) ??
			candidates.find(id => completeFamilyReview(options.inspect(id))) ??
			candidates[0];
		this.#selection = new SelectorGroupSelection({ group: result ? "results" : "actions", result });
	}

	#view() {
		const query = this.#search.getValue().trim().toLowerCase();
		const groups = this.options.providers().map(provider => ({
			...provider,
			families: provider.families.filter(id =>
				`${provider.label} ${MODEL_FAMILIES[id].name}`.toLowerCase().includes(query),
			),
		}));
		const ids = groups.flatMap(provider => provider.families);
		const actions: FamilyAction[] = groups.length ? ["login", "refresh"] : ["login"];
		return { groups, ids, actions };
	}

	override render(width: number): string[] {
		const { scope, scopeUnavailable } = this.options;
		const height = Math.max(7, (this.tui.terminal?.rows ?? 24) - 2);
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

		const { groups, ids, actions } = this.#view();
		if (!ids.length) this.#selection.focusActions();
		const id = this.#selection.result(ids);
		const inResults = this.#selection.state.group === "results";
		const selectedAction = this.#selection.action(actions);
		const catalog = id && this.options.inspect(id);
		const review =
			id &&
			catalog &&
			this.#verified?.id === id &&
			sameAssignments(this.#verified.catalog, catalog) &&
			!catalog.error
				? this.#verified.review
				: catalog;
		this.#displayed = id && review ? { id, review } : undefined;
		let selectedBodyIndex: number | undefined;
		let selectedBodyStartIndex: number | undefined;
		const body: SelectorFrameLine[] = [];
		for (const provider of groups) {
			if (!provider.families.length) continue;
			const start = body.length;
			body.push(selectorProse(provider.label, "muted"));
			for (const family of provider.families) {
				if (family === id) {
					selectedBodyIndex = body.length;
					selectedBodyStartIndex = start;
				}
				const blocked = family === id ? review?.error : this.options.inspect(family).error;
				body.push(
					selectorRow(
						[`${MODEL_FAMILIES[family].name}${blocked ? " · Unavailable" : ""}`],
						[inner - 2],
						inResults && family === id,
						blocked ? "muted" : "text",
					),
				);
			}
		}
		if (!body.length)
			body.push(
				selectorProse(groups.length ? "No matching families." : "Connect a provider to choose a model family."),
			);
		const details = [
			...(this.#message ? [this.#message] : status.pending ? ["Model family change pending"] : []),
			...(id && review ? this.#assignmentDetails(id, review) : []),
		];
		return selectorFrame(
			width,
			height,
			"Model families",
			"",
			[...summary, ...this.#search.render(inner, "Search families: ")],
			body,
			details,
			selectorPickerHints(
				this.#pending
					? undefined
					: !inResults
						? "select"
						: review && completeFamilyReview(review)
							? "apply and save"
							: undefined,
				actions.length > 0,
				this.#search.getValue() ? "clear search" : this.options.initialProvider ? "back" : "close",
			),
			{
				selectedBodyIndex,
				selectedBodyStartIndex,
				selectedDetail: "provided",
				detailPager: this.#details,
				actions: actions.map(action =>
					selectorRow([actionLabels[action]], [inner - 2], !inResults && action === selectedAction),
				),
			},
		);
	}

	#assignmentDetails(id: ModelFamilyId, review: ModelFamilyReview): string[] {
		const { tierLabels } = getModelFamilyDefinition(id);
		const assignment = (tier: (typeof MODEL_FAMILY_TIERS)[number] | "plan", model: ModelFamilyReview["plan"]) => {
			const name = tier === "plan" ? "Plan" : (tierLabels?.[tier] ?? tier[0].toUpperCase() + tier.slice(1));
			const fallback = review.fallback?.includes(tier) ? " · Uses default" : "";
			const route = model ? `${modelSelector(model)} · ${model.api}` : "No qualified route";
			return `${name}${fallback} · ${route}`;
		};
		return [
			...(review.error ? [review.error] : []),
			...(["balanced", "utility", "frontier"] as const).map(tier => assignment(tier, review.models[tier])),
			...(review.plan && (!sameModelRoute(review.plan, review.models.frontier) || review.fallback?.includes("plan"))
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
				this.#verified = { id, catalog: this.options.inspect(id), review };
				this.#message = "Assignments changed. Check the updated routes before applying.";
				return;
			}
			await this.options.apply(id, review);
			this.#closed = true;
		} catch (error) {
			this.#verified = undefined;
			this.#message = error instanceof Error ? error.message : "Could not verify the connection.";
		} finally {
			this.#pending = false;
			this.tui.requestRender();
		}
	}

	async #refresh(): Promise<void> {
		this.#pending = true;
		this.#message = "Refreshing qualified routes…";
		this.tui.requestRender();
		try {
			await this.options.refresh();
			this.#message = "Routes refreshed.";
		} catch {
			this.#message = "Could not refresh the routes. Check the connection in /login.";
		} finally {
			this.#verified = undefined;
			this.#pending = false;
			this.tui.requestRender();
		}
	}

	handleInput(data: string): void {
		if (this.#closed || this.#pending) return;
		const { ids, actions } = this.#view();
		if (matchesSelectorKey(data, "cancel")) {
			if (this.#search.getValue()) {
				this.#search.setValue("");
				this.#selection.focusResults();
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
				this.#message = undefined;
			} else if (matchesSelectorKey(data, "confirm") || matchesKey(data, "ctrl+l")) {
				if (
					matchesKey(data, "ctrl+l") ||
					(this.#selection.state.group === "actions" && this.#selection.action(actions) === "login")
				) {
					this.#closed = true;
					this.options.onLogin();
				} else if (this.#selection.state.group === "actions") {
					void this.#refresh();
				} else {
					const displayed = this.#displayed;
					if (displayed && displayed.id === this.#selection.result(ids) && completeFamilyReview(displayed.review))
						void this.#apply(displayed.id, displayed.review);
				}
			} else {
				const previous = this.#search.getValue();
				this.#search.handleInput(data);
				if (this.#search.getValue() !== previous) this.#selection.focusResults();
			}
		}
		this.tui.requestRender();
	}
}
