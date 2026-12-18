import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AutocompleteItem,
	type AutocompleteProvider,
	CombinedAutocompleteProvider,
} from "@f5-sales-demo/pi-tui/autocomplete";
import { Editor } from "@f5-sales-demo/pi-tui/components/editor";
import { defaultEditorTheme } from "./test-themes";

function onceAutocompleteUpdate(editor: Editor): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const previous = editor.onAutocompleteUpdate;
	editor.onAutocompleteUpdate = () => {
		editor.onAutocompleteUpdate = previous;
		previous?.();
		resolve();
	};
	return promise;
}

async function untilAutocompleteShown(editor: Editor, label: RegExp): Promise<void> {
	while (!label.test(editor.render(80).join("\n"))) {
		await onceAutocompleteUpdate(editor);
	}
}

async function requireAutocompleteShown(editor: Editor, label: RegExp): Promise<void> {
	await Promise.race([
		untilAutocompleteShown(editor, label),
		Bun.sleep(250).then(() => Promise.reject(new Error("autocomplete did not reopen"))),
	]);
}

class HashActionProvider implements AutocompleteProvider {
	async getSuggestions(
		lines: string[],
		_cursorLine: number,
		cursorCol: number,
	): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
		const prefix = (lines[0] || "").slice(0, cursorCol);
		if (prefix !== "#") {
			return null;
		}

		return {
			prefix,
			items: [{ value: "action", label: "Do action" }],
		};
	}

	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		_item: AutocompleteItem,
		prefix: string,
	): { lines: string[]; cursorLine: number; cursorCol: number; onApplied?: () => void } {
		const line = lines[cursorLine] || "";
		return {
			lines: [line.slice(0, cursorCol - prefix.length) + line.slice(cursorCol)],
			cursorLine,
			cursorCol: cursorCol - prefix.length,
			onApplied: () => {
				this.calls += 1;
			},
		};
	}

	calls = 0;
}

describe("Editor hash autocomplete actions", () => {
	it("auto-triggers # suggestions and runs autocomplete callbacks on selection", async () => {
		const provider = new HashActionProvider();
		const editor = new Editor(defaultEditorTheme);
		editor.setAutocompleteProvider(provider);

		editor.handleInput("#");
		await Bun.sleep(0);
		editor.handleInput("\r");

		expect(editor.getText()).toBe("");
		expect(provider.calls).toBe(1);
	});
});

describe("Editor directory autocomplete acceptance", () => {
	it.each(["\t", "\r"])("keeps autocomplete open after accepting an @ directory with %j", async key => {
		const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "editor-at-directory-"));
		try {
			fs.mkdirSync(path.join(baseDir, "packages", "tui"), { recursive: true });
			fs.mkdirSync(path.join(baseDir, "packets", "wire"), { recursive: true });
			const editor = new Editor(defaultEditorTheme);
			editor.setAutocompleteProvider(new CombinedAutocompleteProvider([], baseDir));
			let submitted = "";
			editor.onSubmit = text => {
				submitted = text;
			};
			editor.setText("@pack");

			const autocompleteOpened = requireAutocompleteShown(editor, /packets\/|packages\//);
			editor.handleInput("\t");
			await autocompleteOpened;
			editor.handleInput(key);
			await requireAutocompleteShown(editor, /tui\/|wire\//);

			expect(editor.getText()).toMatch(/^@pack[^ ]+\/$/);
			expect(editor.isShowingAutocomplete()).toBe(true);
			expect(submitted).toBe("");
		} finally {
			fs.rmSync(baseDir, { recursive: true, force: true });
		}
	});
});

describe("Editor progressive file completion", () => {
	it("uses the file layout for nested mentions and inserts the exact quoted value", async () => {
		const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "editor-file-layout-"));
		const name = "Quarterly Architecture Review for Synthetic Cloud Services and Traffic Management.pptx";
		const folder = "reports/quarterly";
		try {
			fs.mkdirSync(path.join(baseDir, folder), { recursive: true });
			fs.writeFileSync(path.join(baseDir, folder, name), "");
			const editor = new Editor(defaultEditorTheme);
			editor.setAutocompleteProvider(new CombinedAutocompleteProvider([], baseDir));
			editor.setText("@qrv");
			editor.handleInput("\t");
			await requireAutocompleteShown(editor, /reports\/quarterly/);
			const wide = Bun.stripANSI(editor.render(112).join("\n"));
			expect(wide.split(name)).toHaveLength(2);
			expect(wide).toContain(`${name}  ${folder}`);
			const narrow = Bun.stripANSI(editor.render(40).join("\n"));
			expect(narrow).toMatch(/Quarterly.+….*\.pptx[^\n]*\n[ \t]*reports\/quarterly/);
			editor.handleInput("\t");
			expect(editor.getText()).toBe(`@"${folder}/${name}" `);
		} finally {
			fs.rmSync(baseDir, { recursive: true, force: true });
		}
	});

	it("invalidates old rows before handling rapid Tab or Enter and retains the selected path", async () => {
		type Suggestions = Awaited<ReturnType<AutocompleteProvider["getSuggestions"]>>;
		const requests: Array<{
			prefix: string;
			signal?: AbortSignal;
			resolve: (result: Suggestions) => void;
		}> = [];
		const base = new CombinedAutocompleteProvider();
		const editor = new Editor(defaultEditorTheme);
		editor.setAutocompleteProvider({
			getSuggestions(lines, line, col, signal?: AbortSignal) {
				const { promise, resolve } = Promise.withResolvers<Suggestions>();
				requests.push({ prefix: lines[line].slice(0, col), signal, resolve });
				return promise;
			},
			applyCompletion: base.applyCompletion.bind(base),
		});
		const submitted: string[] = [];
		editor.onSubmit = text => submitted.push(text);
		const items = ["@/docs/mac-a.md", "@/docs/mac-b.md"].map(value => ({ value, label: path.basename(value) }));
		const rendered = () => editor.render(100).join("\n");

		editor.setText("@/docs/mac-");
		editor.handleInput("\t");
		const original = requests.at(-1)!;
		original.resolve({ prefix: original.prefix, items });
		await Bun.sleep(0);
		editor.handleInput("\x1b[B");

		editor.handleInput("z");
		expect(rendered()).toContain("Searching files");
		expect(rendered()).not.toContain("mac-b.md");
		editor.handleInput("\t");
		const typo = requests.at(-1)!;
		expect(typo.prefix).toBe("@/docs/mac-z");
		editor.handleInput("\r");
		expect(editor.getText()).toBe("@/docs/mac-z");
		expect(submitted).toEqual([]);

		editor.handleInput("\x7f");
		editor.handleInput("\t");
		const recovery = requests.at(-1)!;
		expect(typo.signal?.aborted).toBe(true);
		recovery.resolve({ prefix: recovery.prefix, items });
		await Bun.sleep(0);
		typo.resolve(null);
		await Bun.sleep(0);
		expect(rendered()).toContain("mac-b.md");

		editor.handleInput("m");
		await Bun.sleep(120);
		const noMatch = requests.at(-1)!;
		expect(noMatch.prefix).toBe("@/docs/mac-m");
		noMatch.resolve(null);
		await Bun.sleep(0);
		expect(rendered()).toContain("No matching files");

		editor.handleInput("\x1b[D");
		editor.handleInput("\t");
		const caret = requests.at(-1)!;
		expect(caret.prefix).toBe("@/docs/mac-");
		caret.resolve({ prefix: caret.prefix, items });
		await Bun.sleep(0);
		editor.handleInput("\t");
		expect(editor.getText()).toBe("@/docs/mac-b.md ");
		expect(submitted).toEqual([]);
	});
	it("dismisses a pending quote-aware mention and reopens it on the next edit", async () => {
		const editor = new Editor(defaultEditorTheme);
		const base = new CombinedAutocompleteProvider();
		const request = Promise.withResolvers<AbortSignal | undefined>();
		editor.setAutocompleteProvider({
			async getSuggestions(_lines, _line, _col, signal) {
				request.resolve(signal);
				return null;
			},
			applyCompletion: base.applyCompletion.bind(base),
		});
		editor.setText('see @"docs/file');
		editor.handleInput(" ");
		expect(editor.render(80).join("\n")).toContain("Searching files");
		const signal = await request.promise;
		editor.handleInput("\x1b");
		expect(signal?.aborted).toBe(true);
		expect(editor.isShowingAutocomplete()).toBe(false);

		editor.handleInput("n");
		expect(editor.getText()).toBe('see @"docs/file n');
		expect(editor.isShowingAutocomplete()).toBe(true);
		await Bun.sleep(0);
		expect(editor.render(80).join("\n")).toContain("No matching files");
	});
});

describe("Live slash argument completion", () => {
	it("cancels stale results when input or focus changes", async () => {
		const requests: Array<{
			signal?: AbortSignal;
			resolve: (items: AutocompleteItem[]) => void;
		}> = [];
		const editor = new Editor(defaultEditorTheme);
		editor.focused = true;
		editor.setAutocompleteProvider(
			new CombinedAutocompleteProvider([
				{
					name: "tenant",
					getArgumentCompletions: (_prefix, signal) => new Promise(resolve => requests.push({ resolve, signal })),
				},
			]),
		);
		editor.setText("/tenant a");
		editor.handleInput("\t");
		editor.handleInput("l");
		expect(requests).toHaveLength(2);
		expect(requests[0]?.signal?.aborted).toBe(true);
		requests[0]?.resolve([{ label: "Stale route", value: "stale@ID" }]);
		requests[1]?.resolve([{ label: "Alpha route", value: "alpha@ID", unselectedEnter: "submit-typed" }]);
		await requireAutocompleteShown(editor, /Alpha route/);
		expect(editor.render(80).join("\n")).not.toContain("Stale route");
		editor.handleInput("\t");
		expect(editor.getText()).toBe("/tenant alpha@ID");

		editor.setText("/tenant b");
		editor.handleInput("\t");
		editor.focused = false;
		expect(requests[2]?.signal?.aborted).toBe(true);
		requests[2]?.resolve([{ label: "Beta route", value: "beta@ID" }]);
		await Bun.sleep(0);
		expect(editor.isShowingAutocomplete()).toBe(false);
	});

	it("submits a typed selector independently of the suggested row", async () => {
		const editor = new Editor(defaultEditorTheme);
		editor.setAutocompleteProvider(
			new CombinedAutocompleteProvider([
				{
					name: "tenant",
					getArgumentCompletions: () => [
						{
							label: "Alpha route",
							value: "alpha@ID",
							unselectedEnter: "submit-typed",
						},
					],
				},
			]),
		);
		const submitted: string[] = [];
		editor.onSubmit = text => submitted.push(text);
		editor.setText("/tenant alpha");
		editor.handleInput("\t");
		await requireAutocompleteShown(editor, /Alpha route/);
		editor.handleInput("\r");
		expect(submitted).toEqual(["/tenant alpha"]);
	});
});
