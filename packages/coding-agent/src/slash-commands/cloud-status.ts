import { Spacer, Text } from "@f5-sales-demo/pi-tui";
import { CloudstatusCardComponent } from "../modes/components/cloudstatus-card";
import { safeToolText } from "../modes/components/tool-evidence";
import { theme } from "../modes/theme/theme";
import type { InteractiveModeContext } from "../modes/types";
import { collectCloudstatus, type StatusOperation, statusOperations } from "../services/cloudstatus/briefing";
import { statuspageForRequest } from "../services/cloudstatus/statuspage";
import { CloudstatusWatcher } from "../services/cloudstatus/watcher";
import { captureNextContextExecution } from "../services/context-execution";

const watchers = new WeakMap<InteractiveModeContext, CloudstatusWatcher>();

export function startCloudstatusWatcher(ctx: InteractiveModeContext): () => void {
	const watcher = new CloudstatusWatcher(({ notices, gaps }) => {
		const lines = [
			...notices.map(notice =>
				safeToolText(
					`F5 Cloud Status · New ${notice.kind}: ${notice.name}${notice.link ? ` · ${notice.link}` : ""}`,
				),
			),
			...gaps.map(gap =>
				theme.fg("warning", `F5 Cloud Status · ${gap} history does not cover the full time since the last check.`),
			),
		];
		ctx.chatContainer.addChild(new Spacer(1));
		ctx.chatContainer.addChild(new Text(lines.join("\n"), 1, 0));
		if (!ctx.isBackgrounded) ctx.ui.requestRender();
	});
	watchers.set(ctx, watcher);
	watcher.start();
	return () => {
		watcher.stop();
		watchers.delete(ctx);
	};
}

export function handleCloudStatus(args: string, ctx: InteractiveModeContext): void {
	const [name = "briefing", ...terms] = args.trim().split(/\s+/).filter(Boolean);
	const query = terms.join(" ");
	if (name === "watch") {
		const action = query || "status";
		if (action !== "on" && action !== "off" && action !== "status") {
			ctx.showError("Use /cloud-status watch [on|off|status].");
			return;
		}
		const watcher = watchers.get(ctx);
		if (!watcher) {
			ctx.showError("Cloudstatus watch requires a persistent profile.");
			return;
		}
		try {
			const enabled = watcher.set(action);
			ctx.showStatus(`F5 Cloud Status watch is ${enabled ? "on" : "off"}.`);
		} catch {
			ctx.showError("Unable to read or save the Cloudstatus watch setting.");
		}
		return;
	}
	const operation = statusOperations.find(item => item === name);
	if (
		!operation ||
		(operation === "search" && !query) ||
		query.length > 240 ||
		(query && !["search", "history", "components", "uptime"].includes(operation))
	) {
		ctx.showError(
			"Use /cloud-status [status|briefing|components [query]|incidents|maintenance|search <query>|history [query]|uptime [query]|watch].",
		);
		return;
	}
	let client: ReturnType<typeof statuspageForRequest>;
	try {
		client = statuspageForRequest();
	} catch (error) {
		ctx.showError(safeToolText((error as Error).message));
		return;
	}
	const manager = ctx.sessionManager;
	const id = manager.getSessionId();
	const owner = ctx.session;
	const controller = new AbortController();
	const removeDisposeHook = owner.addBeforeDisposeHook(() => controller.abort());
	const current = () =>
		!controller.signal.aborted &&
		ctx.session === owner &&
		ctx.sessionManager === manager &&
		manager.getSessionId() === id &&
		!ctx.shutdownRequested;
	const snapshot = captureNextContextExecution(ctx.settings);
	let card: CloudstatusCardComponent | undefined;
	const show = (report: Awaited<ReturnType<typeof collectCloudstatus>>) => {
		if (!current()) return;
		if (card) card.report = report;
		else {
			card = new CloudstatusCardComponent(
				`cloudstatus:${crypto.randomUUID()}`,
				report,
				() => ctx.ui.requestRender(),
				undefined,
				() => ctx.settings.get("tui.regionalEdgeMapStyle"),
				() => ctx.settings.get("terminal.showImages"),
			);
			ctx.chatContainer.addChild(new Spacer(1));
			ctx.chatContainer.addChild(card);
		}
		ctx.ui.requestRender();
	};
	void collectCloudstatus(client, operation as StatusOperation, query, {
		snapshot,
		settings: ctx.settings,
		signal: controller.signal,
		onPublic: show,
	})
		.then(show, () => {
			if (current()) ctx.showError("Cloudstatus request failed.");
		})
		.finally(removeDisposeHook);
}
