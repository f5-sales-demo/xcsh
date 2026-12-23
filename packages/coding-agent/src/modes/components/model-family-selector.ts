import { Container, matchesKey, type TUI, visibleWidth } from "@f5-sales-demo/pi-tui";
import { LITELLM_MODEL_FAMILIES } from "../../routing/litellm-family";
import {
	ABLITERATION_FAMILY_ID,
	completeFamilyReview,
	formatModelFamily,
	isLiteLLMFamily,
	type listModelFamilyProviders,
	MODEL_FAMILIES,
	MODEL_FAMILY_PROVIDERS,
	type ModelFamilyId,
	type ModelFamilyReview,
	modelSelector,
	ROUTING_MODE_LABELS,
} from "../../routing/model-families";
import type { AgentSession } from "../../session/agent-session";
import {
	matchesSelectorKey,
	SelectorDetailPager,
	selectorCancelHint,
	selectorFrame,
	selectorFrameContentWidth,
	selectorKeys,
	selectorProse,
	selectorRow,
} from "./selector-frame";

const APPLY = "Apply to this conversation and save as default";
const OPEN_LOGIN = "Open /login";
const LOGIN_HINT = `Ctrl+L: ${OPEN_LOGIN}`;
type Providers = ReturnType<typeof listModelFamilyProviders>;
type Provider = Providers[number];
type Review = { id: ModelFamilyId; pending: boolean; rendered?: boolean; result?: ModelFamilyReview; error?: string };

interface FamilySelectorOptions {
	providers: Providers;
	initialProvider?: string;
	scope: readonly string[];
	scopeUnavailable?: boolean;
	getStatus: AgentSession["getModelPickerStatus"];
	getMode: (id: ModelFamilyId) => keyof typeof ROUTING_MODE_LABELS;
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
			status.family && !status.manualPin && !status.familyProblem
				? formatModelFamily(status.family, status.mode)
				: status.model
					? modelSelector(status.model)
					: "No model selected";
		const saved =
			status.savedFamily !== "none" ? MODEL_FAMILIES[status.savedFamily].label : (status.savedModel ?? "Automatic");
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
				this.options.scopeUnavailable ? "Launch restriction · --models" : "Model providers",
				summary,
				[
					this.options.scopeUnavailable
						? "No qualified models match the launch scope"
						: "Launch restriction · --models",
					...scope,
				],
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
				OPEN_LOGIN,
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
		const providerList = selected >= 0 && !this.#provider;
		const back = selectorCancelHint(providerList || selected < 0 ? "close" : "back");
		const arrows = `${selectorKeys("up")}/${selectorKeys("down")}`;
		const move = `${arrows === "Up/Down" ? "↑↓" : arrows}: move`;
		const choose = `${selectorKeys("confirm")}: select`;
		const controls = [move, choose, back].join(" · ");
		const compact = providerList && height < 7 + summary.length + choices.length;
		const footer = selected < 0 ? [back] : compact ? [`${controls} · ${LOGIN_HINT}`] : [controls];
		if (compact && visibleWidth(footer[0]) > inner) {
			footer[0] = `${selectorKeys("up")}/${selectorKeys("down")} · ${selectorKeys("confirm")} · ${LOGIN_HINT} · ${selectorKeys("cancel")}`;
		}
		const navigation = height < 7 ? summary.slice(0, Math.max(0, height - 6)) : summary;
		return selectorFrame(
			width,
			height,
			title,
			"",
			navigation,
			choices.map((choice, index) => selectorRow([choice], [inner - 2], index === selected)),
			[],
			footer,
		);
	}

	#renderReview(width: number, height: number, review: Review): string[] {
		const { id, pending, result, error } = review;
		const policy = MODEL_FAMILIES[id];
		const issue = error ?? result?.error;
		const inner = selectorFrameContentWidth(width);
		const confirmKey = selectorKeys("confirm");
		const back = selectorCancelHint();
		const recovery = `${confirmKey}: Check routes again · ${LOGIN_HINT}`;
		const apply = `${confirmKey}: ${APPLY}`;
		const action = issue
			? visibleWidth(recovery) <= inner
				? recovery
				: `${confirmKey}: Recheck · ${LOGIN_HINT}`
			: visibleWidth(apply) <= inner
				? apply
				: `${confirmKey}: Apply and save`;
		const rows = pending
			? [result ? "Saving this family…" : "Checking approved routes…"]
			: issue
				? [issue]
				: this.#assignmentDetails(id, result);
		// Title, routing mode, divider and borders take five lines. The two
		// footer lines preserve both the action and the paging cue on a short pane.
		const purpose = height >= 8 ? `Routing mode · ${ROUTING_MODE_LABELS[this.options.getMode(id)]}` : "";
		const available = height - (purpose ? 5 : 4) - 2;
		const page = this.#details.render(rows, inner, available);
		const pageKeys = `${selectorKeys("pageUp")}/${selectorKeys("pageDown")}`;
		const paging = this.#details.pagingHint(pageKeys === "Pageup/Pagedown" ? "PgUp/PgDn" : pageKeys)[0];
		const more = `${confirmKey}: Review more${issue ? ` · ${LOGIN_HINT}` : ""}`;
		const nextAction = this.#details.hasNext ? more : action;
		const footer = pending ? [back] : [nextAction, paging ? `${paging.replace(": details ", " ")} · ${back}` : back];
		review.rendered = !pending;
		return selectorFrame(
			width,
			height,
			this.#provider ? `${policy.name} · ${this.#provider.label}` : policy.label,
			purpose,
			[],
			page.map(line => selectorProse(line)),
			[],
			footer,
		);
	}

	#assignmentDetails(id: ModelFamilyId, review: ModelFamilyReview | undefined): string[] {
		if (!review) return [];
		const anthropic = id === "litellm/anthropic";
		const abliteration = id === ABLITERATION_FAMILY_ID;
		const tasks = {
			balanced: anthropic
				? "Answer ordinary and quick requests"
				: abliteration
					? "Answer ordinary requests and turns with images"
					: "Answer ordinary requests",
			utility: anthropic ? "Classify intent when needed" : "Handle quick requests and classify intent",
			frontier: "Handle complex turns",
			plan: abliteration ? "Plan text-only work" : "Plan work",
		};
		const rows = (["balanced", "utility", "frontier", "plan"] as const).flatMap(tier => {
			const model =
				tier === "plan"
					? (review.plan ?? (isLiteLLMFamily(id) ? review.models.frontier : undefined))
					: review.models[tier];
			if (tier === "plan" && !model) return [];
			const tierName =
				tier === "plan"
					? ""
					: isLiteLLMFamily(id)
						? `${LITELLM_MODEL_FAMILIES[id].tiers[tier]} · `
						: abliteration
							? `${{ utility: "Utility", balanced: "Balanced", frontier: "Frontier" }[tier]} · `
							: "";
			const unqualified = tier !== "plan" && review.unavailable?.includes(tier);
			return [
				`${tierName}${tasks[tier]}${review.fallback?.includes(tier) ? " · Uses default" : ""}`,
				model
					? `${modelSelector(model)} · ${model.api}${unqualified ? " · Unqualified" : ""}`
					: "No qualified route",
			];
		});
		if (abliteration) rows.push("Plan with images uses the Balanced assignment.");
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
			} else if (review.rendered && !review.pending && matchesSelectorKey(data, "confirm")) {
				if (this.#details.hasNext) this.#details.page(1);
				else if (review.error || !review.result || !completeFamilyReview(review.result))
					void this.#prepare(review.id);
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
			if (!this.#provider && matchesKey(data, "ctrl+l")) {
				this.options.onLogin();
				return;
			}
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
