import { afterEach, beforeAll, expect, test, vi } from "bun:test";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SelectorController } from "../../../src/modes/controllers/selector-controller";
import { getThemeByName, setThemeInstance } from "../../../src/modes/theme/theme";
import type { InteractiveModeContext } from "../../../src/modes/types";
import { type SessionInfo, SessionManager } from "../../../src/session/session-manager";

beforeAll(async () => setThemeInstance((await getThemeByName("xcsh-dark"))!));
const directories: string[] = [];
afterEach(async () => {
	for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
	vi.restoreAllMocks();
});

async function harness(options: { failUiOnce?: boolean; inMemory?: boolean } = {}) {
	const dir = await mkdtemp(join(tmpdir(), "xcsh-resume-review-"));
	directories.push(dir);
	const source = options.inMemory ? SessionManager.inMemory(dir) : SessionManager.create(dir, dir);
	source.appendMessage({ role: "user", content: "Source conversation", timestamp: 1 });
	await source.ensureOnDisk();
	await source.flush();
	const sourceId = source.getSessionId();
	const sourceFile = source.getSessionFile()!;
	const sourceBytes = sourceFile ? await readFile(sourceFile, "utf8") : undefined;
	const targetCwd = join(dir, "recorded-target-project");
	const targetManager = SessionManager.create(targetCwd, dir);
	targetManager.appendMessage({ role: "user", content: "Target conversation", timestamp: 2 });
	await targetManager.ensureOnDisk();
	await targetManager.flush();
	const targetFile = targetManager.getSessionFile()!;
	const target = (await SessionManager.list(dir, dir)).find(item => item.path === targetFile)!;
	const switchSession = vi.fn(async (path: string, expected: SessionInfo) => {
		await source.setSessionFile(path, expected);
		return true;
	});
	let failed = false;
	const reloadTodos = vi.fn(async () => {
		if (options.failUiOnce && !failed) {
			failed = true;
			throw new Error("Fixture todo restoration failure");
		}
	});
	const container = { clear: vi.fn(), addChild: vi.fn() };
	const ctx = {
		sessionManager: source,
		session: { switchSession },
		loadingAnimation: undefined,
		statusContainer: container,
		pendingMessagesContainer: container,
		compactionQueuedMessages: [],
		streamingComponent: undefined,
		streamingMessage: undefined,
		pendingTools: new Map(),
		chatContainer: container,
		statusLine: { invalidate() {}, setSessionStartTime() {} },
		editor: {},
		ui: { terminal: { rows: 24 }, requestRender() {} },
		updateEditorTopBorder() {},
		updateEditorBorderColor() {},
		renderInitialMessages: vi.fn(),
		restoreStartupContext: vi.fn(async () => {}),
		reloadTodos,
		showStatus: vi.fn(),
		showError: vi.fn(),
		showHookConfirm: vi.fn(async () => false),
	} as unknown as InteractiveModeContext;
	return {
		controller: new SelectorController(ctx),
		ctx,
		source,
		sourceId,
		sourceFile,
		sourceBytes,
		target,
		switchSession,
		reloadTodos,
	};
}

test("warns before replacing an in-memory conversation", async () => {
	const h = await harness({ inMemory: true });
	await h.controller.handleResumeSession(h.target.path, h.target);
	expect(h.ctx.showHookConfirm).toHaveBeenCalledWith("Resume a saved session?", expect.stringContaining("discard"));
	expect(h.switchSession).not.toHaveBeenCalled();
	expect(h.source.getSessionId()).toBe(h.sourceId);
});

test("selection loads the exact saved target in the current working directory", async () => {
	const h = await harness();
	await h.controller.handleResumeSession(h.target.path, h.target);
	expect(h.ctx.showHookConfirm).not.toHaveBeenCalled();
	expect(h.switchSession).toHaveBeenCalledTimes(1);
	expect(h.switchSession).toHaveBeenCalledWith(h.target.path, h.target);
	expect(h.source.getSessionId()).toBe(h.target.id);
	expect(h.source.getSessionFile()).toBe(h.target.path);
	expect(h.source.getCwd()).not.toBe(h.target.cwd);
	expect(h.ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining(h.target.id));
});

test("refuses a replaced picker target even when the replacement has the same ID", async () => {
	const h = await harness();
	await Bun.write(`${h.target.path}.replacement`, await Bun.file(h.target.path).text());
	await rename(`${h.target.path}.replacement`, h.target.path);
	await h.controller.handleResumeSession(h.target.path, h.target);
	expect(h.switchSession).not.toHaveBeenCalled();
	expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("selected session changed"));
	expect(h.source.getSessionId()).toBe(h.sourceId);
});

test("an extension veto keeps the current session", async () => {
	const h = await harness();
	h.switchSession.mockResolvedValueOnce(false);
	await h.controller.handleResumeSession(h.target.path, h.target);
	expect(h.source.getSessionId()).toBe(h.sourceId);
	expect(h.ctx.renderInitialMessages).not.toHaveBeenCalled();
	expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("declined"));
	expect(await readFile(h.sourceFile!, "utf8")).toBe(h.sourceBytes!);
});

test("view restoration retries against the same session without switching again", async () => {
	const h = await harness({ failUiOnce: true });
	await h.controller.handleResumeSession(h.target.path, h.target);
	expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Fixture todo restoration failure"));
	await h.controller.handleResumeSession(h.sourceFile!);
	expect(h.switchSession).toHaveBeenCalledTimes(1);
	expect(h.reloadTodos).toHaveBeenCalledTimes(1);
	await h.controller.handleResumeSession(h.target.path, h.target);
	expect(h.switchSession).toHaveBeenCalledTimes(1);
	expect(h.reloadTodos).toHaveBeenCalledTimes(2);
	expect(h.source.getSessionId()).toBe(h.target.id);
});
