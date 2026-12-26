import { afterEach, beforeAll, expect, test, vi } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandController } from "../../../src/modes/controllers/command-controller";
import { getThemeByName, setThemeInstance } from "../../../src/modes/theme/theme";
import type { InteractiveModeContext } from "../../../src/modes/types";
import type { SessionForkPreview } from "../../../src/session/session-manager";
import { SessionManager } from "../../../src/session/session-manager";

beforeAll(async () => setThemeInstance((await getThemeByName("xcsh-dark"))!));
const directories: string[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function harness(options: { failTailOnce?: boolean; veto?: boolean } = {}) {
	const dir = await mkdtemp(join(tmpdir(), "xcsh-fork-uat-"));
	directories.push(dir);
	const manager = SessionManager.create(dir, dir);
	manager.appendMessage({ role: "user", content: "Synthetic source conversation", timestamp: 1 });
	manager.appendMessage({ role: "user", content: "Synthetic follow-up", timestamp: 2 });
	await manager.ensureOnDisk();
	await manager.flush();
	const sourceId = manager.getSessionId();
	const sourceFile = manager.getSessionFile()!;
	const sourceBytes = await readFile(sourceFile, "utf8");
	const sourceArtifacts = sourceFile.slice(0, -6);
	await mkdir(sourceArtifacts);
	await writeFile(join(sourceArtifacts, "proof.txt"), "artifact proof");

	let failed = false;
	let forkCalls = 0;
	let completionCalls = 0;
	const complete = async (preview: SessionForkPreview) => {
		completionCalls++;
		await manager.retryPersistence();
		await cp(preview.sourceArtifactDir, preview.targetArtifactDir, { recursive: true });
	};
	const session = {
		isStreaming: false,
		async fork(preview: SessionForkPreview) {
			forkCalls++;
			if (options.veto) return false;
			await manager.flush();
			await manager.fork(preview);
			if (options.failTailOnce && !failed) {
				failed = true;
				throw new Error("Fixture artifact failure");
			}
			await complete(preview);
			return true;
		},
		completeReviewedFork: complete,
	};
	const container = { clear() {}, addChild() {} };
	const ctx = {
		sessionManager: manager,
		session,
		chatContainer: container,
		statusContainer: container,
		statusLine: { invalidate() {} },
		ui: { terminal: { rows: 24 }, requestRender() {} },
		updateEditorTopBorder() {},
		showStatus: vi.fn(),
		showError: vi.fn(),
		showWarning: vi.fn(),
		showHookCustom: vi.fn(),
	} as unknown as InteractiveModeContext;
	return {
		controller: new CommandController(ctx),
		ctx,
		manager,
		sourceId,
		sourceFile,
		sourceBytes,
		forkCalls: () => forkCalls,
		completionCalls: () => completionCalls,
	};
}

test("an extension veto preserves source identity, file, and artifacts", async () => {
	const h = await harness({ veto: true });
	await h.controller.handleForkCommand();
	expect(h.forkCalls()).toBe(1);
	expect(h.manager.getSessionId()).toBe(h.sourceId);
	expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("declined by an extension"));
	expect(await readFile(h.sourceFile, "utf8")).toBe(h.sourceBytes);
	expect(await readFile(join(h.sourceFile.slice(0, -6), "proof.txt"), "utf8")).toBe("artifact proof");
});

test("submitting /fork creates a fork that is reopenable, parent-linked, and copies artifacts without changing the source", async () => {
	const h = await harness();
	await h.controller.handleForkCommand();
	expect(h.ctx.showHookCustom).not.toHaveBeenCalled();
	expect(h.forkCalls()).toBe(1);
	expect(h.manager.getSessionId()).not.toBe(h.sourceId);
	expect(h.manager.getSessionFile()).not.toBe(h.sourceFile);
	expect(await readFile(h.sourceFile, "utf8")).toBe(h.sourceBytes);
	expect(await readFile(join(h.manager.getSessionFile()!.slice(0, -6), "proof.txt"), "utf8")).toBe("artifact proof");
	const reopened = await SessionManager.open(h.manager.getSessionFile()!);
	expect(reopened.getSessionId()).toBe(h.manager.getSessionId());
	expect(reopened.getHeader()?.parentSession).toBe(h.sourceId);
	expect(h.ctx.showError).not.toHaveBeenCalled();
});

test("fork rejects a preview from a different source session", async () => {
	const h = await harness();
	const stale = h.manager.previewFork()!;
	await h.manager.newSession();
	await expect(h.manager.fork(stale)).rejects.toThrow("Fork target changed");
	expect(h.manager.getSessionId()).not.toBe(stale.targetSessionId);
});

test("fork refuses a reviewed destination that appears before execution", async () => {
	const h = await harness();
	const preview = h.manager.previewFork()!;
	await writeFile(preview.targetSessionFile, "collision");
	await expect(h.manager.fork(preview)).rejects.toThrow("no overwrite");
	expect(h.manager.getSessionId()).toBe(h.sourceId);
	expect(await readFile(preview.targetSessionFile, "utf8")).toBe("collision");
});

test("partial fork failure retries only the already-created identity", async () => {
	const h = await harness({ failTailOnce: true });
	await h.controller.handleForkCommand();
	const createdId = h.manager.getSessionId();
	expect(createdId).not.toBe(h.sourceId);
	expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Fixture artifact failure"));

	await h.controller.handleForkCommand();

	expect(h.forkCalls()).toBe(1);
	expect(h.completionCalls()).toBe(1);
	expect(h.manager.getSessionId()).toBe(createdId);
	expect(await readFile(join(h.manager.getSessionFile()!.slice(0, -6), "proof.txt"), "utf8")).toBe("artifact proof");
});
