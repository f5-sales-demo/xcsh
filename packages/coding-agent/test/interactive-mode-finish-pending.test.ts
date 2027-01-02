import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@f5-sales-demo/pi-agent-core";
import { postmortem, TempDir } from "@f5-sales-demo/pi-utils";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { ModelRegistry } from "../src/config/model-registry";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { initTheme } from "../src/modes/theme/theme";
import type { SubmittedUserInput } from "../src/modes/types";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { EventBus } from "../src/utils/event-bus";

describe("InteractiveMode composer submission", () => {
	let authStorage: AuthStorage;
	let eventBus: EventBus;
	let mode: InteractiveMode;
	let session: AgentSession;
	let tempDir: TempDir;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		vi.spyOn(process.stdin, "resume").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "pause").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "setEncoding").mockReturnValue(process.stdin);
		if (typeof process.stdin.setRawMode === "function") {
			vi.spyOn(process.stdin, "setRawMode").mockReturnValue(process.stdin);
		}

		_resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-finish-pending-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-5-5");
		if (!model) throw new Error("Expected claude-sonnet-5-5 to exist in registry");

		session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: "Test", tools: [], messages: [] },
			}),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		eventBus = new EventBus();
		mode = new InteractiveMode(session, "test", () => {}, undefined, eventBus);
	});

	afterEach(async () => {
		mode?.stop();
		vi.restoreAllMocks();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		_resetSettingsForTest();
	});

	it("stops the loading animation when finishing a matching submission", () => {
		const input = mode.startPendingSubmission({ text: "test command" });

		expect(mode.loadingAnimation).toBeDefined();
		const loaderStopSpy = vi.spyOn(mode.loadingAnimation!, "stop");

		mode.finishPendingSubmission(input);

		expect(loaderStopSpy).toHaveBeenCalled();
		expect(mode.loadingAnimation).toBeUndefined();
	});

	for (const newerText of ["", "newer draft"])
		it(`persists the remaining draft after accepting attachments (${newerText || "empty"})`, async () => {
			const image = {
				type: "image" as const,
				mimeType: "image/png",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
			};
			await mode.imageDraft.attach(async () => image);
			const prepared = await mode.imageDraft.prepare();
			await mode.sessionManager.saveDraftSnapshot(prepared.draft);
			const savedFile = path.join(mode.sessionManager.getArtifactsDir()!, "draft.json");
			mode.editor.setText(newerText);
			const input = mode.startPendingSubmission({
				text: "",
				images: prepared.images,
				draft: prepared.draft,
				imageModels: prepared.imageModels,
			});
			vi.spyOn(mode, "saveSubmittedImageSources").mockResolvedValue();
			const save = mode.sessionManager.saveDraftSnapshot.bind(mode.sessionManager);
			let complete!: () => void;
			const written = new Promise<void>(resolve => {
				complete = resolve;
			});
			vi.spyOn(mode.sessionManager, "saveDraftSnapshot").mockImplementation(async draft => {
				await save(draft);
				complete();
			});
			expect(await Bun.file(savedFile).exists()).toBe(true);
			mode.markPendingSubmissionAccepted();
			await written;
			expect(await Bun.file(savedFile).exists()).toBe(Boolean(newerText));
			if (newerText) expect((await mode.sessionManager.readDraftSnapshot())?.editor.text).toBe(newerText);
			mode.finishPendingSubmission(input);
		});

	it("clears statusContainer when finishing a matching submission", () => {
		const input = mode.startPendingSubmission({ text: "test command" });

		expect(mode.statusContainer.children.length).toBeGreaterThan(0);

		mode.finishPendingSubmission(input);

		expect(mode.statusContainer.children.length).toBe(0);
	});

	it("does not stop animation when input does not match pending submission", () => {
		const input = mode.startPendingSubmission({ text: "test command" });
		const differentInput: SubmittedUserInput = {
			text: "other",
			images: undefined,
			cancelled: false,
			started: false,
		};

		expect(mode.loadingAnimation).toBeDefined();
		const loaderStopSpy = vi.spyOn(mode.loadingAnimation!, "stop");

		mode.finishPendingSubmission(differentInput);

		expect(loaderStopSpy).not.toHaveBeenCalled();
		expect(mode.loadingAnimation).toBeDefined();
		// Original input is still pending — verify by checking markPendingSubmissionStarted succeeds
		expect(mode.markPendingSubmissionStarted(input)).toBe(true);
	});

	it("does not throw when loadingAnimation is already undefined", () => {
		const input = mode.startPendingSubmission({ text: "test command" });

		mode.loadingAnimation?.stop();
		mode.loadingAnimation = undefined;

		expect(() => mode.finishPendingSubmission(input)).not.toThrow();
	});

	it("/exit renders before teardown and ignores input while a task settles", async () => {
		const terminal = new VirtualTerminal(100, 25);
		mode.ui.terminal = terminal;
		const write = vi.spyOn(terminal, "write");
		const release = Promise.withResolvers<void>();
		const settling = Promise.withResolvers<void>();
		const beginDispose = vi.spyOn(session, "beginDispose");
		const dispose = vi.spyOn(session, "dispose");
		const clearQueue = vi.spyOn(session, "clearQueue").mockImplementation(() => {
			settling.resolve();
			return { steering: [], followUp: [] };
		});
		const jobs = vi.spyOn(session, "getAsyncJobSnapshot").mockReturnValue({
			running: [{ id: "task", type: "task", status: "running", startTime: 0, label: "Held task" }],
			recent: [],
		});
		void release.promise.then(() => jobs.mockReturnValue({ running: [], recent: [] }));
		const shutdown = vi.spyOn(mode, "shutdown");
		vi.spyOn(postmortem, "cleanup").mockResolvedValue(undefined);
		const quit = vi.spyOn(postmortem, "quit").mockResolvedValue(undefined);
		vi.spyOn(process.stderr, "write").mockReturnValue(true);
		vi.spyOn(session, "initializeModelFamily").mockResolvedValue(undefined);
		const noticeVisible = async () =>
			(await terminal.flushAndGetViewport()).some(line => line.startsWith("╭─") && line.includes("Exiting…"));
		try {
			await mode.init();
			void mode.getUserInput();
			terminal.sendInput("\x1b[200~/exit\x1b[201~");
			terminal.sendInput("\r");
			await settling.promise;
			const exitFrame = write.mock.calls.findIndex(([frame]) => Bun.stripANSI(frame).includes("Exiting…"));
			expect(exitFrame).toBeGreaterThanOrEqual(0);
			expect(write.mock.invocationCallOrder[exitFrame]!).toBeLessThan(beginDispose.mock.invocationCallOrder[0]!);
			expect(beginDispose).toHaveBeenCalledTimes(1);
			expect(await noticeVisible()).toBe(true);
			expect(dispose).not.toHaveBeenCalled();

			terminal.resize(40, 25);
			mode.updateEditorTopBorder();
			terminal.sendInput("\r");
			terminal.sendInput("unexpected");
			await new Promise<void>(resolve => process.nextTick(resolve));
			expect(await noticeVisible()).toBe(true);
			expect(mode.editor.getText()).toBe("");
			expect(shutdown).toHaveBeenCalledTimes(1);
			expect(clearQueue).toHaveBeenCalledTimes(1);

			release.resolve();
			await shutdown.mock.results[0].value;
			expect(dispose).toHaveBeenCalledTimes(1);
			expect(quit).toHaveBeenCalledWith(0);
		} finally {
			release.resolve();
			await shutdown.mock.results[0]?.value;
		}
	});
});
