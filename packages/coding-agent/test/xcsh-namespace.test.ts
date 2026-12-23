import { afterEach, beforeAll, describe, expect, it, mock, spyOn } from "bun:test";
import type { Component } from "@f5-sales-demo/pi-tui";
import { KeybindingsManager } from "../src/config/keybindings";
import { NamespacePicker } from "../src/modes/components/namespace-picker";
import { NamespaceController, namespaceGuidance } from "../src/modes/controllers/namespace-controller";
import { initTheme } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import { type FetchFn, XCSHApiClient } from "../src/services/xcsh-api-client";
import { ContextService } from "../src/services/xcsh-context";
import {
	namespaceWritePayload,
	parseNamespaceCommand,
	parseNamespaceInventory,
	parseNamespaceObject,
} from "../src/services/xcsh-namespace";

const binding = {
	projectRoot: "/project",
	profileId: "profile",
	origin: "https://demo.example.test",
	tenant: { kind: "operating" as const },
};

beforeAll(async () => {
	await initTheme();
	KeybindingsManager.create();
});
afterEach(() => {
	mock.restore();
	ContextService._resetForTest();
});

function fixture(
	response: FetchFn,
	closeUnresolved = false,
	options: { initial?: string; afterCreate?: string[]; beforeConfirm?: () => void } = {},
) {
	const client = new XCSHApiClient({
		apiUrl: binding.origin,
		apiToken: "fixture",
		fetch: response,
	});
	const service = ContextService.init("/unused");
	let generation = 1;
	let active = options.initial ?? "default";
	spyOn(service, "getStatus").mockImplementation(() => ({
		activeContextBinding: binding,
		activationGeneration: generation,
		activeContextName: binding.profileId,
		activeContextUrl: binding.origin,
		activeContextTenant: "demo",
		activeContextNamespace: active,
		credentialSource: "context",
		isConfigured: true,
		authStatus: "connected",
	}));
	spyOn(service, "getActiveApiClient").mockReturnValue(client);
	const journal = mock(async () => {});
	const flush = mock(async () => {});
	const status = mock();
	const errors = mock();
	const selected = spyOn(service, "setNamespace").mockImplementation(name => {
		active = name;
	});
	const reviewFrames: string[] = [];
	const ctx = {
		sessionManager: { getSessionId: () => "session", ensureOnDisk: journal, flush },
		showStatus: status,
		showError: errors,
		ui: { requestRender() {} },
		showHookCustom(
			factory: (ui: unknown, theme: unknown, keys: unknown, done: (result: unknown) => void) => Component,
		) {
			return new Promise(resolve => {
				const component = factory({ terminal: { rows: 30 }, requestRender() {} }, undefined, undefined, resolve);
				const frame = component
					.render(100)
					.map(line => Bun.stripANSI(line))
					.join("\n");
				reviewFrames.push(frame);
				if (frame.includes("Keep current namespace") && options.afterCreate) {
					for (const key of options.afterCreate) component.handleInput?.(key);
					return;
				}
				options.beforeConfirm?.();
				component.handleInput?.("\x1b[B");
				component.handleInput?.("\r");
				if (closeUnresolved) {
					const waitForFailure = async () => {
						for (let attempt = 0; attempt < 50; attempt++) {
							await Bun.sleep(2);
							const view = component
								.render(100)
								.map(line => Bun.stripANSI(line))
								.join("\n");
							if (
								view.includes("Close unresolved result") ||
								view.includes("proposal changed") ||
								view.includes("The active tenant or session changed.")
							) {
								reviewFrames.push(view);
								component.handleInput?.("\x1b");
								return;
							}
						}
						resolve("unresolved");
					};
					void waitForFailure();
				}
			});
		},
	} as unknown as InteractiveModeContext;
	return {
		controller: NamespaceController.for(ctx),
		journal,
		flush,
		status,
		errors,
		selected,
		reviewFrames,
		switchTenant: () => {
			generation++;
		},
	};
}

function object(name: string, description: string) {
	return {
		metadata: { name, description, labels: { tier: "test" }, disable: false, namespace: "system" },
		system_metadata: { tenant: "demo-id", uid: "object-id" },
		resource_version: "version-1",
		spec: { ecosystem: "fixture" },
	};
}

describe("namespace commands and inventory", () => {
	it("supports verb collisions, quoted descriptions, and explicit clearing", () => {
		expect(parseNamespaceCommand("use list")).toEqual({ verb: "use", name: "list" });
		expect(parseNamespaceCommand("app-")).toEqual({ verb: "use", name: "app-" });
		expect(parseNamespaceCommand("use app-")).toEqual({ verb: "use", name: "app-" });
		expect(() => parseNamespaceCommand("delete app-")).toThrow("Usage");
		expect(parseNamespaceCommand("create demo --description 'hello world'")).toEqual({
			verb: "create",
			name: "demo",
			description: "hello world",
		});
		expect(parseNamespaceCommand('update demo --description ""')).toEqual({
			verb: "update",
			name: "demo",
			description: "",
		});
		expect(() => parseNamespaceCommand("update demo --description")).toThrow("Usage");
		expect(() => parseNamespaceCommand("use ../default")).toThrow("Usage");
	});

	it("distinguishes complete inventory from partial, malformed, and wrong-tenant results", () => {
		const row = { name: "app", tenant: "id" };
		expect(parseNamespaceInventory({ items: [] }, "id")).toEqual({ names: [], tenantId: "id" });
		expect(parseNamespaceInventory({ items: [row], errors: [] }, "id")?.names).toEqual(["app"]);
		expect(parseNamespaceInventory({ items: [row], errors: [{}] })).toBeUndefined();
		expect(parseNamespaceInventory({ items: [row], next_page: "more" })).toBeUndefined();
		expect(parseNamespaceInventory({ items: [row], total_count: 2 })).toBeUndefined();
		expect(parseNamespaceInventory({ items: [row, null] })).toBeUndefined();
		expect(parseNamespaceInventory({ items: [row] }, "wrong-id")).toBeUndefined();
		expect(namespaceGuidance({ names: ["default", "shared"] }, "default")).toBe("create");
		expect(namespaceGuidance({ names: ["app"] }, "missing")).toBe("select");
		expect(namespaceGuidance({ names: ["app"] }, "app")).toBeUndefined();
		expect(namespaceGuidance(undefined, "app")).toBe("retry");
	});

	it("uses writable fields and the concurrency token for replace", () => {
		const current = parseNamespaceObject(object("app", "before"), "app", "demo-id");
		expect(namespaceWritePayload({ verb: "update", name: "app", description: "" }, current)).toEqual({
			metadata: { name: "app", description: "", labels: { tier: "test" }, disable: false, namespace: "system" },
			spec: { ecosystem: "fixture" },
			resource_version: "version-1",
		});
		expect(parseNamespaceObject(object("app", "before"), "app", "wrong-id")).toBeUndefined();
	});

	it("completes verbs and live names in context and discards a stale response", async () => {
		const pending = Promise.withResolvers<Response>();
		const old = fixture((() => pending.promise) as FetchFn);
		const completion = old.controller.complete("");
		old.switchTenant();
		pending.resolve(Response.json({ items: [{ name: "stale" }] }));
		expect(await completion).toBeNull();

		const current = fixture((async () => Response.json({ items: [{ name: "app" }, { name: "list" }] })) as FetchFn);
		expect((await current.controller.complete(""))?.map(item => item.value)).toContain("use list");
		expect((await current.controller.complete("get a"))?.map(item => item.value)).toEqual(["get app"]);
		expect((await current.controller.complete("delete "))?.map(item => item.value)).toEqual([
			"delete app",
			"delete list",
		]);
		expect((await current.controller.complete("use d"))?.map(item => item.value)).toEqual(["use default"]);
	});

	it("labels current and built-in names, clears search before closing with Escape", () => {
		const done = mock();
		const picker = new NamespacePicker(
			() => ["app", "default", "shared"],
			"default",
			() => {},
			done,
			() => 24,
		);
		const render = () =>
			picker
				.render(80)
				.map(line => Bun.stripANSI(line))
				.join("\n");
		picker.handleInput("\x1b[B");
		expect(render()).toContain("default · Current · Built-in");
		picker.handleInput("app");
		expect(render()).toContain("app");
		expect(render()).not.toContain("shared");
		picker.handleInput("\x1b");
		expect(done).not.toHaveBeenCalled();
		picker.handleInput("\x1b[B");
		expect(render()).toContain("shared · Built-in");
		picker.handleInput("\x1b");
		expect(done).toHaveBeenCalledTimes(1);
	});
});

describe("verified namespace selection", () => {
	it("keeps the picker open while loading and when the query has no matches", () => {
		let inventory: string[] | null | undefined;
		const done = mock();
		const refresh = mock(() => {
			inventory = undefined;
		});
		const picker = new NamespacePicker(
			() => inventory,
			"default",
			refresh,
			done,
			() => 24,
			"app-",
		);
		const screen = () => Bun.stripANSI(picker.render(100).join("\n"));

		expect(screen()).toContain("Loading namespaces");
		picker.handleInput("\r");
		expect(done).not.toHaveBeenCalled();
		inventory = ["default"];
		expect(screen()).toContain("No matching namespaces");
		picker.handleInput("\r");
		expect(done).not.toHaveBeenCalled();
		picker.handleInput("\x1b[B");
		picker.handleInput("\r");
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(screen()).toContain("Search namespaces: app-");
		inventory = ["app-one", "app-two"];
		picker.handleInput("\x1b[B");
		picker.handleInput("o");
		picker.handleInput("\r");
		expect(done).toHaveBeenLastCalledWith({ name: "app-one" });
	});

	it.each([403, 503, 404])("uses exact readback and leaves scope unchanged on HTTP %i", async status => {
		const reads = mock(async input =>
			String(input).endsWith("/namespaces")
				? Response.json({ items: [{ name: "app" }], next_page: "more" })
				: new Response(null, { status }),
		);
		const h = fixture(reads);
		await h.controller.handle("use app");
		expect(reads).toHaveBeenCalledTimes(2);
		expect(h.selected).not.toHaveBeenCalled();
		expect(h.journal).not.toHaveBeenCalled();
		expect(h.errors).toHaveBeenCalledWith(expect.stringContaining("refresh the namespace list"));
	});

	it("rejects a different exact object and discards readback across tenant changes", async () => {
		const started = Promise.withResolvers<void>();
		const readback = Promise.withResolvers<Response>();
		const h = fixture(async input => {
			if (String(input).endsWith("/namespaces")) return new Response(null, { status: 403 });
			if (String(input).endsWith("/wrong")) return Response.json(object("different", ""));
			started.resolve();
			return readback.promise;
		});
		await h.controller.handle("wrong");
		expect(h.errors).toHaveBeenLastCalledWith(expect.stringContaining("Could not verify namespace wrong"));
		const selection = h.controller.handle("use app");
		await started.promise;
		h.switchTenant();
		readback.resolve(Response.json(object("app", "")));
		await selection;
		expect(h.selected).not.toHaveBeenCalled();
		expect(h.journal).not.toHaveBeenCalled();
		expect(h.errors).toHaveBeenLastCalledWith(expect.stringContaining("active tenant or session changed"));
	});

	it("reports a journal failure after committing an exact verified change once", async () => {
		const reads = mock(async () => Response.json({ items: [{ name: "app" }] }));
		const h = fixture(reads);
		h.flush.mockRejectedValueOnce(new Error("Synthetic journal error"));
		await h.controller.handle("app");
		await h.controller.handle("use app");
		expect(reads).toHaveBeenCalledTimes(2);
		expect(h.selected).toHaveBeenCalledTimes(1);
		expect(h.selected).toHaveBeenCalledWith("app");
		expect(h.journal).toHaveBeenCalledTimes(1);
		expect(h.errors).toHaveBeenCalledWith("Selected app, but could not save the session journal.");
	});
});

describe("reviewed namespace changes", () => {
	it.each(
		["default", "missing", "existing"].flatMap(initial =>
			[
				{ choice: "keep", keys: ["\r"] },
				{ choice: "escape", keys: ["\x1b"] },
				{ choice: "use", keys: ["\x1b[B", "\r"] },
			].map(choice => ({ initial, ...choice })),
		),
	)("offers $choice after verified creation from $initial", async ({ initial, choice, keys }) => {
		let created = false;
		let writes = 0;
		const h = fixture(
			async (input, init) => {
				if (init?.method === "POST") {
					created = true;
					writes++;
					return Response.json({});
				}
				if (String(input).endsWith("/namespaces")) {
					return Response.json({
						items: ["default", "existing", ...(created ? ["app"] : [])].map(name => ({
							name,
							tenant: "demo-id",
						})),
					});
				}
				return created ? Response.json(object("app", "")) : new Response(null, { status: 404 });
			},
			false,
			{ initial, afterCreate: keys },
		);
		await h.controller.handle("create app");
		expect(writes).toBe(1);
		expect(h.reviewFrames.at(-1)).toContain("Keep current namespace");
		expect(h.reviewFrames.at(-1)).toContain("Use namespace");
		expect((await h.controller.complete("use a"))?.map(item => item.value)).toEqual(["use app"]);
		expect(h.journal).toHaveBeenCalledTimes(choice === "use" ? 1 : 0);
		expect(h.controller.guidance).toBe(choice === "use" || initial === "existing" ? undefined : "select");
	});

	it("rejects confirmation after the tenant changes while review is open", async () => {
		const reads = mock(async (input, init?: RequestInit) => {
			expect(init?.method).toBe("GET");
			return String(input).endsWith("/namespaces")
				? Response.json({ items: [{ name: "app", tenant: "demo-id" }] })
				: Response.json(object("app", "Original"));
		});
		const h = fixture(reads, true, { beforeConfirm: () => h.switchTenant() });
		await h.controller.handle("delete app");
		expect(reads).toHaveBeenCalledTimes(2);
		expect(h.reviewFrames.at(-1)).toContain("The active tenant or session changed.");
		expect(h.journal).not.toHaveBeenCalled();
	});

	it("creates, selects, replaces, and cascade-deletes, with a verified default fallback", async () => {
		let current: ReturnType<typeof object> | undefined;
		let deleteReadsUntilAbsent: number | undefined;
		const writes: Array<{ method?: string; path: string; body: unknown }> = [];
		const h = fixture((async (url: string, init?: RequestInit) => {
			const path = new URL(url).pathname;
			expect(new Headers(init?.headers).get("Authorization")).toBe("APIToken fixture");
			expect(init?.redirect).toBe("error");
			if (init?.method === "GET") {
				if (path === "/api/web/namespaces") {
					if (deleteReadsUntilAbsent !== undefined && --deleteReadsUntilAbsent === 0) current = undefined;
					return Response.json({
						items: [
							{ name: "default", tenant: "demo-id" },
							...(current ? [{ name: "app", tenant: "demo-id" }] : []),
						],
					});
				}
				return current ? Response.json(current) : new Response(null, { status: 404 });
			}
			const body = JSON.parse(String(init?.body));
			writes.push({ method: init?.method, path, body });
			if (path.endsWith("/cascade_delete")) deleteReadsUntilAbsent = 2;
			else current = object("app", body.metadata.description);
			return Response.json({});
		}) as FetchFn);
		await h.controller.handle('create app --description "Initial"');
		expect(h.selected).toHaveBeenCalledWith("app");
		await h.controller.handle('update app --description ""');
		expect(writes[1]).toMatchObject({
			method: "PUT",
			path: "/api/web/namespaces/app",
			body: { metadata: { description: "", labels: { tier: "test" } }, resource_version: "version-1" },
		});
		await h.controller.handle("delete app");
		expect(writes[2]).toEqual({
			method: "POST",
			path: "/api/web/namespaces/app/cascade_delete",
			body: { name: "app" },
		});
		expect(h.reviewFrames.join("\n")).toContain("Cascade deletion permanently removes");
		expect(h.selected).toHaveBeenLastCalledWith("default");
		expect(h.journal).toHaveBeenCalledTimes(2);
		expect(h.status).toHaveBeenLastCalledWith(expect.stringContaining("Run /namespace to choose a replacement"), {
			dim: false,
		});
		await h.controller.handle("delete system");
		expect(writes).toHaveLength(3);
		expect(h.errors).toHaveBeenCalledWith(expect.stringContaining("built-in namespace"));
	});

	it("reports a denied replace and its verification before allowing another approval", async () => {
		let writes = 0;
		const h = fixture(async (input, init) => {
			if (init?.method === "PUT") {
				writes++;
				return new Response(null, { status: 403 });
			}
			return String(input).endsWith("/namespaces")
				? Response.json({ items: [{ name: "app", tenant: "demo-id" }] })
				: Response.json(object("app", "Original"));
		}, true);
		await h.controller.handle("update app --description Changed");
		expect(writes).toBe(1);
		expect(h.reviewFrames.at(-1)).toContain("Write returned HTTP 403");
		expect(h.reviewFrames.at(-1)).toContain("A fresh read found the namespace");
		expect(h.selected).not.toHaveBeenCalled();
	});

	it("requires a new review when the namespace was replaced after display", async () => {
		let objectReads = 0;
		const h = fixture(async (input, init) => {
			expect(init?.method).toBe("GET");
			if (String(input).endsWith("/namespaces"))
				return Response.json({ items: [{ name: "app", tenant: "demo-id" }] });
			return Response.json({ ...object("app", "Original"), resource_version: String(++objectReads) });
		}, true);
		await h.controller.handle("delete app");
		expect(objectReads).toBe(2);
		expect(h.reviewFrames.at(-1)).toContain("The proposal changed");
	});
});
