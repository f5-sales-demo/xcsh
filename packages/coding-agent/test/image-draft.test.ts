import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { hitTestImage } from "@f5-sales-demo/pi-tui/components/image";
import { CustomEditor } from "../src/modes/components/custom-editor";
import { ImageDraft } from "../src/modes/components/image-draft";
import { getEditorTheme, initTheme } from "../src/modes/theme/theme";

beforeAll(async () => {
	await initTheme();
});

const source = {
	type: "image" as const,
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
};
const drafts: ImageDraft[] = [];
afterEach(() => {
	for (const draft of drafts.splice(0)) draft.dispose();
});
function create() {
	const editor = new CustomEditor(getEditorTheme());
	const draft = new ImageDraft(editor, { autoResize: () => false, changed: () => {}, status: () => {} });
	drafts.push(draft);
	return { editor, draft };
}
describe("managed image drafts", () => {
	it("times out without reviving a late result and preserves other submit blockers", async () => {
		const { editor } = create();
		const draft = new ImageDraft(editor, {
			autoResize: () => false,
			changed: () => {},
			status: () => {},
			timeoutMs: 2,
		});
		drafts.push(draft);
		editor.onChange = () => draft.synchronize();
		editor.disableSubmit = true;
		let finish!: (image: typeof source) => void;
		const pending = draft.attach(
			() =>
				new Promise(resolve => {
					finish = resolve;
				}),
		);
		expect(await pending).toBe(false);
		expect(editor.disableSubmit).toBe(true);
		editor.disableSubmit = false;
		expect(editor.disableSubmit).toBe(false);
		finish(source);
		await Promise.resolve();
		expect(draft.getImages()).toEqual([]);
		expect(editor.getSnapshot().elements).toEqual([]);
	});
	it("keeps text thumbnail tiles clickable when graphics are disabled", async () => {
		const { editor } = create();
		const draft = new ImageDraft(editor, {
			autoResize: () => false,
			showImages: () => false,
			changed: () => {},
			status: () => {},
		});
		drafts.push(draft);
		editor.onChange = () => draft.synchronize();
		await draft.attach(async () => source);
		const rows = draft.render(20);
		expect(hitTestImage(rows, 1, 2)?.data).toBe(source.data);
		expect(hitTestImage(rows, 1, 8)).toBeUndefined();
		await draft.attach(async () => source);
		await draft.attach(async () => source);
		expect(draft.render(14).join("\n")).toContain("+2");
	});
	it("does not restore an invalid loading reservation when undoing a failed paste", async () => {
		const { editor, draft } = create();
		await draft.attach(async () => {
			editor.handleInput("x");
			throw new Error("failed read");
		});
		editor.handleInput("\x1f");
		expect(editor.getSnapshot().elements).toEqual([]);
	});
	it("uses editor identity for outgoing images, including deletion and undo", async () => {
		const { editor, draft } = create();
		await draft.attach(async () => source);
		expect((await draft.prepare()).images).toEqual([source]);
		editor.handleInput("\x7f");
		expect((await draft.prepare()).images).toEqual([]);
		editor.handleInput("\x1f");
		expect((await draft.prepare()).images).toEqual([source]);
	});
	it("reserves paste position, blocks submit, and ignores a cleared draft's late result", async () => {
		const { editor, draft } = create();
		let resolve!: (value: typeof source) => void;
		const pending = draft.attach(
			() =>
				new Promise(done => {
					resolve = done;
				}),
		);
		expect(editor.disableSubmit).toBe(true);
		editor.handleInput("x");
		editor.setText("new draft");
		resolve(source);
		await pending;
		expect(editor.getText()).toBe("new draft");
		expect((await draft.prepare()).images).toEqual([]);
		expect(editor.disableSubmit).toBe(false);
	});
	it("serializes one canonical image while preserving multiple attachment IDs", async () => {
		const { draft } = create();
		await draft.attach(async () => source);
		await draft.attach(async () => source);
		const snapshot = draft.snapshot();
		expect(Object.keys(snapshot.sources)).toHaveLength(1);
		expect(snapshot.attachments).toHaveLength(2);
		const restored = create();
		restored.draft.restore(snapshot);
		expect((await restored.draft.prepare()).images).toEqual([source, source]);
	});
	it("preserves source pixels while preparing resized model input", async () => {
		const { editor } = create();
		const draft = new ImageDraft(editor, { autoResize: () => true, changed: () => {}, status: () => {} });
		drafts.push(draft);
		const big = {
			...source,
			data: await new Bun.Image(Buffer.from(source.data, "base64")).resize(2000, 1000).png().toBase64(),
		};
		await draft.attach(async () => big);
		expect((await draft.prepare()).images[0]?.data).not.toBe(big.data);
		expect(Object.values(draft.snapshot().sources)[0]?.data).toBe(big.data);
	});
	it("removes a failed paste reservation and restores submission snapshots", async () => {
		const { draft, editor } = create();
		await draft.attach(async () => {
			throw new Error("unavailable");
		});
		expect(editor.getSnapshot().elements).toEqual([]);
		await draft.attach(async () => source);
		const prepared = await draft.prepare();
		editor.handleInput("\r");
		editor.setText("replacement");
		draft.restore(prepared.draft);
		expect((await draft.prepare()).images).toEqual([source]);
	});
	it("rejects malformed image bytes and forged source references", async () => {
		const { draft, editor } = create();
		await draft.attach(async () => ({ ...source, data: "AA==" }));
		expect(editor.getSnapshot().elements).toEqual([]);
		await draft.attach(async () => source);
		const snapshot = draft.snapshot();
		snapshot.attachments[0]!.source = "missing";
		expect(() => draft.restore(snapshot)).toThrow();
		expect((await draft.prepare()).images).toEqual([source]);
	});
});
