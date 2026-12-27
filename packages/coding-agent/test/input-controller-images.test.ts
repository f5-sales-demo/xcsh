import { beforeAll, describe, expect, it, vi } from "bun:test";
import { CustomEditor } from "../src/modes/components/custom-editor";
import { ImageDraft } from "../src/modes/components/image-draft";
import { InputController } from "../src/modes/controllers/input-controller";
import { getEditorTheme, initTheme } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";

beforeAll(async () => {
	await initTheme();
});
const source = {
	type: "image" as const,
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
};

describe("image follow-up recovery", () => {
	it("passes unsent attachments into shutdown for draft recovery", async () => {
		const editor = new CustomEditor(getEditorTheme());
		const draft = new ImageDraft(editor, { autoResize: () => false, changed: () => {}, status: () => {} });
		editor.onChange = () => draft.synchronize();
		let savedAttachments = -1;
		const ctx = {
			editor,
			imageDraft: draft,
			session: {
				isStreaming: false,
				isCompacting: false,
				isGeneratingHandoff: false,
				isBashRunning: false,
				isPythonRunning: false,
				queuedMessageCount: 0,
				getAsyncJobSnapshot: () => ({ running: [] }),
			},
			sessionManager: { getSessionId: () => "fixture-session" },
			shutdown: async (exit: Parameters<InteractiveModeContext["shutdown"]>[0]) => {
				savedAttachments = exit?.submittedDraft?.attachments.length ?? 0;
			},
			showError: vi.fn(),
			ui: { requestRender: () => {} },
		} as unknown as InteractiveModeContext;
		try {
			editor.setText("/exit");
			await draft.attach(async () => source);
			new InputController(ctx).setupEditorSubmitHandler();
			const submit = editor.onSubmit as unknown as (text: string) => Promise<void>;
			editor.onSubmit = undefined;
			editor.submit();
			await submit("/exit");
			expect(savedAttachments).toBe(1);
		} finally {
			draft.dispose();
		}
	});
	for (const stage of ["preparation", "queue"] as const) {
		it(`retains attachments and newly typed text after ${stage} fails`, async () => {
			const editor = new CustomEditor(getEditorTheme());
			const draft = new ImageDraft(editor, { autoResize: () => false, changed: () => {}, status: () => {} });
			editor.onChange = () => draft.synchronize();
			let fail!: () => void;
			let started!: () => void;
			const ready = new Promise<void>(resolve => {
				started = resolve;
			});
			const rejected = () =>
				new Promise<never>((_, reject) => {
					fail = () => reject(new Error("fixture failure"));
					started();
				});
			const prompt = stage === "queue" ? vi.fn(rejected) : vi.fn();
			const ctx = {
				editor,
				imageDraft: draft,
				session: { isStreaming: true, isCompacting: false, prompt },
				hasActiveLlmProvider: () => true,
				getModelPromptBlock: () => undefined,
				showError: vi.fn(),
				ui: { requestRender: () => {} },
				registerQueuedImageDraft: () => {},
				removeQueuedImageDraft: () => {},
				updatePendingMessagesDisplay: () => {},
			} as unknown as InteractiveModeContext;
			try {
				editor.setText("original ");
				await draft.attach(async () => source);
				if (stage === "preparation") vi.spyOn(draft, "prepare").mockImplementation(rejected);
				const pending = new InputController(ctx).handleFollowUp();
				await ready;
				editor.handleInput("new work");
				editor.handleInput("\x1b[D");
				fail();
				await pending;
				expect(editor.getText()).toContain("original");
				expect(editor.getText()).toContain("new work");
				expect(draft.getImages()).toEqual([source]);
				expect(editor.getCursor().col).toBe(7);
			} finally {
				draft.dispose();
				vi.restoreAllMocks();
			}
		});
	}
});
