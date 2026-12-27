import { expect, test } from "bun:test";
import { launchConsoleBrowser } from "../src/services/chrome-console/browser";
import { startConsoleProxy } from "../src/services/chrome-console/proxy";
import { visitSurveyPage } from "../src/services/chrome-console/survey-browser";
import { SurveyCatalog } from "../src/services/chrome-console/survey-queue";

const home = "/web/home";
const workspace = "/web/workspaces/fixture";
const bootstrap = "/web/workspaces/bootstrap";
const catalog = new SurveyCatalog({ routes: [], controls: [{ type: "tile", label: "Fixture workspace" }] });

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"discovers pagination and selected same-page controls without activating a write control",
	async () => {
		const controller = new AbortController();
		const forwarded: string[] = [];
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal: controller.signal,
			readOnly: true,
			fetch: (async (url, init) => {
				forwarded.push(init?.method ?? "");
				const path = new URL(String(url)).pathname;
				if (path === workspace) return new Response(null, { status: 302, headers: { location: home } });
				if (path === bootstrap)
					return new Response(
						'<script>fetch("/api/web/namespaces/system/catalogs", { method: "PUT" })' +
							'.then(() => history.replaceState(null, "", "/"));</script>',
						{ headers: { "content-type": "text/html" } },
					);
				if (path !== home) return new Response(null, { status: 404 });
				return new Response(
					'<main><h1>Workspace portal</h1><p>Your workspaces</p><p>Fixture workspace</p><div role="tablist"><button role="tab" aria-controls="items" aria-selected="false">Items</button>' +
						'<button role="tab" aria-selected="false">Create item</button></div><section id="items" hidden>' +
						"<table><thead><tr><th>Name</th></tr></thead><tbody><tr><td>First row</td></tr></tbody></table>" +
						'<nav aria-label="Pagination"><button aria-label="Next page">Next</button></nav></section></main>' +
						'<script>const [items, create, more] = document.querySelectorAll("button");' +
						'const panel = document.querySelector("section");' +
						'items.onclick = () => { items.setAttribute("aria-selected", "true"); panel.hidden = false; };' +
						'create.onclick = () => fetch("/api/config/namespaces", { method: "POST" });' +
						'more.onclick = () => { more.disabled = true; panel.insertAdjacentHTML("beforeend",' +
						JSON.stringify(`<a href="${workspace}">Fixture workspace</a>`) +
						"); };</script>",
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = (path: string) =>
					visitSurveyPage({
						page: browser.page,
						origin: proxy.origin,
						prefix: "",
						path,
						template: path,
						catalog,
						expected: [],
						signal: controller.signal,
					});
				const result = await visit(home);
				expect(result.result.outcome).toBe("page-rendered");
				expect(result.structure[0]?.homeWorkspaceSection).toEqual(["Fixture workspace"]);
				expect(result.discovered).toContainEqual({ template: workspace, path: workspace });
				expect(result.controls).toContainEqual(
					expect.objectContaining({ role: "tab", label: "Items", selected: true }),
				);
				expect(result.controls.some(control => control.label === "Create item" && control.selected)).toBeFalse();
				expect(forwarded.length).toBeGreaterThan(0);
				expect(new Set(forwarded)).toEqual(new Set(["GET"]));
				expect(result.requests.some(request => request.method === "POST")).toBeFalse();
				expect((await visit(workspace)).result).toEqual({ outcome: "redirect", landing: home });
				const blocked = await visit(bootstrap);
				expect(blocked.result.outcome).toBe("policy-blocked");
				expect(blocked.landingScope).toBe("local-outside-scope");
				expect(blocked.requests).toContainEqual(expect.objectContaining({ method: "PUT", status: 405 }));
				expect(new Set(forwarded)).toEqual(new Set(["GET"]));
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	30_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"verifies a read-only drawer with visible identity and the exact documented object read",
	async () => {
		const controller = new AbortController();
		const list = "/web/workspaces/example/namespaces/default/origin-pools";
		const template = `${list}(overlay:object-editor;mode=view;name={name};namespace=default;objectType=origin_pool)`;
		const plans = new SurveyCatalog({
			routes: [{ template, labels: [], kinds: ["origin_pool"], object_view: true }],
			controls: [],
		});
		const plan = plans.plan({ template }, "default", { origin_pool: { name: "sample", namespace: "default" } })!;
		let wrong = false;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal: controller.signal,
			readOnly: true,
			fetch: (async url => {
				const path = new URL(String(url)).pathname;
				if (path.startsWith("/api/config/")) return Response.json({});
				if (path !== list) return new Response(null, { status: 404 });
				const subjectUrl = `/api/config/namespaces/default/origin_pools/${wrong ? "other" : "sample"}`;
				return new Response(
					'<vs-stellar-object-editor-overlay></vs-stellar-object-editor-overlay><section role="dialog"><span>View</span><span>Form</span>' +
						'<span>JSON</span><input readonly value="sample"></section>' +
						"<script>fetch(" +
						JSON.stringify(subjectUrl) +
						")</script>",
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = () =>
					visitSurveyPage({
						...plan,
						page: browser.page,
						origin: proxy.origin,
						prefix: "",
						template,
						catalog: plans,
						expected: [],
						signal: controller.signal,
						discover: false,
					});
				const confirmed = await visit();
				expect(confirmed.exactObjectRead).toBe(true);
				expect(confirmed.result.outcome).toBe("subject-verified");
				wrong = true;
				await browser.page.goto("about:blank");
				const other = await visit();
				expect(other.exactObjectRead).toBe(false);
				expect(other.result.outcome).toBe("subject-unconfirmed");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	30_000,
);
