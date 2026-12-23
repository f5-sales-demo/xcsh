import { performance } from "node:perf_hooks";
import type { TUI } from "@f5-sales-demo/pi-tui";
import type { ConsoleContext } from "../src/internal-urls/console-links";

const context: ConsoleContext = {
	base: "https://synthetic.console.ves.volterra.io",
	mode: "direct",
	namespace: "apps",
};
const query = { action: "link", query: "route-3b23ae11599a32886224", name: "fixture" } as const;
const search = { action: "search", query: "origin pools" } as const;

if (Bun.argv.includes("--cold")) {
	const start = performance.now();
	const { lookupConsole } = await import("../src/internal-urls/console-links");
	if (!lookupConsole(context, query).links.length) throw new Error("Cold link unavailable");
	console.log(performance.now() - start);
} else {
	const cold = Array.from({ length: 30 }, () => {
		const child = Bun.spawnSync([process.execPath, import.meta.path, "--cold"]);
		if (!child.success) throw new Error(child.stderr.toString());
		return Number(child.stdout.toString());
	});
	const { lookupConsole, consoleApiIdentity } = await import("../src/internal-urls/console-links");
	const { publishConsoleCard, consoleCardLinks, consoleRowLimit } = await import("../src/tools/xcsh-api-console");
	const { ToolExecutionComponent } = await import("../src/modes/components/tool-execution");
	const { initTheme } = await import("../src/modes/theme/theme");
	const { applyHyperlinkSetting } = await import("../src/tui/hyperlink");
	await initTheme();
	applyHyperlinkSetting("always");
	const timing = (n: number, run: () => void) => Array.from({ length: n }, () => {
		const start = performance.now();
		run();
		return performance.now() - start;
	});
	const p95 = (sample: number[]) => sample.sort((a, b) => a - b)[Math.ceil(sample.length * 0.95) - 1]!;
	lookupConsole(context, query);
	lookupConsole(context, search);
	const exact = timing(1000, () => { lookupConsole(context, query); });
	const findings = timing(1000, () => { lookupConsole(context, search); });

	const path = "/api/config/namespaces/apps/origin_pools";
	const items = Array.from({ length: 100 }, (_, i) => ({ name: `pool-${i}`, namespace: "apps" }));
	const body = JSON.stringify({ items });
	const owner = {};
	const args = { method: "GET", path };
	const result = {
		content: [{ type: "text", text: `200 OK\n\n${body}` }],
		details: { method: "GET", status: 200, requestId: "bench", url: context.base + path, resolvedPath: path },
	};
	const ui = { requestRender() {} } as TUI;
	function render(linked: boolean) {
		const card = new ToolExecutionComponent("xcsh_api", args, {}, undefined, ui, "/tmp", "bench");
		const decoded = JSON.parse(body) as { items: typeof items };
		if (linked) {
			const rows = decoded.items.slice(0, consoleRowLimit).flatMap(item => {
				const identity = consoleApiIdentity(path, item, true);
				return identity ? [identity] : [];
			});
			publishConsoleCard(owner, "bench", "bench", "bench", context, { rows }, () => true);
		}
		card.updateResult(result, false, "bench", linked ? consoleCardLinks(owner, "bench", "bench", "bench") : undefined);
		card.setDisclosure(true, false, "alt+o");
		card.render(100);
	}
	render(false);
	render(true);
	const paired = Array.from({ length: 100 }, (_, index) => {
		const baseline = () => timing(1, () => render(false))[0]!;
		const linked = () => timing(1, () => render(true))[0]!;
		if (index % 2 === 0) {
			const before = baseline();
			return linked() - before;
		}
		const after = linked();
		return after - baseline();
	});
	const measurements = { cold: p95(cold), exact: p95(exact), search: p95(findings), addedCard: p95(paired) };
	console.log(JSON.stringify({ unit: "ms", percentile: 95, samples: [30, 1000, 1000, 100], measurements }));
	if (measurements.cold > 25 || measurements.exact > 1 || measurements.search > 5 || measurements.addedCard > 25)
		process.exitCode = 1;
}
