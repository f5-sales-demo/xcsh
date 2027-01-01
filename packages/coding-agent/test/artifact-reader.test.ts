import { beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseSgrMouse, visibleWidth } from "@f5-sales-demo/pi-tui";
import xterm from "@xterm/headless";
import { Settings } from "../src/config/settings";
import { resolveReaderDestination } from "../src/modes/components/artifact-destination";
import { ArtifactReader } from "../src/modes/components/artifact-reader";
import { statusNoticeDocument } from "../src/modes/components/cloudstatus-card";
import { InventoryCardComponent } from "../src/modes/components/inventory-card";
import { initTheme } from "../src/modes/theme/theme";
import {
	consoleInventoryRoute,
	inventoryResourceMatchesRoute,
	newConsoleInventoryQuery,
} from "../src/services/console-inventory";
import type { InventoryCard } from "../src/services/http-load-balancer-inventory";
import { readInventoryResourceDocument } from "../src/services/inventory-resource-read";
import { StatuspageClient } from "../src/services/statuspage/statuspage";
import { XCSHApiClient } from "../src/services/xcsh-api-client";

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

test("uses a panel's preferred width until the user resizes that tab", () => {
	const { reader } = setup("/unused");
	const create = (preferredWidth?: number) => () => ({
		preferredWidth,
		render: () => [],
		handleInput: () => {},
		routeMouse: () => {},
		leaveMouse: () => {},
		suspend: () => {},
		hasMouseCapture: false,
		footer: () => "",
	});

	reader.togglePanel("screenshots", "Screenshots", create(30));
	expect(reader.width(164)).toBe(30);
	expect(reader.width(240)).toBe(30);
	expect(reader.width(47)).toBe(24);
	expect(reader.width(40)).toBe(40);

	expect(reader.width(164)).toBe(30);
	expect(reader.action("app.artifacts.resize")).toBe(true);
	reader.handleInput("\x1b[D");
	expect(reader.width(164)).toBe(31);
	reader.handleInput("\x1b");
	expect(reader.width(164)).toBe(30);

	reader.action("app.artifacts.resize");
	reader.handleInput("\x1b[D");
	reader.handleInput("\r");
	expect(reader.width(240)).toBe(31);
	reader.togglePanel("report", "Report", create());
	expect(reader.width(164)).toBe(56);
	reader.closePanel("report");
	expect(reader.width(164)).toBe(31);
	reader.closePanel("screenshots");
	reader.togglePanel("screenshots", "Screenshots", create(30));
	expect(reader.width(164)).toBe(30);
	reader.reset();
});

test("renders selectable conversation cards in session tabs and restores the previous artifact", async () => {
	const { reader, frame, until, switchOwner } = setup(tmpdir(), async () => "An existing artifact");
	reader.open("artifact://1");
	await until("An existing artifact");
	let closed = 0;
	const conversation = reader.openConversation(
		"Case fixture",
		{ status: "Loading replies…", messages: [] },
		() => closed++,
	);
	expect(conversation.visible()).toBeTrue();
	expect(Bun.stripANSI(frame())).toContain("Loading replies");
	conversation.update({
		status: "2 replies",
		messages: [
			{ author: "Support", timestamp: "2026-01-01T01:00:00Z", text: "The requested update is complete." },
			{ author: "Reporter", text: "Thanks for the update." },
		],
	});
	const rendered = frame(160, 20);
	const lines = rendered.split("\n");
	for (const content of ["S  Support", "R  Reporter", "The requested update is complete.", "Thanks for the update."]) {
		const line = lines.find(line => Bun.stripANSI(line).includes(content));
		expect(line).toBeDefined();
		expect(line).toMatch(/\x1b\[48[;:]/);
	}
	expect(Bun.stripANSI(rendered)).toContain("2026-01-01T01:00:00Z");
	const terminal = new xterm.Terminal({ cols: reader.width(160), rows: 20, allowProposedApi: true });
	try {
		await new Promise<void>(resolve => terminal.write(lines.join("\r\n"), resolve));
		const background = (label: string, offset = 0) => {
			for (let index = 0; index < terminal.rows; index++) {
				const row = terminal.buffer.active.getLine(index)!;
				const col = row.translateToString().indexOf(label);
				if (col < 0) continue;
				const cell = row.getCell(col + offset)!;
				return [cell.getBgColorMode(), cell.getBgColor()];
			}
			throw new Error("Expected styled reply content is absent");
		};
		const bodyColor = background("The requested update is complete.");
		expect(bodyColor[0]).not.toBe(0);
		expect(background("Support")).toEqual(bodyColor);
		expect(background("2026-01-01T01:00:00Z")).toEqual(bodyColor);
		expect(background("S  Support")).not.toEqual(bodyColor);
	} finally {
		terminal.dispose();
	}
	reader.handleInput("\x1b");
	expect(closed).toBe(1);
	expect(conversation.visible()).toBeFalse();
	expect(Bun.stripANSI(frame())).toContain("An existing artifact");
	conversation.update({ status: "Late update", messages: [] });
	expect(Bun.stripANSI(frame())).not.toContain("Late update");
	const next = reader.openConversation("Other case", { status: "Loading", messages: [] }, () => closed++);
	switchOwner();
	expect(reader.width(160)).toBe(0);
	expect(next.visible()).toBeFalse();
	expect(closed).toBe(2);
});

test("shows a case overview before the replies and updates its synopsis", () => {
	const { reader, frame } = setup(tmpdir());
	const content = {
		header: { fields: [["Created", "23 Dec 2026 13:00:00"]] as const, synopsis: "Preparing synopsis…" },
		status: "1 reply",
		messages: [{ author: "Support", text: "The pipeline resumed." }],
	};
	const conversation = reader.openConversation("Case fixture", content, () => {});
	const initial = Bun.stripANSI(frame(160, 25));
	expect(initial).toContain("Created · 23 Dec 2026 13:00:00");
	expect(initial.indexOf("Synopsis")).toBeLessThan(initial.indexOf("1 reply"));
	conversation.update({
		...content,
		header: { ...content.header, synopsis: "Support verified the pipeline recovered." },
	});
	expect(Bun.stripANSI(frame(160, 25))).toContain("Support verified the pipeline recovered.");
	conversation.close();
});

test("collapses reminder cards and preserves expansion when older replies load", () => {
	const { reader, frame } = setup(tmpdir());
	const reminder = {
		author: "Support",
		timestamp: "13 Sep 2026 13:12:46",
		text: "Please reply before the ticket closes.",
		disclosure: { key: "reminder-one", label: "RSVP Reminder" },
	};
	const conversation = reader.openConversation("Case fixture", { status: "1 reply", messages: [reminder] }, () => {});
	const screen = () => Bun.stripANSI(frame(160, 24));
	expect(screen()).toContain("Support");
	expect(screen()).toContain("13 Sep 2026 13:12:46");
	expect(screen()).toContain("▸ RSVP Reminder");
	expect(screen()).not.toContain(reminder.text);
	reader.handleInput("\t");
	reader.handleInput("\r");
	expect(screen()).toContain("▾ RSVP Reminder");
	expect(screen()).toContain(reminder.text);
	conversation.update({
		status: "2 replies",
		messages: [{ author: "Reporter", text: "The earlier update." }, reminder],
	});
	expect(screen()).toContain("▾ RSVP Reminder");
	expect(screen()).toContain(reminder.text);
	reader.handleInput("\x1bOR");
	reader.handleInput("ticket closes");
	expect(screen()).toContain("1/1");
	reader.handleInput("\x1b");
	reader.handleInput("\r");
	const lines = screen().split("\n");
	expect(lines.join("\n")).not.toContain(reminder.text);
	const row = lines.findIndex(line => line.includes("▸ RSVP Reminder"));
	expect(row).toBeGreaterThan(0);
	const col = lines[row]!.indexOf("RSVP Reminder");
	const click = { button: 0, col, row, release: false, wheel: null, motion: false, leftClick: true };
	reader.routeMouse(click, row, col);
	reader.routeMouse({ ...click, leftClick: false, release: true }, row, col);
	expect(screen()).toContain(reminder.text);
	conversation.close();
});

test("preserves original separators when finding or copying wrapped replies", async () => {
	const { reader, copy } = setup(tmpdir());
	const body =
		"Contacted the account owner this morning.\nTracking ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.\n\nProceed now.";
	const conversation = reader.openConversation(
		"Case fixture",
		{ status: "1 reply", messages: [{ author: "Support", text: body }] },
		() => {},
	);
	const screen = () => reader.render(28, 22).map(Bun.stripANSI);
	const lines = screen();
	const first = lines.findIndex(line => line.includes("Contacted the account"));
	const last = lines.findIndex(line => line.includes("Proceed now."));
	expect(first).toBeGreaterThan(0);
	expect(last).toBeGreaterThan(first);
	expect(lines[last - 1]?.trim()).toBe("");
	expect(lines[first]).not.toContain("owner");
	reader.handleInput("\x1bOR");
	reader.handleInput("account owner");
	expect(screen().join("\n")).toContain("1/1");
	reader.handleInput("\x1b");
	reader.handleInput("\x1b[H");
	screen();
	const start = lines[first]!.indexOf("Contacted");
	const end = lines[last]!.indexOf("Proceed now.") + "Proceed now.".length - 1;
	const press = { button: 0, col: start, row: first, release: false, wheel: null, motion: false, leftClick: true };
	reader.routeMouse(press, first, start);
	reader.routeMouse({ ...press, col: end, row: last, release: true, leftClick: false }, last, end);
	await Bun.sleep(10);
	expect(copy).toEqual([body]);
	conversation.close();
});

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

test("reuses bound resource tabs and keeps incomplete report rows separate", () => {
	const { reader, frame, switchOwner } = setup("/unused", () => {
		throw new Error("A resource placeholder must not read artifacts");
	});
	const target = {
		kind: "resource" as const,
		context: "bound-context",
		tenant: "example-corp",
		resourceType: "/api/config/namespaces/{namespace}/origin_pools",
		resourceLabel: "Origin Pools",
		namespace: "example-a",
		name: "shared",
		report: "first",
		row: 0,
	};
	const tabs = () => Bun.stripANSI(frame(140)).split("\n")[0]!;
	const placeholder = "Resource details will appear here.";
	reader.openResource(target);
	expect(reader.focused).toBeTrue();
	expect(frame()).toContain(placeholder);
	reader.openResource({ ...target, report: "second", row: 4 });
	expect(tabs().match(/shared/g)).toHaveLength(1);
	reader.openResource({ ...target, namespace: "example-b" });
	expect(tabs()).toContain("shared · example-a");
	expect(tabs()).toContain("shared · example-b");
	reader.openResource(target);
	reader.action("app.artifacts.close");
	expect(tabs()).toContain("shared");
	expect(tabs()).not.toContain("example-a");
	reader.openResource({ ...target, namespace: undefined });
	reader.openResource({ ...target, namespace: undefined, report: "second" });
	expect(frame(88)).toContain(placeholder);
	reader.action("app.artifacts.close");
	reader.action("app.artifacts.close");
	expect(reader.available()).toBeTrue();
	expect(frame()).toContain(placeholder);
	reader.action("app.artifacts.hide");
	expect(reader.width(88)).toBe(0);
	reader.action("app.artifacts.focus");
	expect(reader.width(88)).toBe(88);
	switchOwner();
	expect(reader.available()).toBeFalse();
});

test.each([
	{
		resource: "App Settings",
		namespace: "test-app",
		kind: "app_setting",
		collection: "/api/config/namespaces/test-app/app_settings",
		choices: [
			[
				"route-eb8a297769ed6a77e0ff",
				"/web/workspaces/distributed-apps/namespaces/test-app/manage/ai_ml/app_settings",
				true,
			],
			[
				"route-decb55567bb856bfadc3",
				"/web/workspaces/multi-cloud-app-connect/namespaces/test-app/security/ai_ml/app_settings",
				true,
			],
		],
	},
	{
		resource: "Health Checks",
		namespace: "test-app",
		kind: "healthcheck",
		collection: "/api/config/namespaces/test-app/healthchecks",
		choices: [
			[
				"route-fb652c5f5e13499abd26",
				"/web/workspaces/distributed-apps/namespaces/test-app/manage/load_balancers/health_checks",
				true,
			],
			[
				"route-28e1cc917504f09e50e5",
				"/web/workspaces/multi-cloud-app-connect/namespaces/test-app/manage/load_balancers/health_checks",
				true,
			],
		],
	},
	{
		resource: "OpenAPI Files",
		namespace: "shared",
		kind: "openapi_file",
		collection: "/api/object_store/namespaces/shared/stored_objects/swagger",
		choices: [
			["route-2e8594439a5a24fd992e", "/web/workspaces/shared-configuration/manage/files/openapi", false],
			[
				"route-5f4ef209291f581a64d8",
				"/web/workspaces/web-app-and-api-protection/namespaces/test-app/manage/files/openapi",
				false,
				"test-app",
			],
			[
				"route-5f4ef209291f581a64d8",
				"/web/workspaces/web-app-and-api-protection/namespaces/other-app/manage/files/openapi",
				false,
				"other-app",
			],
			[
				"route-5f4ef209291f581a64d8",
				"/web/workspaces/shared-configuration/manage/files/openapi",
				false,
				"test-app",
				"all",
			],
		],
	},
	{
		resource: "App Firewall",
		namespace: "shared",
		kind: "app_firewall",
		collection: "/api/config/namespaces/shared/app_firewalls",
		choices: [
			["route-037bd9895bfae913c88e", "/web/workspaces/shared-configuration/security/app_firewall", false],
			["route-477c9838643e1320bf3a", "/web/workspaces/shared-configuration/security/app_firewall", false],
		],
	},
] as const)(
	"binds $resource sidebar destinations to restored cards",
	async ({ namespace, kind, collection, choices }) => {
		const name = "shared-inventory-object";
		const tenant = "example-corp";
		const base = "https://example-corp.console.ves.volterra.io";
		const scope = { namespace, tenant, tenantId: "tenant-id" };
		const reportRoutes = new Map<string, string>();
		const bind = (routeId: string, report: string, listNamespace: string = namespace, namespaceScope?: "all") => {
			reportRoutes.set(report, routeId);
			const route = consoleInventoryRoute(routeId)!;
			// A WAAP inventory can select a shared file inherited by the requested application namespace.
			const card: InventoryCard = {
				version: 1,
				id: report,
				scope: "bound-context",
				tenant,
				query: {
					...newConsoleInventoryQuery(route, listNamespace),
					columns: ["name"],
					...(namespaceScope && { namespaceScope }),
				},
				title: route.label,
				breadcrumbs: route.breadcrumbs.slice(),
				rows: [[name]],
				rowNamespaces: [namespace],
				matched: 1,
				examined: 1,
				unclassified: 0,
				incomplete: false,
			};
			const component = new InventoryCardComponent(JSON.parse(JSON.stringify(card)) as InventoryCard);
			component.render(120);
			const target = component.resourceLinks[0]!.target;
			expect(inventoryResourceMatchesRoute(route, target.route)).toBeTrue();
			if (kind === "openapi_file" && namespaceScope === "all") expect(target.collectionNamespace).toBeUndefined();
			expect(inventoryResourceMatchesRoute(route, undefined)).toBe(kind !== "app_setting");
			expect(inventoryResourceMatchesRoute(route, "wrong-route")).toBeFalse();
			return target;
		};
		const reads: string[] = [];
		const client = new XCSHApiClient({
			apiUrl: base,
			apiToken: "fixture",
			fetch: async (input, init) => {
				expect(init?.method).toBe("GET");
				const url = new URL(String(input));
				if (kind === "openapi_file" && url.pathname === collection) {
					expect(url.searchParams.get("name")).toBe(namespace + "/" + name);
					expect(url.searchParams.get("query_type")).toBe("EXACT_MATCH");
					return Response.json({
						items: [
							{
								name: namespace + "/" + name,
								tenant,
								versions: [
									{
										url: base + collection + "/" + name + "/v1",
										version: "v1",
										latest_version: true,
										creation_timestamp: "2026-12-20T00:00:00Z",
									},
								],
							},
						],
					});
				}
				if (
					(kind === "openapi_file" || kind === "app_firewall") &&
					(url.pathname === "/api/web/namespaces" ||
						/^\/api\/config\/namespaces\/shared\/(?:api_definitions|http_loadbalancers)$/.test(url.pathname))
				)
					return Response.json({ items: [] });
				expect(url.pathname).toBe(collection + "/" + name);
				return Response.json({ metadata: { name, namespace }, tenant, spec: {} });
			},
		});
		const owner = {};
		const reader = new ArtifactReader({
			scope: () => ({ owner, id: "fixture", cwd: "/unused" }),
			resourceScope: () => "bound-context",
			supportsResource: target => reportRoutes.has(target.report),
			readResource: async (target, signal) => {
				const routeId = reportRoutes.get(target.report)!;
				reads.push(routeId);
				return readInventoryResourceDocument(
					client,
					consoleInventoryRoute(routeId)!,
					target.name,
					scope,
					new Map(),
					() => {},
					signal,
					{ console: { base, mode: "direct", namespace }, collectionNamespace: target.collectionNamespace },
				);
			},
			terminalConsoleLinks: () => true,
			readArtifact: async () => undefined,
			openWeb: () => {},
			openDesktop: () => {},
			showImages: () => false,
			focus: value => {
				reader.focused = value;
			},
			copyOnRelease: false,
			copy: async () => ({ ok: true, delivery: "copied" }),
			requestRender: () => {},
		});
		const title = ([, destination, drawer]: readonly [string, string, boolean, string?, "all"?]) =>
			"\x1b]8;;" +
			base +
			destination +
			(drawer
				? "(overlay:object-editor;mode=view;name=" + name + ";namespace=" + namespace + ";objectType=" + kind + ")"
				: "") +
			"\x07";
		const frame = () => reader.render(reader.width(250), 22).join("\n");
		for (const [index, choice] of choices.entries()) {
			reader.openResource(bind(choice[0], "restored-" + index, choice[3], choice[4]));
			await Bun.sleep(0);
			expect(frame()).toContain(title(choice));
		}
		reader.openResource(bind(choices[0][0], "restored-repeat"));
		await Bun.sleep(0);
		expect(frame()).toContain(title(choices[0]));
		expect(reads).toEqual(choices.map(([id]) => id));
	},
);

test("pages hidden tabs and independently closes tabs and hides the reader from its header", () => {
	const { reader, frame } = setup("/unused");
	for (const name of ["one", "two", "three", "four", "five", "six"]) reader.openPreview(name, name, async () => name);

	const header = () => Bun.stripANSI(frame(114)).split("\n")[0]!;
	const mouse = (button: number, col: number, release = false) => {
		const event = parseSgrMouse(`\x1b[<${button};${col + 1};1${release ? "m" : "M"}`)!;
		reader.routeMouse(event, 0, col);
	};
	const column = (line: string, glyph: string, from = 0) => {
		const index = line.indexOf(glyph, from);
		expect(index, line).toBeGreaterThanOrEqual(0);
		return visibleWidth(line.slice(0, index));
	};
	const click = (col: number) => {
		mouse(0, col);
		mouse(0, col, true);
	};
	const lastPage = header();
	expect(lastPage).toContain("six");
	const previous = column(lastPage, "‹");
	mouse(0, previous);
	expect(header()).toBe(lastPage);
	mouse(32, previous + 1);
	mouse(32, previous);
	mouse(0, previous, true);
	expect(header()).toBe(lastPage);
	click(previous);
	const firstPage = header();
	expect(firstPage).toContain("four");
	expect(firstPage).not.toContain("six");
	click(column(firstPage, "›"));
	const page = header();
	expect(page).toContain("five");
	click(column(page, "×", page.indexOf("five")));
	expect(header()).not.toContain("five");
	expect(reader.available()).toBeTrue();
	click(column(header(), "»"));
	expect(reader.width(114)).toBe(0);
	expect(reader.focused).toBeFalse();
	reader.action("app.artifacts.focus");
	expect(header()).not.toContain("five");
	expect(header()).toContain("four");
	mouse(64, 0);
	expect(header()).toContain("three");
});

test("renders a live resource report as one document and dismisses it on a context change", async () => {
	let binding = "fixture-context";
	let reads = 0;
	let terminalConsoleLinks = false;
	const endpointUrl = "https://example.console.ves.volterra.io/web/endpoints(overlay:object-editor;name=endpoint)";
	const opened: string[] = [];
	const reviewed: string[] = [];
	const scopeOwner = {};
	const reader = new ArtifactReader({
		scope: () => ({ owner: scopeOwner, id: "fixture", cwd: tmpdir() }),
		resourceScope: () => binding,
		supportsResource: () => true,
		readResource: async () => {
			reads++;
			return {
				markdown: `## Child objects\n\n### Endpoints\n\n|  |  |\n| --- | --- |\n| Endpoint | [example-endpoint](<${endpointUrl}>) |\n| Port | 443 |\n| Algorithm | Round robin |\n\n| Clusters |\n| --- |\n| [unverified](https://example.org/unverified) |`,
				consoleLinks: new Set([endpointUrl]),
			};
		},
		readArtifact: async () => undefined,
		openWeb: url => reviewed.push(url),
		openConsole: url => opened.push(url),
		terminalConsoleLinks: () => terminalConsoleLinks,
		openDesktop: () => {},
		showImages: () => false,
		focus: value => {
			reader.focused = value;
		},
		copyOnRelease: false,
		copy: async () => ({ ok: true, delivery: "copied" }),
		requestRender: () => {},
	});
	const paint = (width: number) => Bun.stripANSI(reader.render(reader.width(width), 26).join("\n"));
	expect(reader.width(150)).toBe(0);
	const target = {
		kind: "resource" as const,
		context: binding,
		tenant: "example-tenant",
		namespace: "example-app",
		name: "example-pool",
		resourceType: "origin_pools",
		resourceLabel: "Origin Pools",
		report: "fixture",
		row: 0,
	};
	reader.openResource(target);
	await Bun.sleep(0);
	for (const width of [150, 88]) {
		const frame = paint(width);
		expect(frame).toContain("Child objects");
		expect(frame).toContain("Endpoints");
		expect(frame).toContain("Clusters");
		expect(frame).toContain("443");
		expect(frame).toContain("Round robin");
		expect(frame).toMatch(/┌[─┬]+┐ *\n│ Endpoint /u);
		expect(frame).toMatch(/┌─+┐ *\n│ Clusters /u);
	}
	const position = (label: string) => {
		const lines = paint(150).split("\n");
		const row = lines.findIndex(line => line.includes(label));
		expect(row).toBeGreaterThan(0);
		const line = lines[row]!;
		const col = visibleWidth(line.slice(0, line.indexOf(label)));
		return { row, col };
	};
	const { row, col } = position("example-endpoint");
	const render = () => reader.render(reader.width(150), 26).join("\n");
	const beforeHover = render();
	reader.routeMouse(parseSgrMouse(`\x1b[<35;${col + 1};${row + 1}M`)!, row, col);
	const hovered = render();
	expect(hovered).not.toBe(beforeHover);
	expect(Bun.stripANSI(hovered)).toBe(Bun.stripANSI(beforeHover));

	const click = (label: string) => {
		const { row, col } = position(label);
		for (const suffix of ["M", "m"])
			reader.routeMouse(parseSgrMouse(`\x1b[<0;${col + 1};${row + 1}${suffix}`)!, row, col);
	};
	click("example-endpoint");
	click("unverified");
	expect(opened).toEqual([endpointUrl]);
	reader.handleInput("\t");
	expect(paint(150)).not.toContain("https://example.console.ves.volterra.io");
	reader.handleInput("\r");
	reader.handleInput("\t");
	reader.handleInput("\r");
	expect(opened).toEqual([endpointUrl, endpointUrl, endpointUrl]);
	expect(reviewed).toEqual([]);
	reader.openResource(target);
	expect(reads).toBe(1);
	binding = "other-context";
	expect(reader.open(endpointUrl, target)).toBeFalse();
	expect(opened).toHaveLength(3);
	expect(reader.width(150)).toBe(0);
	expect(reader.available()).toBeFalse();

	terminalConsoleLinks = true;
	reader.openResource({ ...target, context: binding });
	await Bun.sleep(0);
	const terminalFrame = render();
	expect(terminalFrame).toContain(`\x1b]8;;${endpointUrl}\x07`);
	expect(terminalFrame).not.toContain("\x1b]8;;https://example.org/unverified");
	expect(Bun.stripANSI(terminalFrame)).not.toContain(endpointUrl);
	click("example-endpoint");
	reader.handleInput("\t");
	reader.handleInput("\r");
	expect(opened).toHaveLength(3);
});
test("renders Local Status immediately in the health check resource tab", async () => {
	const owner = {};
	const resources: string[] = [];
	const reader = new ArtifactReader({
		scope: () => ({ owner, id: "fixture", cwd: tmpdir() }),
		resourceScope: () => "fixture",
		supportsResource: () => true,
		readArtifact: async () => undefined,
		readResource: async target => {
			resources.push(target.name);
			return { markdown: "## demo/ready\n\n### Local Status\n\nValidation Success" };
		},
		openWeb: () => {
			throw new Error("Local Status is part of the resource document");
		},
		openDesktop: () => {},
		showImages: () => false,
		focus: focused => {
			reader.focused = focused;
		},
		copyOnRelease: false,
		copy: async () => ({ ok: false, error: "fixture" }),
		requestRender: () => {},
	});
	reader.openResource({
		kind: "resource",
		name: "ready",
		resourceType: "healthchecks",
		context: "fixture",
		resourceLabel: "Health Checks",
		report: "fixture",
		row: 0,
	});
	await Bun.sleep(0);
	const frame = () => Bun.stripANSI(reader.render(reader.width(150), 20).join("\n"));
	expect(resources).toEqual(["ready"]);
	expect(frame()).toContain("Local Status");
	expect(frame()).toContain("Validation Success");
	expect(frame()).not.toMatch(/Show Local Status|Change site/);
});

test("adds a Summary to the resource report, preserves the reading position, and cancels on close", async () => {
	const owner = {};
	let resourceScope = "fixture";
	let pending = Promise.withResolvers<string>();
	let analysisSignal: AbortSignal | undefined;
	const reader = new ArtifactReader({
		scope: () => ({ owner, id: "fixture", cwd: tmpdir() }),
		resourceScope: () => resourceScope,
		supportsResource: () => true,
		readArtifact: async () => undefined,
		readResource: async () => ({
			markdown:
				"## demo/ready\n\n### Local Status\n\nValidation Success\n\n" +
				"Fixture condition\n\n".repeat(24) +
				"Last site condition",
			analyze: signal => {
				analysisSignal = signal;
				return pending.promise;
			},
		}),
		openWeb: () => {},
		openDesktop: () => {},
		showImages: () => false,
		focus: focused => {
			reader.focused = focused;
		},
		copyOnRelease: false,
		copy: async () => ({ ok: false, error: "fixture" }),
		requestRender: () => {},
	});
	const target = {
		kind: "resource",
		name: "ready",
		resourceType: "healthchecks",
		namespace: "demo",
		context: "fixture",
		tenant: "demo-tenant",
		resourceLabel: "Health Checks",
		report: "fixture",
		row: 0,
	} as const;
	const frame = () => Bun.stripANSI(reader.render(reader.width(180), 20).join("\n"));
	reader.openResource(target);
	await Bun.sleep(0);
	expect(analysisSignal).toBeDefined();
	const loading = frame();
	expect(loading.split("\n")[0]).not.toContain("Summary");
	expect(loading).toContain("Summary");
	expect(loading).toContain("Generating summary");
	expect(loading).toContain("Validation Success");
	reader.handleInput("\x1b[F");
	const end = frame();
	expect(end).toContain("Last site condition");
	pending.resolve("45 reporting sites passed.\n\nThe Local Status coverage is partial.");
	await Bun.sleep(0);
	expect(frame()).toBe(end);
	reader.handleInput("\x1b[H");
	const complete = frame();
	expect(complete).toContain("45 reporting sites passed.");
	expect(complete).toContain("Validation Success");

	reader.action("app.artifacts.close");
	pending = Promise.withResolvers<string>();
	reader.openResource(target);
	await Bun.sleep(0);
	pending.reject(new Error("Analysis failed"));
	await Bun.sleep(0);
	expect(frame()).toContain("Summary is unavailable");
	expect(frame()).toContain("Validation Success");

	reader.action("app.artifacts.close");
	pending = Promise.withResolvers<string>();
	reader.openResource(target);
	await Bun.sleep(0);
	reader.action("app.artifacts.close");
	expect(analysisSignal?.aborted).toBe(true);
	pending.resolve("Late analysis result");
	await Bun.sleep(0);
	expect(reader.available()).toBe(false);

	pending = Promise.withResolvers<string>();
	reader.openResource(target);
	await Bun.sleep(0);
	expect(analysisSignal?.aborted).toBe(false);
	resourceScope = "next-context";
	expect(reader.available()).toBe(false);
	expect(analysisSignal?.aborted).toBe(true);
	pending.resolve("Previous context analysis");
	await Bun.sleep(0);
	expect(frame()).not.toContain("Previous context analysis");
});
