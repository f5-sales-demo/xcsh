import { beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Settings } from "../src/config/settings";
import { resolveReaderDestination } from "../src/modes/components/artifact-destination";
import { ArtifactReader } from "../src/modes/components/artifact-reader";
import { statusNoticeDocument } from "../src/modes/components/cloudstatus-card";
import { initTheme } from "../src/modes/theme/theme";
import { StatuspageClient } from "../src/services/cloudstatus/statuspage";

beforeAll(async () => {
	await Settings.init({ inMemory: true });
	await initTheme(false, "unicode");
});

function setup(
	cwd: string,
	readArtifact: ConstructorParameters<typeof ArtifactReader>[0]["readArtifact"] = async () => undefined,
) {
	let owner = {};
	const copy: string[] = [];
	const reader = new ArtifactReader({
		scope: () => ({ owner, id: "one", cwd }),
		readArtifact,
		openWeb: () => {},
		openDesktop: () => {},
		showImages: () => false,
		focus: focused => {
			reader.focused = focused;
		},
		copyOnRelease: true,
		copy: async text => {
			copy.push(text);
			return { ok: true, delivery: "copied" };
		},
		requestRender: () => {},
	});
	const frame = (columns = 120, height = 12) => reader.render(reader.width(columns), height).join("\n");
	const until = async (marker: string, height = 12) => {
		const stop = Date.now() + 3000;
		while (Date.now() < stop) {
			const text = frame(120, height);
			if (Bun.stripANSI(text).includes(marker)) return text;
			await Bun.sleep(15);
		}
		throw new Error(`Missing ${marker} in ${frame()}`);
	};
	return {
		reader,
		frame,
		until,
		copy,
		switchOwner: () => {
			owner = {};
		},
	};
}

test("resolves local paths, decoded file URLs, coordinates and session links", () => {
	const fixtures = join(tmpdir(), "reader-links");
	const cwd = join(fixtures, "nested");
	const local = join(fixtures, "a b.ts");
	expect(resolveReaderDestination("../shared/a%20b.ts#L5-L7", cwd)).toEqual({
		kind: "file",
		path: join(fixtures, "shared", "a b.ts"),
		range: { start: 5, end: 7, column: undefined },
	});
	expect(resolveReaderDestination(`${pathToFileURL(local).href}:9:2`, cwd)).toEqual({
		kind: "file",
		path: local,
		range: { start: 9, end: 9, column: 2 },
	});
	expect(resolveReaderDestination("artifact://22?session=one", cwd)).toEqual({
		kind: "artifact",
		id: "22",
		session: "one",
	});
	for (const token of [
		"file://elsewhere/a",
		"https://bad.test/a%00",
		"sample.ts#L0",
		"sample.ts#L8-L5",
		"javascript:alert(1)",
		"artifact://2?session=one&x=3",
	]) {
		expect(resolveReaderDestination(token, cwd), token).toBeUndefined();
	}
});

test("reuses source tabs, restores the document, and preserves reading position across reload and resize", async () => {
	const root = await mkdtemp(join(tmpdir(), "xcsh-reader-"));
	const { reader, frame, until, copy } = setup(root);
	try {
		await mkdir(join(root, "doc"));
		const source = Array.from({ length: 80 }, (_, i) => `source row ${i + 1}`).join("\n");
		await Bun.write(join(root, "doc", "sample.ts"), source);
		await Bun.write(join(root, "doc", "notes.md"), "# Artifact notes\n\n[nested](sample.ts:5:2)");
		reader.open("doc/notes.md");
		await until("Artifact notes");
		reader.handleInput("\t");
		reader.handleInput("\r");
		expect(await until("source row 5")).toMatch(/\x1b\[7m/);
		reader.open("doc/./sample.ts#L12-L14");
		const section = await until("source row 12");
		expect(section.split("\n")[0]?.match(/sample\.ts/g)).toHaveLength(1);
		expect(section).toContain("source row 14");
		reader.handleInput("\x1b[B");
		expect(Bun.stripANSI(frame()).split("\n")[1]).toContain("source row 13");
		expect(reader.width(88)).toBe(88);
		expect(Bun.stripANSI(frame(88)).split("\n")[1]).toContain("source row 13");
		reader.action("app.artifacts.hide");
		expect(reader.width(88)).toBe(0);
		await Bun.write(join(root, "doc", "sample.ts"), source.replace("source row 13", "source row 13 updated"));
		reader.action("app.artifacts.focus");
		expect(Bun.stripANSI(await until("source row 13 updated")).split("\n")[1]).toContain("source row 13 updated");
		await Bun.write(join(root, "doc", "sample.ts"), source.replace("source row 13", "source row 13 watched"));
		expect(Bun.stripANSI(await until("source row 13 watched")).split("\n")[1]).toContain("source row 13 watched");
		reader.handleInput("\x1bOR");
		reader.handleInput("source row 43");
		reader.handleInput("\r");
		expect(frame()).toContain("source row 43");
		reader.handleInput("\x1b[32;5u");
		reader.handleInput("\x03");
		await Bun.sleep(15);
		expect(copy[0]).toBeDefined();
		reader.action("app.artifacts.close");
		expect(frame()).toContain("Artifact notes");
		reader.action("app.artifacts.close");
		expect(reader.focused).toBeFalse();
	} finally {
		reader.reset();
		await rm(root, { recursive: true, force: true });
	}
});

test("renders bounded file errors and discards closed or cross-tenant loads", async () => {
	const root = await mkdtemp(join(tmpdir(), "xcsh-reader-errors-"));
	const pending = new Map<string, (text: string) => void>();
	const { reader, frame, until, switchOwner } = setup(root, id => new Promise(resolve => pending.set(id, resolve)));
	try {
		await Bun.write(join(root, "binary.bin"), new Uint8Array([0, 1, 2]));
		await Bun.write(join(root, "large.txt"), "x".repeat(2 * 1024 * 1024 + 1));
		for (const [name, message] of [
			["missing.md", "File unavailable."],
			["binary.bin", "Binary files"],
			["large.txt", "size limit."],
		]) {
			reader.open(name!);
			await until(message!);
			reader.action("app.artifacts.close");
		}
		reader.open("artifact://1");
		reader.open("artifact://2");
		reader.action("app.artifacts.close");
		pending.get("2")!("Discarded after close");
		pending.get("1")!("Current output");
		await until("Current output");
		expect(frame()).not.toContain("Discarded");
		reader.open("artifact://3");
		switchOwner();
		pending.get("3")!("Previous tenant output");
		await Bun.sleep(15);
		expect(reader.available()).toBeFalse();
		expect(frame()).not.toContain("Previous tenant output");
		reader.open("artifact://3?session=other");
		await until("Output is unavailable");
	} finally {
		reader.reset();
		await rm(root, { recursive: true, force: true });
	}
});

test("loads a related maintenance notice in one in-memory sidebar tab", async () => {
	const { reader, frame, until } = setup(tmpdir());
	const paths: string[] = [];
	const id = "7r2tr25t14r5";
	const client = new StatuspageClient(undefined, {
		fetch: async url => {
			const path = new URL(url instanceof Request ? url.url : url).pathname;
			paths.push(path);
			if (path.includes("/incidents/")) return new Response(null, { status: 404 });
			return Response.json({
				scheduled_maintenance: {
					id,
					name: "Holiday maintenance pause",
					status: "scheduled",
					scheduled_for: "2026-11-20T18:00:00Z",
					scheduled_until: "2027-01-04T00:00:00Z",
					incident_updates: [{ status: "scheduled", body: "Production changes will resume in January." }],
					components: [{ name: "Portal & Customer Login", status: "operational" }],
				},
			});
		},
	});
	const open = () =>
		reader.openMarkdown(id, "Maintenance", async signal =>
			statusNoticeDocument(await client.relatedNotice(id, signal)),
		);
	try {
		open();
		open();
		expect(frame()).toContain("Loading");
		const notice = Bun.stripANSI(await until("Production changes", 20));
		expect(notice).toContain("Holiday maintenance pause");
		expect(notice).toContain("2026-11-20 18:00:00 UTC");
		expect(paths).toEqual([`/api/v2/incidents/${id}.json`, `/api/v2/scheduled-maintenances/${id}.json`]);
		open();
		expect(paths).toHaveLength(2);
		const aborted = Promise.withResolvers<void>();
		reader.openMarkdown(
			"pending",
			"Pending",
			signal =>
				new Promise((_resolve, reject) =>
					signal.addEventListener(
						"abort",
						() => {
							aborted.resolve();
							reject(signal.reason);
						},
						{ once: true },
					),
				),
		);
		reader.action("app.artifacts.close");
		await aborted.promise;
		expect(Bun.stripANSI(frame())).toContain("Holiday maintenance pause");
	} finally {
		reader.reset();
	}
});
