import type { ImageContent } from "@f5-sales-demo/pi-ai";
import { type Component, Image, padding, truncateToWidth, visibleWidth } from "@f5-sales-demo/pi-tui";
import type { EditorSnapshot } from "@f5-sales-demo/pi-tui/components/editor";
import { TERMINAL } from "@f5-sales-demo/pi-tui/terminal-capabilities";
import { ensureSupportedImageInput, MAX_IMAGE_SOURCE_BYTES, normalizeImageAttachment } from "../../utils/image-loading";
import { resizeImage } from "../../utils/image-resize";
import { theme } from "../theme/theme";
import type { CustomEditor } from "./custom-editor";

export interface ImageDraftSnapshot {
	version: 1;
	editor: EditorSnapshot;
	attachments: { id: string; source: string; label: string }[];
	sources: Record<string, ImageContent>;
}

export interface PreparedImageDraft {
	images: ImageContent[];
	draft: ImageDraftSnapshot;
	imageModels: Record<string, string>;
}

interface DraftOptions {
	autoResize: () => boolean;
	changed: () => void;
	status: (message: string) => void;
	showImages?: () => boolean;
	timeoutMs?: number;
}

interface Attachment {
	id: string;
	label: string;
	source?: string;
	image?: ImageContent;
}

export class ImageDraft implements Component {
	#attachments = new Map<string, Attachment>();
	#sources = new Map<string, ImageContent>();
	#previews = new Map<string, Image>();
	#pending = new Set<Promise<unknown>>();
	#block = Symbol("image-read");
	#next = 0;
	#normalization: Promise<void> = Promise.resolve();
	#disposed = false;

	constructor(
		readonly editor: CustomEditor,
		private options: DraftOptions,
	) {}

	synchronize(): void {
		const retained = new Set(this.editor.getRetainedElementIds());
		const active = new Set(this.editor.getSnapshot().elements.map(element => element.id));
		for (const [id, preview] of this.#previews)
			if (!active.has(id)) {
				preview.dispose();
				this.#previews.delete(id);
			}
		for (const [id] of this.#attachments) {
			if (!retained.has(id)) {
				this.#attachments.delete(id);
				this.#previews.get(id)?.dispose();
				this.#previews.delete(id);
			}
		}
		const referenced = new Set([...this.#attachments.values()].map(entry => entry.source));
		for (const source of this.#sources.keys()) if (!referenced.has(source)) this.#sources.delete(source);
		this.options.changed();
	}

	async attach(
		read: () => Promise<ImageContent | null>,
		save?: (image: ImageContent) => Promise<void>,
	): Promise<boolean> {
		if (this.#disposed) return false;
		const id = crypto.randomUUID();
		const attachment: Attachment = { id, label: `[Image #${++this.#next}]` };
		this.#attachments.set(id, attachment);
		this.editor.insertElement({ id, label: attachment.label, submissionText: "" });
		this.editor.setSubmitBlocked(this.#block, true);
		this.options.changed();
		let timeout: ReturnType<typeof setTimeout> | undefined;
		const operation = (async () => {
			try {
				const image = await Promise.race([
					read(),
					new Promise<never>((_, reject) => {
						timeout = setTimeout(
							() => reject(new Error("Image read timed out")),
							this.options.timeoutMs ?? 10_000,
						);
					}),
				]);
				if (!image) throw new Error("No image available");
				const normalization = this.#normalization.then(() => normalizeImageAttachment(image));
				this.#normalization = normalization.then(
					() => {},
					() => {},
				);
				const normalized = await normalization;
				if (this.#disposed || !this.editor.getRetainedElementIds().includes(id)) return false;
				const source = new Bun.CryptoHasher("sha256").update(Buffer.from(normalized.data, "base64")).digest("hex");
				attachment.source = source;
				const canonical = this.#sources.get(source) ?? normalized;
				attachment.image = canonical;
				this.#sources.set(source, canonical);
				await save?.(normalized);
				return true;
			} catch (error) {
				if (!this.#disposed && this.editor.getRetainedElementIds().includes(id)) {
					this.editor.retireElement(id);
					this.#attachments.delete(id);
					this.options.status(error instanceof Error ? error.message : "Could not attach image");
				}
				return false;
			} finally {
				if (timeout) clearTimeout(timeout);
				this.options.changed();
			}
		})();
		this.#pending.add(operation);
		try {
			return await operation;
		} finally {
			this.#pending.delete(operation);
			if (!this.#pending.size) this.editor.setSubmitBlocked(this.#block, false);
			this.options.changed();
		}
	}

	async settled(): Promise<void> {
		await Promise.allSettled([...this.#pending]);
	}

	snapshot(editor = this.editor.getSnapshot()): ImageDraftSnapshot {
		const attachments = editor.elements.map(element => {
			const entry = this.#attachments.get(element.id);
			if (!entry?.source || !entry.image) throw new Error("An image is still loading or unavailable");
			return { id: entry.id, source: entry.source, label: entry.label };
		});
		const sources: Record<string, ImageContent> = {};
		for (const attachment of attachments) {
			const source = this.#sources.get(attachment.source);
			if (!source) throw new Error("Draft image is unavailable");
			sources[attachment.source] = source;
		}
		return { version: 1, editor, attachments, sources };
	}

	restore(snapshot: ImageDraftSnapshot): void {
		if (snapshot.version !== 1) throw new Error("Unsupported image draft version");
		const next = new Map<string, Attachment>();
		const sources = new Map<string, ImageContent>();
		for (const entry of snapshot.attachments) {
			const image = snapshot.sources[entry.source];
			if (
				image?.type !== "image" ||
				typeof image.data !== "string" ||
				typeof image.mimeType !== "string" ||
				Buffer.from(image.data, "base64").length > MAX_IMAGE_SOURCE_BYTES ||
				next.has(entry.id) ||
				new Bun.CryptoHasher("sha256").update(Buffer.from(image.data, "base64")).digest("hex") !== entry.source ||
				!snapshot.editor.elements.some(element => element.id === entry.id && element.label === entry.label)
			) {
				throw new Error("Invalid draft image reference");
			}
			next.set(entry.id, { ...entry, image });
			sources.set(entry.source, image);
		}
		if (snapshot.editor.elements.length !== next.size) throw new Error("Missing draft image reference");
		// Validate the whole editor snapshot before replacing the live attachments.
		const previous = this.editor.onChange;
		this.editor.onChange = undefined;
		try {
			this.editor.restoreSnapshot(snapshot.editor);
		} finally {
			this.editor.onChange = previous;
		}
		for (const preview of this.#previews.values()) preview.dispose();
		this.#previews.clear();
		this.#attachments = next;
		this.#sources = sources;
		this.#next = Math.max(
			this.#next,
			...snapshot.attachments.map(entry => Number(entry.label.match(/#(\d+)/)?.[1]) || 0),
		);
		previous?.(this.editor.getText());
		this.options.changed();
	}

	async prepare(editor = this.editor.getSnapshot()): Promise<PreparedImageDraft> {
		return this.prepareSnapshot(this.snapshot(editor));
	}

	async prepareSnapshot(draft: ImageDraftSnapshot): Promise<PreparedImageDraft> {
		const images: ImageContent[] = [];
		const imageModels: Record<string, string> = {};
		for (const attachment of draft.attachments) {
			const source = draft.sources[attachment.source]!;
			let model = source;
			if (this.options.autoResize()) {
				const resized = await resizeImage(source);
				model = { type: "image", data: resized.data, mimeType: resized.mimeType };
			}
			const supported = await ensureSupportedImageInput(model);
			if (!supported || Buffer.from(supported.data, "base64").length > MAX_IMAGE_SOURCE_BYTES)
				throw new Error("Image could not be prepared within the input limit");
			images.push(supported);
			imageModels[attachment.id] = new Bun.CryptoHasher("sha256")
				.update(Buffer.from(supported.data, "base64"))
				.digest("hex");
		}
		return { images, draft, imageModels };
	}

	getImages(editor = this.editor.getSnapshot()): ImageContent[] {
		return editor.elements.flatMap(element => {
			const image = this.#attachments.get(element.id)?.image;
			return image ? [image] : [];
		});
	}

	getInspectionImages(): { id: string; label: string; image: ImageContent; remove: () => void }[] {
		return this.editor.getSnapshot().elements.flatMap(element => {
			const attachment = this.#attachments.get(element.id);
			return attachment?.image
				? [
						{
							id: element.id,
							label: attachment.label,
							image: attachment.image,
							remove: () => {
								this.editor.removeElement(element.id);
								this.synchronize();
							},
						},
					]
				: [];
		});
	}

	invalidate(): void {
		for (const image of this.#previews.values()) image.invalidate();
	}

	render(width: number): string[] {
		const elements = this.editor.getSnapshot().elements;
		if (!elements.length) return [];
		const slots = Math.max(1, Math.floor(width / 7));
		const overflow = elements.length > slots;
		const shown = elements.slice(0, overflow ? Math.max(0, slots - 1) : slots);
		const rows = ["", "", "", ""];
		for (const [index, element] of shown.entries()) {
			const attachment = this.#attachments.get(element.id);
			let preview = this.#previews.get(element.id);
			if (attachment?.image && !preview) {
				preview = new Image(
					attachment.image.data,
					attachment.image.mimeType,
					{ fallbackColor: text => theme.fg("muted", text) },
					{
						maxWidthCells: 6,
						maxHeightCells: 3,
						filename: attachment.label,
						inspectionKey: `draft:${element.id}`,
						disabled: () => this.options.showImages?.() === false,
					},
				);
				this.#previews.set(element.id, preview);
			}
			const graphics = Boolean(TERMINAL.imageProtocol) && this.options.showImages?.() !== false;
			const rendered = preview?.render(8) ?? [];
			const lines = graphics
				? rendered
				: [
						"╭────╮",
						attachment?.image
							? `│${(attachment.image.mimeType.split("/")[1] ?? "img").slice(0, 4).toUpperCase().padStart(4)}│`
							: "│ …  │",
						"╰────╯",
					];
			if (!graphics && preview) lines[0] = `\x1b]777;xcsh-image;${preview.getSource().id};6;3\x07${lines[0]}`;
			const top = Math.max(0, Math.floor((3 - lines.length) / 2));
			const left = graphics && preview ? Math.max(0, Math.floor((6 - preview.renderedColumns) / 2)) : 0;
			for (let row = 0; row < 3; row++) {
				const line = truncateToWidth(lines[row - top] ?? "", 6);
				const visible = visibleWidth(line);
				rows[row] += visible
					? `${line}${padding(Math.max(0, 6 - visible))} `
					: `\x1b7${padding(left)}${line}\x1b8${padding(6)} `;
			}
			rows[3] += `${theme.fg("text", truncateToWidth(attachment?.image ? `Image${index + 1}` : "Load…", 6))} `;
		}
		if (overflow) rows[3] += `+${elements.length - shown.length}`;
		return [...rows.map(row => truncateToWidth(row, Math.max(1, width))), ""];
	}

	dispose(): void {
		this.#disposed = true;
		this.editor.setSubmitBlocked(this.#block, false);
		for (const preview of this.#previews.values()) preview.dispose();
		this.#previews.clear();
		this.#attachments.clear();
		this.#sources.clear();
	}

	unmount(): void {
		for (const preview of this.#previews.values()) preview.unmount();
	}
}

function expandDraftEditor(snapshot: ImageDraftSnapshot["editor"]): ImageDraftSnapshot["editor"] {
	let text = snapshot.text;
	let elements = snapshot.elements.map(element => ({ ...element }));
	const originalLines = text.split("\n");
	let cursor =
		originalLines.slice(0, snapshot.cursor.line).reduce((size, line) => size + line.length + 1, 0) +
		snapshot.cursor.col;
	const replacements: { start: number; end: number; value: string }[] = [];
	for (const [id, value] of snapshot.pastes ?? []) {
		for (const match of text.matchAll(new RegExp(`\\[paste #${id}( (\\+\\d+ lines|\\d+ chars))?\\]`, "g"))) {
			replacements.push({ start: match.index, end: match.index + match[0].length, value });
		}
	}
	for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
		const delta = replacement.value.length - (replacement.end - replacement.start);
		text = text.slice(0, replacement.start) + replacement.value + text.slice(replacement.end);
		elements = elements.map(element =>
			element.start >= replacement.end
				? { ...element, start: element.start + delta, end: element.end + delta }
				: element,
		);
		if (cursor >= replacement.end) cursor += delta;
	}
	const beforeCursor = text.slice(0, cursor).split("\n");
	return { text, elements, cursor: { line: beforeCursor.length - 1, col: beforeCursor.at(-1)!.length } };
}

export function mergeImageDrafts(first: ImageDraftSnapshot, second: ImageDraftSnapshot): ImageDraftSnapshot {
	if (!first.editor.text && !first.attachments.length) return second;
	if (!second.editor.text && !second.attachments.length) return first;
	const left = expandDraftEditor(first.editor);
	const right = expandDraftEditor(second.editor);
	const cursorLines = right.text.split("\n");
	let cursor =
		cursorLines.slice(0, right.cursor.line).reduce((size, line) => size + line.length + 1, 0) + right.cursor.col;
	// A restored reference is already present; keep one logical attachment.
	const duplicate = new Set(left.elements.map(element => element.id));
	for (const element of [...right.elements].sort((a, b) => b.start - a.start)) {
		if (!duplicate.has(element.id)) continue;
		const size = element.end - element.start;
		cursor = cursor >= element.end ? cursor - size : Math.min(cursor, element.start);
		right.text = right.text.slice(0, element.start) + right.text.slice(element.end);
		right.elements = right.elements
			.filter(entry => entry.id !== element.id)
			.map(entry =>
				entry.start >= element.end ? { ...entry, start: entry.start - size, end: entry.end - size } : entry,
			);
	}
	const offset = left.text.length + 2;
	const text = `${left.text}\n\n${right.text}`;
	const lines = text.slice(0, offset + cursor).split("\n");
	return {
		version: 1,
		editor: {
			text,
			elements: [
				...left.elements,
				...right.elements.map(element => ({
					...element,
					start: element.start + offset,
					end: element.end + offset,
				})),
			],
			cursor: { line: lines.length - 1, col: lines.at(-1)!.length },
		},
		attachments: [...first.attachments, ...second.attachments.filter(entry => !duplicate.has(entry.id))],
		sources: { ...first.sources, ...second.sources },
	};
}

export async function imageDraftForInput(text: string, images: ImageContent[]): Promise<ImageDraftSnapshot> {
	const snapshot: ImageDraftSnapshot = {
		version: 1,
		editor: { text, elements: [], cursor: { line: 0, col: 0 } },
		attachments: [],
		sources: {},
	};
	for (const [index, image] of images.entries()) {
		const source = await normalizeImageAttachment(image, MAX_IMAGE_SOURCE_BYTES);
		const hash = new Bun.CryptoHasher("sha256").update(Buffer.from(source.data, "base64")).digest("hex");
		const id = crypto.randomUUID(),
			label = `[Image #${index + 1}]`;
		if (snapshot.editor.text) snapshot.editor.text += " ";
		const start = snapshot.editor.text.length;
		snapshot.editor.text += label;
		snapshot.editor.elements.push({ id, label, start, end: snapshot.editor.text.length, submissionText: "" });
		snapshot.attachments.push({ id, source: hash, label });
		snapshot.sources[hash] = source;
	}
	const lines = snapshot.editor.text.split("\n");
	snapshot.editor.cursor = { line: lines.length - 1, col: lines.at(-1)!.length };
	return snapshot;
}

export function attachmentsOnlyDraft(draft: ImageDraftSnapshot): ImageDraftSnapshot {
	let text = "";
	const elements: ImageDraftSnapshot["editor"]["elements"] = [];
	for (const attachment of draft.attachments) {
		if (text) text += " ";
		const start = text.length;
		text += attachment.label;
		elements.push({ id: attachment.id, label: attachment.label, start, end: text.length, submissionText: "" });
	}
	return { ...draft, editor: { text, elements, cursor: { line: 0, col: text.length } } };
}
