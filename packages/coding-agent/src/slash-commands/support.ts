import { BorderedLoader } from "../modes/components/bordered-loader";
import { ReportDetailsComponent } from "../modes/components/selector-frame";
import {
	SupportDetailComponent,
	type SupportListAction,
	SupportListComponent,
	SupportListState,
} from "../modes/components/support-panel";
import type { InteractiveModeContext } from "../modes/types";
import { recordRoutingBenchmark } from "../routing/benchmark-trace";
import type { SupportListIntent } from "../routing/support-list-intent";
import { type ContextExecutionSnapshot, captureContextExecution } from "../services/context-execution";
import {
	SupportAccessDeniedError,
	type SupportDraft,
	type SupportFilter,
	type SupportListOutcome,
	type SupportQuery,
	type SupportResult,
	type SupportScope,
	SupportService,
	supportPriorities,
	supportTimezones,
	supportTypes,
	supportWorkspaces,
	watchSupportScope,
} from "../services/xcsh-support";
import { supportModel } from "../services/xcsh-support-analysis";
import { formatSupportResult } from "../services/xcsh-support-presentation";

const usage = "/support [list [standard|admin] | get CASE-ID | comments OBJECT-NAME [UTC] | draft]";
type Command = Exclude<SupportQuery, { action: "draft" }> | { action: "draft" };

export function parseSupportArgs(args: string): Command {
	const [action = "list", qualifier, until, ...extra] = args.trim().split(/\s+/).filter(Boolean);
	if (action === "draft" && !qualifier) return { action };
	if (action === "list" && (qualifier === undefined || qualifier === "standard" || qualifier === "admin") && !until)
		return { action, scope: qualifier };
	if (action === "get" && qualifier && !until) return { action, caseId: qualifier };
	if (action === "comments" && qualifier && extra.length === 0)
		return { action, objectName: qualifier, createdUntilTimestamp: until };
	throw new Error(usage);
}

class SupportPanel {
	readonly #service: SupportService;
	readonly #cancelled = new AbortController();
	readonly #owner: InteractiveModeContext["sessionManager"];
	readonly #sessionId: string;
	readonly #session: InteractiveModeContext["session"];

	constructor(
		private readonly ctx: InteractiveModeContext,
		fetch?: ConstructorParameters<typeof SupportService>[2],
		execution = captureContextExecution(ctx.settings),
	) {
		this.#service = new SupportService(ctx.settings, execution, fetch);
		this.#owner = ctx.sessionManager;
		this.#session = ctx.session;
		this.#sessionId = this.#owner.getSessionId();
	}

	#assertCurrent() {
		if (!this.#isCurrent()) this.#cancelled.abort();
		this.#service.assertCurrent(this.#cancelled.signal);
	}

	#isCurrent() {
		return (
			!this.#session?.isDisposing &&
			!this.#session?.isSessionChanging &&
			this.ctx.session === this.#session &&
			this.ctx.sessionManager === this.#owner &&
			this.#owner.getSessionId() === this.#sessionId
		);
	}

	async #pick(title: string, options: readonly string[]) {
		this.#assertCurrent();
		const value = await this.ctx.showHookSelector(title, [...options]);
		this.#assertCurrent();
		return value;
	}

	async #input(title: string, multiline = false, initial?: string) {
		this.#assertCurrent();
		const value = await (multiline
			? this.ctx.showHookEditor(title, initial)
			: this.ctx.showHookInput(title, initial));
		this.#assertCurrent();
		return value;
	}

	async #collect<T>(title: string, read: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
		this.#assertCurrent();
		const result = await this.ctx.showHookCustom<{ value: T } | { error: unknown } | undefined>(
			(ui, theme, _keys, done) => {
				const loader = new BorderedLoader(ui, theme, title);
				loader.onAbort = () => done(undefined);
				void read(loader.signal).then(
					value => done({ value }),
					error => done({ error }),
				);
				return loader;
			},
		);
		this.#assertCurrent();
		if (result && "error" in result) throw result.error;
		return result?.value;
	}

	async #report(result: SupportResult) {
		this.#assertCurrent();
		await this.ctx.showHookCustom<void>(
			(ui, _theme, _keys, done) =>
				new ReportDetailsComponent(
					"F5 Distributed Cloud Support",
					"",
					formatSupportResult(result),
					() => done(),
					() => ui.terminal.rows,
				),
			{ overlay: true, fullscreen: true },
		);
		this.#assertCurrent();
	}

	async #draft() {
		const label = await this.#pick(
			"Workspace",
			supportWorkspaces.map(workspace => workspace.label),
		);
		const workspace = supportWorkspaces.find(entry => entry.label === label);
		if (!workspace) return;
		let namespace: string | undefined;
		if (workspace.namespace.rule !== "omitted") {
			const choices = await this.#collect("Checking support namespaces", signal =>
				this.#service.namespaceChoices(workspace, signal),
			);
			if (!choices) return;
			const manual = "Enter namespace (eligibility unverified)";
			const options =
				choices.eligibility === "unverified" && workspace.namespace.rule === "tenant"
					? [...choices.names, manual]
					: choices.names;
			if (!options.length) throw new Error("No eligible Namespace was returned for this Workspace.");
			namespace = await this.#pick("Namespace", options);
			if (namespace === manual) namespace = await this.#input("Namespace · eligibility unverified");
			if (namespace === undefined) return;
		}
		const type = await this.#pick("Type", Object.keys(supportTypes));
		if (!type) return;
		const topic = await this.#pick("Topic", supportTypes[type] ?? []);
		if (!topic) return;
		const priority = await this.#pick(
			"Priority",
			supportPriorities.map(entry => entry.label),
		);
		if (!priority) return;
		const subject = await this.#input("Subject");
		if (subject === undefined) return;
		const productData = await this.#input("Product Data", true);
		if (productData === undefined) return;
		const draft: SupportDraft = {
			workspace: workspace.label,
			namespace,
			type,
			topic,
			priority,
			subject,
			productData,
		};
		const preview = "Preview draft";
		for (;;) {
			const selection = await this.#pick("Support draft", [
				preview,
				"Timeline of Issue",
				"Issue is currently happening",
				"Timezone",
				"Additional Details",
			]);
			if (!selection) return;
			if (selection === preview) break;
			if (selection === "Timeline of Issue") {
				const value = await this.#input(selection, true, draft.timeline);
				if (value !== undefined) draft.timeline = value.trim() || undefined;
			} else if (selection === "Additional Details") {
				const value = await this.#input(selection, true, draft.additionalDetails);
				if (value !== undefined) draft.additionalDetails = value.trim() || undefined;
			} else if (selection === "Timezone") {
				const clear = "Leave Timezone empty";
				const value = await this.#pick(selection, [clear, ...supportTimezones]);
				if (value !== undefined) draft.timezone = value === clear ? undefined : value;
			} else {
				const value = await this.#pick(selection, ["No", "Yes"]);
				if (value !== undefined) draft.ongoing = value === "Yes";
			}
		}
		const result = await this.#collect("Preparing the draft preview", signal =>
			this.#service.execute({ action: "draft", ...draft }, signal),
		);
		if (result) await this.#report(result);
	}

	async #case(caseId: string) {
		const detail = await this.#collect("Reading support case", signal =>
			this.#service.execute({ action: "get", caseId }, signal),
		);
		if (!detail) return;
		await this.ctx.showHookCustom<void>(
			(ui, _theme, _keys, done) =>
				new SupportDetailComponent(
					detail,
					this.#service,
					supportModel(async () => {
						const model = this.#session?.model;
						return model ? this.#session.authorizeFamilyRequest(model) : undefined;
					}),
					() => this.#isCurrent(),
					() => ui.terminal.rows,
					() => ui.requestRender(),
					() => done(),
				),
			{ overlay: true, fullscreen: true },
		);
		this.#assertCurrent();
	}

	async #comments(query: Extract<SupportQuery, { action: "comments" }>) {
		const result = await this.#collect("Reading support comments", signal => this.#service.execute(query, signal));
		if (result) await this.#report(result);
	}

	async #showList(
		state: SupportListState,
		scope: SupportScope,
		cached?: SupportListOutcome,
		onOutcome?: (outcome: SupportListOutcome) => void,
		isCurrent = () => true,
	) {
		let outcome = cached;
		let responseAt: number | undefined;
		const watch = watchSupportScope(this.#service, () => this.#isCurrent() && isCurrent());
		try {
			const action = await this.ctx.showHookCustom<SupportListAction>(
				(ui, _theme, _keys, done) => {
					const close = () => done(undefined);
					if (watch.signal.aborted) queueMicrotask(close);
					else watch.signal.addEventListener("abort", close, { once: true });
					if (!outcome && !watch.signal.aborted) {
						const publish = (result: SupportListOutcome) => {
							try {
								watch.check();
							} catch {
								return;
							}
							outcome = result;
							onOutcome?.(result);
							ui.requestRender();
						};
						const dispatchedAt = performance.now();
						recordRoutingBenchmark({ type: "support_list_dispatch", scope });
						void this.#service.execute({ action: "list", scope }, watch.signal).then(
							list => {
								responseAt = performance.now();
								recordRoutingBenchmark({ type: "support_list_response", elapsedMs: responseAt - dispatchedAt });
								publish({ status: "loaded", list });
							},
							error =>
								publish({
									status: error instanceof SupportAccessDeniedError ? "denied" : "failed",
									message: error instanceof Error ? error.message : "Could not read support requests.",
								}),
						);
					}
					return new SupportListComponent(
						state,
						scope,
						() => outcome,
						() => ui.terminal.rows,
						action => {
							watch.signal.removeEventListener("abort", close);
							if (!action) watch.dispose();
							done(action);
						},
						() => {
							if (responseAt === undefined) return;
							recordRoutingBenchmark({
								type: "support_list_first_render",
								elapsedMs: performance.now() - responseAt,
							});
							responseAt = undefined;
						},
					);
				},
				{ overlay: true, fullscreen: true },
			);
			watch.check();
			return { action, outcome };
		} catch (error) {
			if (!watch.signal.aborted) throw error;
			return {};
		} finally {
			watch.dispose();
			if (!outcome) onOutcome?.({ status: "cancelled" });
		}
	}

	async showList(
		scope: SupportScope,
		filter: SupportFilter = "all",
		onOutcome?: (outcome: SupportListOutcome) => void,
		isCurrent?: () => boolean,
	) {
		const states = { standard: new SupportListState(), admin: new SupportListState() };
		states[scope].filter = filter;
		const cache = new Map<SupportScope, SupportListOutcome>();
		for (;;) {
			const { action, outcome } = await this.#showList(states[scope], scope, cache.get(scope), onOutcome, isCurrent);
			onOutcome = undefined;
			if (!action) return;
			if (outcome?.status === "loaded") cache.set(scope, outcome);
			try {
				if (action === "scope") scope = scope === "standard" ? "admin" : "standard";
				else if (action === "draft") await this.#draft();
				else await this.#case(action.caseId);
			} catch (failure) {
				this.#assertCurrent();
				this.ctx.showError((failure as Error).message);
			}
		}
	}

	handle(command: Command) {
		switch (command.action) {
			case "list":
				return this.showList(command.scope ?? "standard", command.filter);
			case "get":
				return this.#case(command.caseId);
			case "comments":
				return this.#comments(command);
			case "draft":
				return this.#draft();
		}
	}
}

export function openSupportList(
	ctx: InteractiveModeContext,
	intent: SupportListIntent,
	execution: ContextExecutionSnapshot,
	onOutcome: (outcome: SupportListOutcome) => void,
	isCurrent: () => boolean,
	fetch?: ConstructorParameters<typeof SupportService>[2],
): Promise<void> {
	return new SupportPanel(ctx, fetch, execution).showList(intent.scope, intent.filter, onOutcome, isCurrent);
}

export async function handleSupport(
	args: string,
	ctx: InteractiveModeContext,
	fetch?: ConstructorParameters<typeof SupportService>[2],
) {
	try {
		const command = parseSupportArgs(args);
		await new SupportPanel(ctx, fetch).handle(command);
	} catch (error) {
		if (error instanceof Error && error.name !== "AbortError") ctx.showError(error.message);
	}
}
