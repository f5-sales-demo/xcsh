import { afterEach, beforeAll, expect, test, vi } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandController } from "../../../src/modes/controllers/command-controller";
import { getThemeByName, setThemeInstance } from "../../../src/modes/theme/theme";
import type { InteractiveModeContext } from "../../../src/modes/types";
import { type NewSessionOptions, SessionManager, type SessionNewPreview } from "../../../src/session/session-manager";

beforeAll(async () => setThemeInstance((await getThemeByName("xcsh-dark"))!));
const directories: string[] = [];
afterEach(async () => {
	for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function harness(inMemory = false) {
	const dir = await mkdtemp(join(tmpdir(), "xcsh-new-session-uat-"));
	directories.push(dir);
	const manager = inMemory ? SessionManager.inMemory(dir) : SessionManager.create(dir, dir);
	manager.appendMessage({ role: "user", content: "Synthetic previous conversation", timestamp: 1 });
	await manager.ensureOnDisk();
	await manager.flush();
	const previousFile = manager.getSessionFile()!;
	const previousBytes = previousFile ? await readFile(previousFile, "utf8") : undefined;
	const cleared = vi.fn();
	const container = { clear: cleared, addChild() {} };
	const newSession = vi.fn(async (options?: NewSessionOptions, preview?: SessionNewPreview) => {
		await manager.newSession(options, preview);
		return true;
	});
	const ctx = {
		sessionManager: manager,
		session: { newSession, isStreaming: false, isCompacting: false },
		compactionQueuedMessages: [],
		pendingTools: new Map(),
		chatContainer: container,
		statusContainer: container,
		pendingMessagesContainer: container,
		statusLine: { invalidate() {}, setSessionStartTime() {} },
		ui: { requestRender() {} },
		resetObserverRegistry() {},
		updateEditorTopBorder() {},
		updateEditorBorderColor() {},
		rebuildChatFromMessages: vi.fn(),
		reloadTodos: async () => {},
		showStatus: vi.fn(),
		showError: vi.fn(),
		showHookConfirm: vi.fn(async () => false),
	} as unknown as InteractiveModeContext;
	return {
		ctx,
		manager,
		previousFile,
		previousBytes,
		cleared,
		newSession,
		controller: new CommandController(ctx),
	};
}
function failNewSessionSaveOnce(manager: SessionManager) {
	const oldId = manager.getSessionId();
	const ensure = manager.ensureOnDisk.bind(manager);
	let failed = false;
	vi.spyOn(manager, "ensureOnDisk").mockImplementation(async () => {
		if (!failed && manager.getSessionId() !== oldId) {
			failed = true;
			throw new Error("Fixture disk failure");
		}
		await ensure();
	});
}
test("warns before discarding an in-memory conversation", async () => {
	const h = await harness(true);
	const id = h.manager.getSessionId();
	await h.controller.handleClearCommand();
	expect(h.ctx.showHookConfirm).toHaveBeenCalledWith("Start a new session?", expect.stringContaining("discard"));
	expect(h.newSession).not.toHaveBeenCalled();
	expect(h.cleared).not.toHaveBeenCalled();
	expect(h.manager.getSessionId()).toBe(id);
});

test("submission creates a reopenable session and preserves the previous conversation file", async () => {
	const h = await harness();
	await h.controller.handleClearCommand();
	expect(h.ctx.showHookConfirm).not.toHaveBeenCalled();
	expect(h.newSession).toHaveBeenCalledTimes(1);
	expect(h.ctx.showError).not.toHaveBeenCalled();
	expect(h.cleared).toHaveBeenCalled();
	const reopened = await SessionManager.open(h.manager.getSessionFile()!);
	expect(reopened.getSessionId()).toBe(h.manager.getSessionId());
	expect(h.manager.getSessionFile()).not.toBe(h.previousFile);
	expect(await readFile(h.previousFile!, "utf8")).toBe(h.previousBytes!);
});

test("extension veto retains the existing UI instead of claiming a new session", async () => {
	const h = await harness();
	h.newSession.mockResolvedValueOnce(false);
	await h.controller.handleClearCommand();
	expect(h.cleared).not.toHaveBeenCalled();
	expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("declined by an extension"));
	expect(await readFile(h.previousFile!, "utf8")).toBe(h.previousBytes!);
});

test("retry after new-session persistence failure completes the same identity", async () => {
	const h = await harness();
	failNewSessionSaveOnce(h.manager);
	await h.controller.handleClearCommand();
	const createdId = h.manager.getSessionId();
	expect(h.cleared).not.toHaveBeenCalled();
	expect(h.ctx.rebuildChatFromMessages).toHaveBeenCalledTimes(1);
	expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining(createdId));

	await h.controller.handleClearCommand();
	expect(h.newSession).toHaveBeenCalledTimes(1);
	expect(h.manager.getSessionId()).toBe(createdId);
	expect((await SessionManager.open(h.manager.getSessionFile()!)).getSessionId()).toBe(createdId);
	expect(h.ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining(createdId));
	expect(h.cleared).not.toHaveBeenCalled();
});

test("reviewed new-session destinations are exact and never overwrite a colliding file", async () => {
	const h = await harness();
	const sourceId = h.manager.getSessionId();
	const preview = h.manager.previewNewSession();
	if (!preview.targetSessionFile) throw new Error("Expected persisted preview");
	await writeFile(preview.targetSessionFile, "occupied\n");
	await expect(h.manager.newSession(undefined, preview)).rejects.toThrow("no overwrite is allowed");
	expect(h.manager.getSessionId()).toBe(sourceId);
	expect(await readFile(preview.targetSessionFile, "utf8")).toBe("occupied\n");
});
