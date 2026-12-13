import { describe, expect, it } from "bun:test";
import { Editor } from "../src/components/editor";
import { defaultEditorTheme } from "./test-themes";

describe("structured editor elements", () => {
	it("keeps the original identity when identical marker text is inserted before it", () => {
		const editor = new Editor(defaultEditorTheme);
		editor.insertElement({ id: "image-a", label: "[Image #1]", submissionText: "" });
		editor.moveToMessageStart();
		editor.insertText("[Image #1]");
		expect(editor.getSnapshot().elements[0]?.start).toBe(10);
	});

	it("does not delete an attachment when forward-deleting an identical adjacent character", () => {
		const editor = new Editor(defaultEditorTheme);
		editor.insertElement({ id: "image-a", label: "[Image #1]", submissionText: "" });
		editor.insertText("]");
		editor.handleInput("\x1b[D");
		editor.handleInput("\x1b[3~");
		expect(editor.getSnapshot().elements[0]?.id).toBe("image-a");
	});
	it("binds identity to an inserted element and ignores ordinary matching text", () => {
		const editor = new Editor(defaultEditorTheme);
		editor.insertElement({ id: "image-a", label: "[Image #1]", submissionText: "" });
		editor.insertText(" [Image #1]");
		expect(editor.getSnapshot().elements).toEqual([
			{ id: "image-a", label: "[Image #1]", submissionText: "", start: 0, end: 10 },
		]);
		editor.handleInput("\x7f");
		expect(editor.getSnapshot().elements).toHaveLength(1);
	});

	it("deletes the whole element and restores its identity with undo", () => {
		const editor = new Editor(defaultEditorTheme);
		editor.insertElement({ id: "image-a", label: "[Image #1]", submissionText: "" });
		editor.handleInput("\x7f");
		expect(editor.getText()).toBe("");
		expect(editor.getSnapshot().elements).toEqual([]);
		expect(editor.getRetainedElementIds()).toContain("image-a");
		editor.handleInput("\x1f");
		expect(editor.getText()).toBe("[Image #1]");
		expect(editor.getSnapshot().elements[0]?.id).toBe("image-a");
	});

	it("undoes element insertion without turning a later typed label into an attachment", () => {
		const editor = new Editor(defaultEditorTheme);
		editor.insertElement({ id: "image-a", label: "[Image #1]", submissionText: "" });
		editor.handleInput("\x1f");
		expect(editor.getSnapshot().elements).toEqual([]);
		editor.insertText("[Image #1]");
		expect(editor.getSnapshot().elements).toEqual([]);
	});

	it("preserves expanded large pastes when a draft snapshot is restored", () => {
		const editor = new Editor(defaultEditorTheme);
		const text = "long pasted text\n".repeat(12);
		editor.handleInput(`\x1b[200~${text}\x1b[201~`);
		const snapshot = editor.getSnapshot();
		const restored = new Editor(defaultEditorTheme);
		restored.restoreSnapshot(snapshot);
		expect(restored.getExpandedText()).toBe(editor.getExpandedText());
	});

	it("skips element interiors when moving left or right", () => {
		const editor = new Editor(defaultEditorTheme);
		editor.insertText("a");
		editor.insertElement({ id: "image-a", label: "[Image #1]", submissionText: "" });
		editor.handleInput("\x1b[D");
		expect(editor.getCursor()).toEqual({ line: 0, col: 1 });
		editor.handleInput("\x1b[C");
		expect(editor.getCursor()).toEqual({ line: 0, col: 11 });
	});

	it("moves ranges with text edits, including newlines and duplicate labels", () => {
		const editor = new Editor(defaultEditorTheme);
		editor.insertElement({ id: "image-a", label: "[Image #1]", submissionText: "" });
		editor.moveToMessageStart();
		editor.handleInput("\x1b[200~before\n[Image #1]\n\x1b[201~");
		expect(editor.getSnapshot().elements).toEqual([
			{ id: "image-a", label: "[Image #1]", submissionText: "", start: 18, end: 28 },
		]);
	});

	it("captures the submitted draft before clearing, including image-only turns", () => {
		const editor = new Editor(defaultEditorTheme);
		editor.insertElement({ id: "image-a", label: "[Image #1]", submissionText: "" });
		let received: string | undefined;
		editor.onSubmit = text => {
			received = text;
		};
		editor.handleInput("\r");
		expect(received).toBe("");
		expect(editor.getSnapshot().elements).toEqual([]);
		expect(editor.takeSubmittedSnapshot()?.elements[0]?.id).toBe("image-a");
		expect(editor.takeSubmittedSnapshot()).toBeUndefined();
	});

	it("restores text, element identity and cursor together", () => {
		const editor = new Editor(defaultEditorTheme);
		editor.insertText("before ");
		editor.insertElement({ id: "image-a", label: "[Image #1]", submissionText: "" });
		editor.moveToMessageStart();
		const snapshot = editor.getSnapshot();
		editor.setText("replacement [Image #1]");
		expect(editor.getRetainedElementIds()).toEqual([]);
		editor.restoreSnapshot(snapshot);
		expect(editor.getSnapshot()).toEqual(snapshot);
	});

	it("rejects forged or overlapping element references without changing the draft", () => {
		const editor = new Editor(defaultEditorTheme);
		editor.setText("preserved");
		expect(() =>
			editor.restoreSnapshot({
				text: "ordinary",
				cursor: { line: 0, col: 0 },
				elements: [{ id: "image-a", label: "[Image #1]", start: 0, end: 10 }],
			}),
		).toThrow("Invalid editor snapshot");
		expect(editor.getText()).toBe("preserved");
	});

	it("clears references when loading plain text, even an identical label", () => {
		const editor = new Editor(defaultEditorTheme);
		editor.insertElement({ id: "image-a", label: "[Image #1]", submissionText: "" });
		editor.setText("[Image #1]");
		expect(editor.getSnapshot().elements).toEqual([]);
		expect(editor.getRetainedElementIds()).toEqual([]);
	});
});
