import { BorderedLoader } from "../modes/components/bordered-loader";
import { ReportDetailsComponent } from "../modes/components/selector-frame";
import type { InteractiveModeContext } from "../modes/types";
import { captureContextExecution } from "../services/context-execution";
import {
	type SupportDraft,
	type SupportQuery,
	type SupportResult,
	type SupportScope,
	SupportService,
	supportPriorities,
	supportTimezones,
	supportTypes,
	supportWorkspaces,
} from "../services/xcsh-support";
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

	constructor(
		private readonly ctx: InteractiveModeContext,
		fetch?: ConstructorParameters<typeof SupportService>[2],
	) {
		this.#service = new SupportService(ctx.settings, captureContextExecution(ctx.settings), fetch);
		this.#owner = ctx.sessionManager;
		this.#sessionId = this.#owner.getSessionId();
	}

	#assertCurrent() {
		if (this.ctx.sessionManager !== this.#owner || this.#owner.getSessionId() !== this.#sessionId)
			this.#cancelled.abort();
		this.#service.assertCurrent(this.#cancelled.signal);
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

	async #read(query: Extract<SupportQuery, { action: "get" | "comments" }>) {
		const result = await this.#collect("Reading support request", signal => this.#service.execute(query, signal));
		if (result) await this.#report(result);
	}

	async #list(scope: SupportScope) {
		for (;;) {
			let list: Extract<SupportResult, { action: "list" }> | undefined;
			let title: string;
			try {
				const result = await this.#collect("Listing support requests", signal =>
					this.#service.execute({ action: "list", scope }, signal),
				);
				if (result?.action !== "list") return;
				list = result;
				title = `Support requests · ${list.tenant} · ${scope} · ${list.cases.length} returned${list.partial ? " · partial" : ""}`;
			} catch (error) {
				this.#assertCurrent();
				title = (error as Error).message;
			}
			const changeScope = scope === "standard" ? "List as admin" : "List standard requests";
			const rows =
				list?.cases.map((item, i) =>
					[
						`${i + 1}. Case ${item.caseId ?? "ID unavailable"}`,
						item.subject?.replaceAll("\n", " "),
						item.status,
						item.objectName ? `XC object ${item.objectName}` : undefined,
					]
						.filter(Boolean)
						.join(" · "),
				) ?? [];
			const action = await this.#pick(title, [
				...rows,
				"Preview a draft",
				"Read case by provider ID",
				"Read comments by XC object name",
				changeScope,
			]);
			if (!action) return;
			try {
				if (action === changeScope) scope = scope === "standard" ? "admin" : "standard";
				else if (action === "Preview a draft") await this.#draft();
				else if (action === "Read case by provider ID") {
					const caseId = (await this.#input("Provider case ID"))?.trim();
					if (caseId) await this.#read({ action: "get", caseId });
				} else if (action === "Read comments by XC object name") {
					const objectName = (await this.#input("XC object name"))?.trim();
					if (objectName) await this.#read({ action: "comments", objectName });
				} else {
					const item = list?.cases[rows.indexOf(action)];
					if (!item) continue;
					const options = [
						...(item.caseId ? ["Read case details"] : []),
						...(item.objectName ? ["Read comments"] : []),
					];
					const selection = await this.#pick(action, options);
					if (selection === "Read case details" && item.caseId)
						await this.#read({ action: "get", caseId: item.caseId });
					if (selection === "Read comments" && item.objectName)
						await this.#read({ action: "comments", objectName: item.objectName });
				}
			} catch (error) {
				this.#assertCurrent();
				this.ctx.showError((error as Error).message);
			}
		}
	}

	handle(command: Command) {
		switch (command.action) {
			case "list":
				return this.#list(command.scope ?? "standard");
			case "get":
			case "comments":
				return this.#read(command);
			case "draft":
				return this.#draft();
		}
	}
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
