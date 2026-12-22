import { Container, matchesKey, type TUI, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { LITELLM_MODEL_FAMILIES } from "../../routing/litellm-family";
import {
	completeFamilyReview,
	isLiteLLMFamily,
	type listModelFamilyProviders,
	MODEL_FAMILIES,
	MODEL_FAMILY_PROVIDERS,
	type ModelFamilyId,
	type ModelFamilyReview,
	modelSelector,
} from "../../routing/model-families";
import type { AgentSession } from "../../session/agent-session";
import {
	matchesSelectorKey,
	SelectorDetailPager,
	type SelectorFrameLine,
	selectorCancelHint,
	selectorFrame,
	selectorFrameContentWidth,
	selectorKeys,
	selectorNavigationHint,
	selectorProse,
	selectorRow,
} from "./selector-frame";

const APPLY = "Apply to this conversation and save as default";
const ROUTING_MODES = { auto: "Auto", shadow: "Shadow", off: "Off" } as const;
type Providers = ReturnType<typeof listModelFamilyProviders>;
type Provider = Providers[number];
type Review = { id: ModelFamilyId; pending: boolean; result?: ModelFamilyReview; error?: string };

interface FamilySelectorOptions {
	providers: Providers;
	initialProvider?: string;
	scope: readonly string[];
	getStatus: AgentSession["getModelPickerStatus"];
	getMode: (id: ModelFamilyId) => keyof typeof ROUTING_MODES;
	prepare: (id: ModelFamilyId) => Promise<ModelFamilyReview>;
	apply: (id: ModelFamilyId, review: ModelFamilyReview) => Promise<void>;
	onLogin: () => void;
	onCancel: () => void;
}

export class ModelFamilySelectorComponent extends Container {
	#cursor = 0;
	#familyCursor = 0;
	#provider?: Provider;
	#review?: Review;
	#details = new SelectorDetailPager();

	constructor(
		private tui: Pick<TUI, "terminal" | "requestRender">,
		private options: FamilySelectorOptions,
	) {
		super();
		const status = options.getStatus();
		const active = MODEL_FAMILY_PROVIDERS.find(
			provider => status.family && provider.families.includes(status.family),
		);
		const saved = MODEL_FAMILY_PROVIDERS.find(
			provider => status.savedFamily !== "none" && provider.families.includes(status.savedFamily),
		);
		const indexFor = (id: string | undefined, usable = false) =>
			options.providers.findIndex(provider => provider.id === id && (!usable || provider.usable));
		const focus = [
			indexFor(options.initialProvider),
			indexFor(active?.id ?? status.model?.provider),
			indexFor(saved?.id, true),
			options.providers.findIndex(provider => provider.usable),
		].find(index => index >= 0);
		this.#cursor = focus ?? options.providers.length;
		const initial = options.providers.find(provider => provider.id === options.initialProvider);
		if (!options.scope.length && initial) this.#openProvider(initial);
	}

	override render(width: number): string[] {
		const height = Math.max(5, (this.tui.terminal?.rows ?? 24) - 3);
		if (this.#review) return this.#renderReview(width, height, this.#review);
		if (this.#provider) {
			return this.#renderChoices(
				width,
				height,
				this.#provider.label,
				[],
				this.#provider.families.map(id => MODEL_FAMILIES[id].name),
				this.#familyCursor,
			);
		}
		const { scope, providers } = this.options;
		const status = this.options.getStatus();
		const active =
			status.family && !status.manualPin
				? `${MODEL_FAMILIES[status.family].label} · ${ROUTING_MODES[status.mode]}`
				: status.model
					? modelSelector(status.model)
					: "No model selected";
		const saved =
			status.savedFamily !== "none" ? MODEL_FAMILIES[status.savedFamily].label : (status.savedModel ?? "None");
		const summary = [
			`This conversation · ${active}${status.launchModel ? " · --model" : ""}`,
			`Saved for new conversations · ${saved}`,
		];
		if (status.pending) summary.push("A model family change is pending.");
		if (status.familyProblem) summary.push(status.familyProblem);
		if (scope.length) {
			return this.#renderChoices(
				width,
				height,
				"Model providers",
				summary,
				["Launch restriction · --models", ...scope],
				-1,
			);
		}
		return this.#renderChoices(
			width,
			height,
			"Model providers",
			summary,
			[
				...providers.map(provider =>
					provider.problem ? `${provider.label} · ${provider.problem}` : provider.label,
				),
				"Open /login",
			],
			this.#cursor,
		);
	}

	#renderChoices(
		width: number,
		height: number,
		title: string,
		summary: string[],
		choices: string[],
		selected: number,
	): string[] {
		const inner = selectorFrameContentWidth(width);
		return selectorFrame(
			width,
			height,
			title,
			"",
			summary,
			choices.map((choice, index) => selectorRow([choice], [inner - 2], index === selected)),
			[],
			selected < 0 ? [selectorCancelHint("close")] : [selectorNavigationHint(), selectorCancelHint()],
		);
	}

	#renderReview(width: number, height: number, review: Review): string[] {
		const { id, pending, result, error } = review;
		const policy = MODEL_FAMILIES[id];
		const issue = error ?? result?.error;
		const actions = pending
			? []
			: [`${selectorKeys("confirm")}: ${result?.error || !result ? "Check routes again" : APPLY}`];
		if (issue) actions.push("Ctrl+L: Open /login");
		actions.push(selectorCancelHint());
		const rows = pending
			? [result ? "Saving this family…" : "Checking approved routes…"]
			: this.#assignmentDetails(id, result);
		if (issue) rows.unshift(issue);
		const inner = selectorFrameContentWidth(width);
		const reserved = 6 + actions.flatMap(action => wrapTextWithAnsi(action, inner)).length;
		const page = this.#details.render(rows, inner, height - reserved);
		const body: SelectorFrameLine[] = page.map(line => selectorProse(line));
		return selectorFrame(
			width,
			height,
			this.#provider ? `${policy.name} · ${this.#provider.label}` : policy.label,
			`Routing mode · ${ROUTING_MODES[this.options.getMode(id)]}`,
			[],
			body,
			[],
			[...actions, ...(height > reserved + 1 ? this.#details.hint : [])],
		);
	}

	#assignmentDetails(id: ModelFamilyId, review: ModelFamilyReview | undefined): string[] {
		if (!review) return [];
		const anthropic = id === "litellm/anthropic";
		const tasks = {
			balanced: anthropic ? "Answer ordinary and quick requests" : "Answer ordinary requests",
			utility: anthropic ? "Classify intent when needed" : "Handle quick requests",
			frontier: "Handle complex turns",
			plan: "Plan work",
		};
		const rows = (["balanced", "utility", "frontier", "plan"] as const).flatMap(tier => {
			const model =
				tier === "plan"
					? (review.plan ?? (isLiteLLMFamily(id) ? review.models.frontier : undefined))
					: review.models[tier];
			if (tier === "plan" && !model) return [];
			const tierName = tier !== "plan" && isLiteLLMFamily(id) ? `${LITELLM_MODEL_FAMILIES[id].tiers[tier]} · ` : "";
			const unqualified = tier !== "plan" && review.unavailable?.includes(tier);
			return [
				`${tierName}${tasks[tier]}${review.fallback?.includes(tier) ? " · Uses default" : ""}`,
				model
					? `${modelSelector(model)} · ${model.api}${unqualified ? " · Unqualified" : ""}`
					: "No qualified route",
			];
		});
		if (review.fallback?.length) rows.unshift("Reduced coverage · Some tasks use the approved default.");
		return rows;
	}

	#openProvider(provider: Provider): void {
		this.#provider = provider;
		const family = this.options.getStatus().family;
		this.#familyCursor = family ? Math.max(0, provider.families.indexOf(family)) : 0;
		if (provider.families.length === 1) void this.#prepare(provider.families[0]);
	}

	async #prepare(id: ModelFamilyId): Promise<void> {
		const review: Review = { id, pending: true };
		this.#review = review;
		this.#details.reset();
		this.tui.requestRender();
		try {
			review.result = await this.options.prepare(id);
		} catch {
			review.error = "Could not check the connection. Retry or open /login.";
		} finally {
			review.pending = false;
			if (this.#review === review) this.tui.requestRender();
		}
	}

	handleInput(data: string): void {
		const review = this.#review;
		if (review) {
			if (matchesSelectorKey(data, "cancel")) {
				if (review.pending && review.result) return;
				this.#review = undefined;
				if (this.#provider?.families.length === 1) {
					this.#provider = undefined;
					if (this.options.initialProvider) this.options.onCancel();
				}
			} else if (matchesKey(data, "ctrl+l") && (review.error || review.result?.error)) {
				this.options.onLogin();
			} else if (matchesSelectorKey(data, "pageUp") || matchesSelectorKey(data, "pageDown")) {
				this.#details.page(matchesSelectorKey(data, "pageUp") ? -1 : 1);
			} else if (!review.pending && matchesSelectorKey(data, "confirm")) {
				if (!review.result || !completeFamilyReview(review.result)) void this.#prepare(review.id);
				else {
					review.pending = true;
					review.error = undefined;
					void this.options.apply(review.id, review.result).catch(error => {
						review.error = error instanceof Error ? error.message : String(error);
						review.pending = false;
						this.tui.requestRender();
					});
				}
			}
		} else if (matchesSelectorKey(data, "cancel")) {
			if (this.#provider && !this.options.initialProvider) this.#provider = undefined;
			else this.options.onCancel();
		} else if (!this.options.scope.length) {
			const step = matchesSelectorKey(data, "up") ? -1 : matchesSelectorKey(data, "down") ? 1 : 0;
			if (step) {
				if (this.#provider) {
					const { length } = this.#provider.families;
					this.#familyCursor = (this.#familyCursor + step + length) % length;
				} else {
					const length = this.options.providers.length + 1;
					this.#cursor = (this.#cursor + step + length) % length;
				}
			} else if (matchesSelectorKey(data, "confirm")) {
				if (this.#provider) void this.#prepare(this.#provider.families[this.#familyCursor]);
				else {
					const provider = this.options.providers[this.#cursor];
					if (provider) this.#openProvider(provider);
					else this.options.onLogin();
				}
			}
		}
		this.tui.requestRender();
	}
}
