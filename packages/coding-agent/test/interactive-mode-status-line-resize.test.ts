import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { join } from "node:path";
import { Agent } from "@f5-sales-demo/pi-agent-core";
import { visibleWidth } from "@f5-sales-demo/pi-tui";
import { TempDir } from "@f5-sales-demo/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { initTheme, setSymbolPreset, theme } from "../src/modes/theme/theme";
import { ContextService } from "../src/services/xcsh-context";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import * as git from "../src/utils/git";

describe("interactive input status line", () => {
	let authStorage: AuthStorage;
	let mode: InteractiveMode;
	let session: AgentSession;
	let tempDir: TempDir;
	let columns: number;
	let restoreSeparators: (() => void) | undefined;

	beforeAll(async () => {
		await initTheme();
	});

	beforeEach(async () => {
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		_resetSettingsForTest();
		ContextService._resetForTest();
		tempDir = TempDir.createSync("@xcsh-status-resize-");
		const cwd = tempDir.path();
		await Settings.init({ inMemory: true, cwd });
		ContextService.init(cwd);
		authStorage = await AuthStorage.create(join(cwd, "auth.db"));
		session = new AgentSession({
			agent: new Agent({ initialState: { messages: [] } }),
			sessionManager: SessionManager.create(cwd, cwd),
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
		});
		mode = new InteractiveMode(session, "test");
		columns = 120;
		Object.defineProperty(mode.ui.terminal, "columns", { get: () => columns });
		mode.editor.setPaddingX(2);
		mode.statusLine.updateSettings({ preset: "xcsh" });
	});

	afterEach(async () => {
		mode?.stop();
		await session?.dispose();
		authStorage?.close();
		vi.restoreAllMocks();
		restoreSeparators?.();
		restoreSeparators = undefined;
		ContextService._resetForTest();
		_resetSettingsForTest();
		tempDir?.removeSync();
	});

	function configureContext(): string {
		const context = ContextService.instance;
		vi.spyOn(context, "getStatus").mockReturnValue({
			...context.getStatus(),
			isConfigured: true,
			activeContextTenant: "東京",
			activeContextNamespace: "開発環境",
		});
		return "東京:開発環境";
	}

	function topBorder(width = columns): string {
		const border = mode.editor
			.render(width)
			.map(line => Bun.stripANSI(line))
			.find(line => line.startsWith(theme.boxRound.topLeft));
		if (!border) throw new Error("The editor did not render its top border");
		return border;
	}

	it("expands the configured Plan segment only when the review hint fits", async () => {
		await setSymbolPreset("ascii");
		try {
			mode.statusLine.updateSettings({ preset: "custom", leftSegments: ["plan_mode"], rightSegments: [] });
			mode.statusLine.setPlanModeStatus({ enabled: true, paused: false, reviewDeferred: true });
			expect(Bun.stripANSI(mode.statusLine.getTopBorder(80).content)).toContain("Plan - review with /plan");
			const narrow = Bun.stripANSI(mode.statusLine.getTopBorder(16).content);
			expect(narrow).toContain(" Plan ");
			expect(narrow).not.toContain("plan Plan");
			expect(narrow).not.toContain("/plan");
			mode.statusLine.updateSettings({ preset: "custom", leftSegments: [], rightSegments: [] });
			expect(Bun.stripANSI(mode.statusLine.getTopBorder(80).content)).not.toContain("Plan");
			mode.statusLine.updateSettings({ preset: "custom", leftSegments: ["plan_mode"], rightSegments: [] });
			mode.statusLine.setPlanModeStatus({ enabled: false, paused: true, reviewDeferred: false });
			expect(Bun.stripANSI(mode.statusLine.getTopBorder(80).content)).toContain("Plan paused");
		} finally {
			await setSymbolPreset("unicode");
		}
	});

	for (const phase of ["idle", "tool_call"] as const) {
		it(`keeps ${phase} aligned on a 120 → 119 → 120 resize without input`, () => {
			const contextLabel = phase === "tool_call" ? configureContext() : undefined;
			mode.statusLine.setTurnPhase(phase);
			mode.updateEditorTopBorder();

			const wide = topBorder();
			const { horizontal, topRight } = theme.boxRound;
			const rightEdge = ` ${phase} ${horizontal.repeat(2)}${topRight}`;
			expect(wide).toEndWith(rightEdge);
			expect(wide).toContain("0%");
			if (contextLabel) expect(wide).toContain(contextLabel);

			columns = 119;
			process.stdout.emit("resize");
			const narrow = topBorder();
			expect(narrow).toEndWith(rightEdge);
			expect(visibleWidth(narrow)).toBe(118);
			expect(narrow.replaceAll(horizontal, "")).toBe(wide.replaceAll(horizontal, ""));

			columns = 120;
			process.stdout.emit("resize");
			expect(topBorder()).toBe(wide);
		});
	}

	it("keeps the active XC login profile in the composer border when the sidebar reduces its width", () => {
		const label = configureContext();
		mode.updateEditorTopBorder();

		const splitWidth = 48;
		const border = topBorder(splitWidth);
		expect(visibleWidth(border)).toBe(splitWidth - 1);
		expect(border).toContain(label);
		expect(border).not.toContain("…");
		expect(topBorder()).toContain(label);
	});

	it("keeps an abbreviated XC login profile when a narrow border also has an active turn", () => {
		configureContext();
		mode.statusLine.setTurnPhase("tool_call");
		const border = mode.statusLine.getTopBorder(10);
		expect(border.width).toBe(10);
		expect(Bun.stripANSI(border.content)).toContain("東京:…");
		expect(Bun.stripANSI(border.content)).not.toContain("tool_call");
	});

	it("keeps rendering after the optional Git default-branch lookup fails", async () => {
		const cwd = tempDir.path();
		const gitDir = join(cwd, ".git");
		vi.spyOn(git.head, "resolveSync").mockReturnValue({
			kind: "ref",
			ref: "refs/heads/main",
			branchName: "main",
			commit: null,
			headContent: "ref: refs/heads/main",
			commonDir: gitDir,
			gitDir,
			gitEntryPath: gitDir,
			headPath: join(gitDir, "HEAD"),
			repoRoot: cwd,
		});
		const lookup = vi.spyOn(git.branch, "default").mockRejectedValue(new Error("Git could not start"));

		mode.updateEditorTopBorder();
		expect(lookup).toHaveBeenCalledTimes(1);
		await Bun.sleep(0);

		columns = 119;
		process.stdout.emit("resize");
		expect(topBorder()).toEndWith(` idle ${theme.boxRound.horizontal.repeat(2)}${theme.boxRound.topRight}`);
		expect(visibleWidth(topBorder())).toBe(118);
	});

	it("reserves the trailing gutter on the first render with zero padding", () => {
		mode.editor.setPaddingX(0);
		mode.editor.setTopBorder(undefined);
		mode.updateEditorTopBorder();

		const border = topBorder();
		expect(visibleWidth(border)).toBe(columns - 1);
		expect(border).toEndWith(` idle ${theme.boxRound.topRight}`);
	});

	for (const separator of ["powerline", "ascii"] as const) {
		it(`fits styled wide labels and follows preset drop order with ${separator}`, () => {
			const contextLabel = configureContext();
			const symbols = theme.sep;
			Object.defineProperty(theme, "sep", {
				configurable: true,
				value: { ...symbols, asciiRight: "<<", powerlineRight: symbols.powerlineRight.repeat(2) },
			});
			const styledTheme = theme;
			restoreSeparators = () => {
				Reflect.deleteProperty(styledTheme, "sep");
			};
			mode.statusLine.updateSettings({ preset: "xcsh", separator });
			mode.statusLine.setPlanModeStatus({ enabled: true, paused: false, reviewDeferred: false });

			const { horizontal } = theme.boxRound;
			const wide = mode.statusLine.getTopBorder(120);
			const full = Bun.stripANSI(wide.content).replaceAll(horizontal, "");
			const exactWidth = visibleWidth(full);
			expect(wide.content).toContain("\x1b[");
			expect(full).toMatch(/0%.*Plan.*東京:開発環境.*idle/);
			expect(Bun.stripANSI(mode.statusLine.getTopBorder(exactWidth).content)).toBe(full);

			const withoutPhase = Bun.stripANSI(mode.statusLine.getTopBorder(exactWidth - 1).content);
			expect(withoutPhase).not.toContain("idle");
			expect(withoutPhase).toContain("Plan");
			expect(withoutPhase).toContain(contextLabel);

			const withoutPlanWidth = visibleWidth(withoutPhase.replaceAll(horizontal, "")) - 1;
			const withoutPlan = Bun.stripANSI(mode.statusLine.getTopBorder(withoutPlanWidth).content);
			expect(withoutPlan).not.toContain("Plan");
			expect(withoutPlan).toContain("0%");
			expect(withoutPlan).toContain(contextLabel);

			const capWidth = separator === "powerline" ? visibleWidth(theme.sep.powerlineRight) : 0;
			const narrowWidth = 8 + capWidth;
			const narrow = mode.statusLine.getTopBorder(narrowWidth);
			expect(narrow.width).toBe(narrowWidth);
			expect(Bun.stripANSI(narrow.content)).toContain("東:開…");
			expect(Bun.stripANSI(narrow.content)).not.toContain("0%");
			expect(mode.statusLine.getTopBorder(0)).toEqual({ content: "", width: 0 });
			mode.updateEditorTopBorder();
			const wideBorder = topBorder();
			const chromeWidth = columns - mode.editor.getTopBorderAvailableWidth(columns);
			columns = narrowWidth + chromeWidth;
			process.stdout.emit("resize");
			expect(topBorder()).toContain("東:開…");
			expect(topBorder()).not.toContain("0%");

			columns = 120;
			process.stdout.emit("resize");
			expect(topBorder()).toBe(wideBorder);
		});
	}
});
