import { expect, test } from "bun:test";
import { auditLogQueryPaths } from "../src/services/chrome-console/audit-survey";
import {
	BILLING_USAGE_DETAIL,
	BILLING_USAGE_DETAILS,
	BILLING_USAGE_SUMMARY_READ,
} from "../src/services/chrome-console/billing-usage-survey";
import { launchConsoleBrowser } from "../src/services/chrome-console/browser";
import { startConsoleProxy } from "../src/services/chrome-console/proxy";
import {
	ACCESS_LOG_REPORT,
	AUDIT_LOGS,
	accessLogQueryPaths,
	surveyFilter,
	surveyFilterValue,
} from "../src/services/chrome-console/routes";
import {
	maxSurveyPages,
	retryableSurveyStreamFailure,
	type SurveyProgress,
	visitSurveyPage,
} from "../src/services/chrome-console/survey-browser";
import {
	NAMESPACE_DETAIL_TEMPLATE,
	SUPPORT_DETAIL_TEMPLATE,
} from "../src/services/chrome-console/survey-object-bindings";
import { SurveyCatalog, surveyAttempts } from "../src/services/chrome-console/survey-queue";
import { surveyResponseLimit } from "../src/services/chrome-console/survey-response";
import { createSurveySession } from "../src/services/chrome-console/survey-session";
import {
	TRANSIT_USAGE,
	TRANSIT_USAGE_LANDING,
	transitUsageReadPaths,
} from "../src/services/chrome-console/transit-usage-survey";

test("retries a settled first visit when only the response stream failed", async () => {
	const settled = {
		result: { outcome: "page-rendered" },
		coverage: { interactions: "complete", responses: "gap" },
		readiness: [
			{ action: "navigation", signal: "destination-marker", elapsedMs: 10, settled: true, pendingRequests: [] },
		],
		responses: [
			{ action: "navigation", category: "web", outcome: "inspected" },
			{ action: "navigation", category: "api", outcome: "stream-failed" },
		],
	} satisfies Parameters<typeof retryableSurveyStreamFailure>[0];

	const attempts: number[] = [];
	const recovered = await surveyAttempts(
		async attempt => {
			attempts.push(attempt);
			return attempt === 0
				? settled
				: {
						...settled,
						coverage: { interactions: "complete" as const, responses: "complete" as const },
						responses: [{ action: "navigation", category: "api", outcome: "inspected" as const }],
					};
		},
		new AbortController().signal,
		{ retryTransport: receipt => retryableSurveyStreamFailure(receipt) },
	);
	expect(attempts).toEqual([0, 1]);
	expect(recovered.coverage.responses).toBe("complete");

	expect(
		retryableSurveyStreamFailure({
			...settled,
			coverage: { ...settled.coverage, interactions: "pending" },
		}),
	).toBe(false);
	expect(
		retryableSurveyStreamFailure({
			...settled,
			readiness: settled.readiness.map(step => ({ ...step, settled: false })),
		}),
	).toBe(false);
	expect(
		retryableSurveyStreamFailure({
			...settled,
			responses: [...settled.responses, { action: "navigation", category: "api", outcome: "parse-failed" }],
		}),
	).toBe(false);
});

const home = "/web/home";
const workspace = "/web/workspaces/fixture";
const late = "/web/workspaces/late-json";
const alerts = "/web/workspaces/fixture/namespaces/default/notifications/alerts";
const unconfirmed = "/web/workspaces/unconfirmed";
const denied = "/web/workspaces/denied";
const vanished = "/web/workspaces/vanished";
const flyout = "/web/workspaces/flyout";
const bootstrap = "/web/workspaces/bootstrap";
const parameterized = "/web/workspaces/fixture/namespaces/{ns}/some_items";
const concrete = parameterized.replace("{ns}", "default");
const catalog = new SurveyCatalog({
	routes: [
		{ template: concrete, labels: [], kinds: [] },
		{ template: parameterized, labels: ["Some Items"], kinds: [] },
	],
	controls: [{ type: "tile", label: "Fixture workspace" }],
});

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each([
	["", true],
	["/managed_tenant/fixture", true],
	["", false],
	["/managed_tenant/fixture", false],
] as const)(
	"reopens the same view in a fresh browser after an upstream bootstrap 401 (%s, recovers %s)",
	async (prefix, recovers) => {
		const controller = new AbortController();
		const path = "/web/workspaces/example/overview";
		const inventory = prefix + "/api/config/namespaces/default/application_inventory";
		const catalog = new SurveyCatalog({
			routes: [{ template: path, labels: ["Verified Overview"], kinds: [] }],
			controls: [],
		});
		const visits: string[] = [];
		let opens = 0;
		let closes = 0;
		let reopen = false;
		const session = createSurveySession(
			async () => {
				const failure = ++opens === 1 || !recovers;
				const proxy = await startConsoleProxy({
					upstream: "https://fixture.example.test",
					prefix,
					token: "fixture",
					mode: "survey",
					signal: controller.signal,
					fetch: (async input => {
						const route = new URL(String(input)).pathname;
						if (route === inventory)
							return failure ? new Response(null, { status: 401 }) : Response.json({ items: [] });
						if (route !== prefix + path) return new Response(null, { status: 404 });
						visits.push(route);
						return new Response(
							`<main id="overview"></main><script>
							fetch(${JSON.stringify(inventory)}).then(reply => {
								if (!reply.ok) history.replaceState(null, "", ${JSON.stringify(prefix + "/")});
								else document.querySelector("#overview").innerHTML = "<h1>Verified Overview</h1>";
							});
							</script>`,
							{ headers: { "content-type": "text/html" } },
						);
					}) as typeof fetch,
				});
				try {
					const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
					return {
						proxy,
						browser,
						async close() {
							closes++;
							await browser.close();
							proxy.close();
						},
					};
				} catch (error) {
					proxy.close();
					throw error;
				}
			},
			controller.signal,
			async () => {},
		);
		try {
			const result = await surveyAttempts(
				async () => {
					if (reopen) await session.close();
					const receipt = await session.use(({ browser, proxy }) =>
						visitSurveyPage({
							page: browser.page,
							proxy,
							prefix,
							path,
							template: path,
							catalog,
							mode: prefix ? "managed_support" : "direct",
							signal: controller.signal,
							discover: false,
							timeout: { navigation: 5000, action: 2500 },
						}),
					);
					if (opens === 1) {
						expect(receipt.result.outcome).toBe("access-denied");
						expect(receipt.bootstrapAuthorizationFailed).toBe(true);
						expect(receipt.requests).toContainEqual(
							expect.objectContaining({ status: 401, boundary: "upstream-authorization" }),
						);
					}
					return receipt;
				},
				controller.signal,
				{ retryTransport: receipt => (reopen = receipt.bootstrapAuthorizationFailed === true) },
			);
			expect(result.result.outcome).toBe(recovers ? "page-rendered" : "access-denied");
			expect(result.bootstrapAuthorizationFailed).toBe(recovers ? undefined : true);
			expect(result.coverage.responses).toBe(recovers ? "complete" : "gap");
			expect(visits).toEqual([prefix + path, prefix + path]);
			expect(opens).toBe(2);
			expect(closes).toBe(1);
		} finally {
			await session.close();
			controller.abort();
		}
	},
	20_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"discovers pagination and selected same-page controls without activating a write control",
	async () => {
		const controller = new AbortController();
		const forwarded: string[] = [];
		let homeLoads = 0;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async (url, init) => {
				forwarded.push(init?.method ?? "");
				const path = new URL(String(url)).pathname;
				if (path === "/api/web/namespaces/system/navigations") {
					await Bun.sleep(850);
					return Response.json({ links: [late, "/web/workspaces/create", "/managed_tenant/other/web/home"] });
				}
				if (path === "/api/web/namespaces/system/heartbeat") return Response.json({});
				if (path === "/api/web/malformed")
					return new Response("{", { headers: { "content-type": "application/json" } });
				if (path === "/api/web/large")
					return Response.json({
						payload: "x".repeat(surveyResponseLimit),
						destination: "/web/workspaces/large-json",
					});
				if (path === late)
					return new Response(
						'<main><vsui-breadcrumbs><span class="breadcrumb-item-title">Late JSON</span></vsui-breadcrumbs></main><script>' +
							'fetch("/api/web/malformed").then(res => res.text());' +
							'fetch("/api/web/large").then(res => res.text());</script>',
						{ headers: { "content-type": "text/html" } },
					);
				if (path === concrete)
					return new Response(
						'<main><vsui-breadcrumbs><span class="breadcrumb-item-title">Some Items</span></vsui-breadcrumbs></main>',
						{ headers: { "content-type": "text/html" } },
					);
				if (path === alerts)
					return new Response(
						'<main><h1>Alerts</h1><button role="tab" id="allAlerts" aria-selected="false">All Alerts</button>' +
							'<button role="tab" id="activeAlerts" aria-selected="true">Active Alerts</button>' +
							"<script>const alerts = location.pathname; const select = (scope, active, inactive) => {" +
							'history.replaceState(null, "", alerts + ";scope=" + scope);' +
							'setTimeout(() => { active.setAttribute("aria-selected", "true"); inactive.setAttribute("aria-selected", "false"); }, 850); };' +
							'allAlerts.onclick = () => select("all", allAlerts, activeAlerts);' +
							'activeAlerts.onclick = () => select("active", activeAlerts, allAlerts);</script></main>',
						{ headers: { "content-type": "text/html" } },
					);
				if (path === "/api/web/optional") return new Response(null, { status: 403 });
				if (path === unconfirmed)
					return new Response('<main><h1>Shell</h1><script>fetch("/api/web/optional");</script></main>', {
						headers: { "content-type": "text/html" },
					});
				if (path === denied)
					return new Response("<main><h1>Access Denied</h1></main>", { headers: { "content-type": "text/html" } });
				if (path === vanished)
					return new Response(
						'<main aria-busy="true"><h1>Vanished</h1></main><script>setTimeout(() => {' +
							'document.querySelector("main").removeAttribute("aria-busy");' +
							'document.querySelector("h1").textContent = "The page you requested doesn’t exist";' +
							"}, 1200)</script>",
						{ headers: { "content-type": "text/html" } },
					);
				if (path === workspace) return new Response(null, { status: 302, headers: { location: home } });
				if (path === bootstrap)
					return new Response(
						'<script>fetch("/api/web/namespaces/system/catalogs", { method: "PUT" })' +
							'.then(() => history.replaceState(null, "", "/"));</script>',
						{ headers: { "content-type": "text/html" } },
					);
				if (path !== home) return new Response(null, { status: 404 });
				const badgeCount = homeLoads++ === 0 ? "9+" : "";
				return new Response(
					'<main><h1>Workspace portal</h1><p>Your workspaces</p><p id="tile" hidden>Fixture workspace</p>' +
						'<nav aria-label="Workspace menu"><button id="group" aria-controls="outer" aria-expanded="false">Workspaces</button>' +
						'<div id="outer" hidden></div></nav>' +
						'<div role="tablist"><button role="tab" id="itemsTab" aria-controls="items" aria-selected="false">Items</button>' +
						'<button role="tab" id="create" aria-selected="false">Create item</button></div><section id="items" hidden>' +
						"<table><thead><tr><th>Name</th></tr></thead><tbody><tr><td>First row</td></tr></tbody></table>" +
						'<footer><span class="pager-caption">1–1 / 2</span><volterra-table-pager><div class="pager-buttons">' +
						'<button class="pager-btn disabled"><i class="vsi-angle-left_s"></i></button>' +
						'<button id="more" class="pager-btn"><i class="vsi-angle-right_s"></i></button>' +
						"</div></volterra-table-pager></footer></section>" +
						`<nav><vs-stellar-alerts-dropdown><button id="badge" aria-expanded="false" aria-haspopup="true">${badgeCount}</button></vs-stellar-alerts-dropdown></nav></main>` +
						'<script>const panel = document.querySelector("section"); const items = document.querySelector("#itemsTab");' +
						"setTimeout(() => { tile.hidden = false; }, 800);" +
						'setInterval(() => fetch("/api/web/namespaces/system/heartbeat").then(res => res.json()), 300);' +
						'group.onclick = () => { group.setAttribute("aria-expanded", "true"); setTimeout(() => {' +
						'outer.hidden = false; outer.innerHTML = "<button aria-haspopup=menu>Protocols</button><button aria-haspopup=menu aria-expanded=false>Products</button>";' +
						'outer.firstElementChild.onmouseenter = () => setTimeout(() => outer.insertAdjacentHTML("beforeend",' +
						JSON.stringify(
							`<a href="${flyout}">Same route</a><a href="${flyout}" aria-label="Alias">Same route</a>`,
						) +
						"), 650); const products = outer.querySelector('[aria-expanded]'); products.onclick = () => { products.setAttribute('aria-expanded', 'true');" +
						"setTimeout(() => outer.insertAdjacentHTML('beforeend', '<a href=/web/workspaces/product>Product</a>'), 850); }; }, 650); };" +
						'items.onclick = () => { fetch("/api/web/namespaces/system/navigations").then(res => res.json());' +
						'setTimeout(() => { const replacement = items.cloneNode(true); replacement.id = "renderedTab";' +
						'replacement.setAttribute("aria-selected", "true"); replacement.setAttribute("aria-controls", "old-panel"); replacement.textContent = "Items Items";' +
						'items.replaceWith(replacement); panel.setAttribute("role", "tabpanel");' +
						'panel.setAttribute("aria-labelledby", "renderedTab"); panel.hidden = false; }, 700); };' +
						'create.onclick = () => fetch("/api/config/namespaces", { method: "POST" });' +
						'badge.onclick = () => setTimeout(() => document.body.insertAdjacentHTML("beforeend",' +
						JSON.stringify(
							'<vsui-side-modeless role="dialog"><ui-collapsible-notification-component>Notice</ui-collapsible-notification-component></vsui-side-modeless>',
						) +
						"), 700);" +
						"more.onclick = () => { setTimeout(() => { more.disabled = true; document.querySelector('.pager-caption').textContent = '2–2 / 2';" +
						'document.querySelector("td").textContent = "Second row"; panel.insertAdjacentHTML("beforeend",' +
						JSON.stringify(`<a href="${workspace}">Fixture workspace</a>`) +
						"); }, 700); };</script>",
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = (path: string, extra?: Partial<Parameters<typeof visitSurveyPage>[0]>) =>
					visitSurveyPage({
						page: browser.page,
						proxy,
						prefix: "",
						path,
						template: path,
						catalog,
						mode: "direct",
						signal: controller.signal,
						timeout: { navigation: 5_000, action: 4_000 },
						...extra,
					});
				const interrupted = new AbortController();
				let progress: SurveyProgress | undefined;
				const retain = async (saved: SurveyProgress) => {
					progress = structuredClone(saved);
					if (saved.done.length === 1) interrupted.abort();
				};
				await expect(visit(home, { signal: interrupted.signal, onProgress: retain })).rejects.toThrow();
				expect(progress?.pending.some(branch => branch[0]?.control.label === "9+")).toBeTrue();
				await browser.page.goto("about:blank");
				const result = await visit(home, { progress });
				expect(result.result.outcome).toBe("page-rendered");
				expect(result.structure[0]?.homeWorkspaceSection).toEqual(["Fixture workspace"]);
				expect(result.discovered).toContainEqual({ template: workspace, path: workspace });
				expect(result.discovered).toContainEqual({ template: late, path: late });
				expect(result.discovered).toContainEqual({ template: flyout, path: flyout });
				expect(result.controls).toContainEqual(
					expect.objectContaining({
						label: "Product",
						hierarchy: ["Workspace menu", "Workspaces", "Products"],
						destination: "/web/workspaces/product",
					}),
				);
				expect(
					result.controls.filter(control => control.destination === flyout).map(control => control.label),
				).toEqual(["Same route", "Alias"]);
				expect(result.controls.find(control => control.label === "Alias")?.hierarchy).toContain("Protocols");
				expect(result.responses).toContainEqual(
					expect.objectContaining({
						action: JSON.stringify(["Items"]),
						references: expect.arrayContaining([expect.objectContaining({ template: late, scoped: true })]),
					}),
				);
				expect(result.discovered.some(job => job.template.includes("/create"))).toBeFalse();
				expect(result.coverage).toEqual({ interactions: "complete", responses: "complete" });
				const openedNotifications = result.readiness.filter(
					step => step.action === '["9+"]' || step.action === '["Notifications"]',
				);
				expect(openedNotifications).toEqual([
					expect.objectContaining({ action: '["9+"]', signal: "open-flyout", settled: true }),
				]);
				expect(result.readiness).toContainEqual(
					expect.objectContaining({ signal: "changed-table", settled: true }),
				);
				expect(result.structure).toContainEqual(
					expect.objectContaining({ pageRange: { first: 2, last: 2, total: 2 } }),
				);
				expect((await visit(vanished)).result.outcome).toBe("unavailable");
				expect((await visit(denied)).result.outcome).toBe("access-denied");
				const unknown = await visit(unconfirmed, { timeout: { navigation: 1_500, action: 4_000 } });
				expect(unknown.requests).toContainEqual(expect.objectContaining({ status: 403, resource: "fetch" }));
				expect(unknown.result.outcome).toBe("inconclusive");
				const alertView = await visit(alerts);
				expect(alertView.result.outcome).toBe("page-rendered");
				expect(alertView.coverage).toEqual({ interactions: "complete", responses: "complete" });
				expect(alertView.controls).toContainEqual(expect.objectContaining({ label: "All Alerts", selected: true }));
				expect(alertView.discovered).toEqual([]);
				expect(browser.page.url()).toEndWith(";scope=active");
				expect((await visit(concrete, { template: parameterized })).result.outcome).toBe("page-rendered");
				const responseGaps = await visit(late);
				expect(responseGaps.result.outcome).toBe("page-rendered");
				expect(responseGaps.coverage.responses).toBe("gap");
				expect(responseGaps.responses.some(reply => reply.outcome === "parse-failed")).toBeTrue();
				expect(responseGaps.responses.some(reply => reply.outcome === "truncated")).toBeFalse();
				expect(responseGaps.discovered).toContainEqual({
					template: "/web/workspaces/large-json",
					path: "/web/workspaces/large-json",
				});
				expect(result.controls).toContainEqual(
					expect.objectContaining({ role: "tab", label: "Items Items", selected: true }),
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
	60_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"distinguishes a failed drawer script from a loaded subject mismatch",
	async () => {
		const controller = new AbortController();
		const list = "/web/workspaces/example/namespaces/default/origin-pools";
		const template = `${list}(overlay:object-editor;mode=view;name={name};namespace=default;objectType=origin_pool)`;
		const plans = new SurveyCatalog({
			routes: [{ template, labels: [], kinds: ["origin_pool"], object_view: true }],
			controls: [],
		});
		const plan = plans.plan({ template }, "default", { origin_pool: { namespace: "default", name: "sample" } })!;
		let status = 503;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async input => {
				const path = new URL(String(input)).pathname;
				if (path === "/cdn/drawer.js")
					return new Response('document.body.innerHTML = "<h1>Other object</h1>"', {
						status,
						headers: { "content-type": "application/javascript" },
					});
				if (path === list)
					return new Response('<body></body><script src="/cdn/drawer.js"></script>', {
						headers: { "content-type": "text/html" },
					});
				return new Response(null, { status: 404 });
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						...plan,
						page: browser.page,
						proxy,
						prefix: "",
						template,
						catalog: plans,
						mode: "direct",
						signal: controller.signal,
						discover: false,
						timeout: { navigation: 2_500, action: 2_500 },
					});
				};
				const interrupted = await visit();
				expect(interrupted.result.outcome).toBe("inconclusive");
				expect(interrupted.bootstrapScriptFailure).toBe(true);
				status = 200;
				const wrongSubject = await visit();
				expect(wrongSubject.result.outcome).toBe("subject-unconfirmed");
				expect(wrongSubject.bootstrapScriptFailure).toBeUndefined();
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	15_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"resumes a native pager with different rows after reload",
	async () => {
		const controller = new AbortController();
		const path = "/web/workspaces/pagination";
		let revision = 0;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async url => {
				if (new URL(String(url)).pathname !== path) return new Response(null, { status: 404 });
				return new Response(
					`<main><h1>Pagination</h1><table><tbody><tr><td id="row">Revision ${++revision}, page 1</td></tr></tbody></table>
					<footer><span class="pager-caption" id="caption">1–1 / 14</span>
					<volterra-table-pager><div class="pager-buttons">
					<button id="nextPage" class="pager-btn" aria-label="Next"><i class="vsi-angle-right_s"></i></button>
					</div></volterra-table-pager></footer></main>
					<script>
						let page = 1;
						nextPage.onclick = () => {
							page += 1;
							row.textContent = "Revision ${revision}, page " + page;
							caption.textContent = page + "–" + page + " / 14";
							nextPage.disabled = page === 14;
						};
					</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = (progress?: SurveyProgress, maxPages?: number) =>
					visitSurveyPage({
						page: browser.page,
						proxy,
						prefix: "",
						path,
						template: path,
						catalog,
						mode: "direct",
						signal: controller.signal,
						progress,
						maxPages,
						timeout: { navigation: 5_000, action: 4_000 },
					});
				const first = await visit();
				expect(first.coverage).toEqual({ interactions: "pending", responses: "complete" });
				expect(first.paginationGaps).toEqual(["visit-budget"]);
				expect(first.structure.at(-1)?.pageRange).toEqual({ first: 13, last: 13, total: 14 });
				await browser.page.goto("about:blank");
				const resumed = await visit(first.progress);
				expect(resumed.structure.at(-1)?.pageRange).toEqual({ first: 14, last: 14, total: 14 });
				expect(resumed.coverage).toEqual({ interactions: "complete", responses: "complete" });
				expect(resumed.progress.pending).toEqual([]);
				expect(resumed.paginationGaps).toBeUndefined();

				await browser.page.goto("about:blank");
				const complete = await visit(undefined, maxSurveyPages);
				expect(complete.structure.at(-1)?.pageRange).toEqual({ first: 14, last: 14, total: 14 });
				expect(complete.coverage).toEqual({ interactions: "complete", responses: "complete" });
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	70_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"dismisses only a Console notification toast covering the native pager",
	async () => {
		const controller = new AbortController();
		const path = "/web/workspaces/pagination";
		let overlayTag = "vsui-toast-notification";
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async url => {
				if (new URL(String(url)).pathname !== path) return new Response(null, { status: 404 });
				return new Response(
					`<style>
						footer { position: fixed; bottom: 0; left: 0; }
						#overlay { display: block; position: fixed; bottom: 0; left: 0; width: 100vw; height: 100px; z-index: 2; background: white; }
					</style>
					<main><h1>Pagination</h1><table><tbody><tr><td id="row">Page 1</td></tr></tbody></table>
					<footer><span class="pager-caption" id="caption">1–1 / 2</span>
					<volterra-table-pager><div class="pager-buttons">
					<button id="nextPage" class="pager-btn"><i class="vsi-angle-right_s"></i></button>
					</div></volterra-table-pager></footer></main>
					<${overlayTag} id="overlay"><button class="close-notification" id="closeOverlay" type="button">
					<i class="close-notification-icon vsi-close_xs" aria-hidden="true">×</i>
					</button></${overlayTag}>
					<script>
						closeOverlay.onclick = () => overlay.remove();
						nextPage.onclick = () => {
							row.textContent = "Page 2";
							caption.textContent = "2–2 / 2";
							nextPage.disabled = true;
						};
					</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = () =>
					visitSurveyPage({
						page: browser.page,
						proxy,
						prefix: "",
						path,
						template: path,
						catalog,
						mode: "direct",
						signal: controller.signal,
						timeout: { navigation: 5_000, action: 4_000 },
					});
				const recovered = await visit();
				expect(recovered.coverage).toEqual({ interactions: "complete", responses: "complete" });
				expect(recovered.structure.at(-1)?.pageRange).toEqual({ first: 2, last: 2, total: 2 });

				overlayTag = "div";
				await browser.page.goto("about:blank");
				const blocked = await visit();
				expect(blocked.coverage.interactions).toBe("pending");
				expect(blocked.readiness).toContainEqual(
					expect.objectContaining({ blockedControl: "occluded", settled: false }),
				);
				expect(blocked.structure.at(-1)?.pageRange).toEqual({ first: 1, last: 1, total: 2 });
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	20_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"keeps repeated segmented tabs in their own dashboard widgets",
	async () => {
		const controller = new AbortController();
		const path = "/web/workspaces/widgets";
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async url => {
				const target = new URL(String(url)).pathname;
				if (target === "/api/web/widget-proof") return new Response(null, { status: 204 });
				if (target !== path) return new Response(null, { status: 404 });
				const widgets = ["Requests", "Errors"].map(
					title => `<udd-widget><div class="widget-header-layout"><h3>${title}</h3></div>
						<div role="tablist"><button role="tab" aria-selected="true">Chart</button>
						<button role="tab" aria-selected="false">Table</button></div></udd-widget>`,
				);
				return new Response(
					`<main aria-busy="true"><h1>Widgets</h1>${widgets.join("")}</main><script>
						async function load() {
							for (let offset = 0; offset < 2050; offset += 50) {
								await Promise.all(Array.from({length: 50}, (_, i) => fetch("/api/web/widget-proof?i=" + (offset + i))));
							}
							document.querySelector("main").removeAttribute("aria-busy");
						}
						load();
						for (const group of document.querySelectorAll('[role="tablist"]')) {
							for (const tab of group.querySelectorAll('[role="tab"]')) {
								tab.onclick = () => {
									for (const peer of group.querySelectorAll('[role="tab"]')) {
										peer.setAttribute("aria-selected", String(peer === tab));
									}
								};
							}
						}
					</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const result = await visitSurveyPage({
					page: browser.page,
					proxy,
					prefix: "",
					path,
					template: path,
					catalog,
					mode: "direct",
					signal: controller.signal,
					timeout: { navigation: 15_000, action: 4_000 },
				});
				expect(result.coverage).toEqual({ interactions: "complete", responses: "complete" });
				expect(result.requestsTruncated).toBeTrue();
				expect(result.requestSummaryTruncated).toBeFalse();
				const documents = result.requestSummary?.find(
					entry => entry.resource === "document" && entry.status === 200,
				);
				expect(documents?.count).toBeGreaterThan(0);
				expect(result.requestSummary).toContainEqual({
					method: "GET",
					status: 204,
					resource: "fetch",
					count: (documents?.count ?? 0) * 2050,
				});
				expect(result.readiness.filter(entry => entry.settled && entry.signal === "selected-panel")).toHaveLength(
					4,
				);
				expect(
					result.controls.filter(control => control.label === "Table").map(control => control.hierarchy),
				).toEqual([["Requests"], ["Errors"]]);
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

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each(["", "/managed_tenant/fixture"] as const)(
	"verifies system Bot Defense fallbacks with their exact default reads (%s)",
	async prefix => {
		const controller = new AbortController();
		const base = "/web/workspaces/bot-defense/namespaces/";
		const roles = "/manage/bot-policies/endpoint-policy";
		const infrastructure = "/manage/bot-infrastructure";
		const scopedViews = new Map([
			["/manage/mobile/mobile-base-configurations", "Mobile Base Configurations"],
			["/manage/mobile/mobile-sdk-integrator", "Mobile Sdk Integrator"],
			["/manage/mobile/mobile-sdk-self-serve", "Mobile SDKs"],
			["/manage/mobile/mobile-sdks", "Mobile SDKs"],
			["/manage/reports/bot_detection_rule_updates", "Bot Detection Rule Updates"],
			["/manage/reports/report_management", "Reports Management"],
		]);
		const scopedCatalogue = new SurveyCatalog({
			routes: [...scopedViews].map(([leaf, label]) => ({
				template: base + "default" + leaf,
				labels: [label],
				kinds: [],
			})),
			controls: [],
		});
		const policySubviews = ["allowlist-policy", "network-policy", "bot-detection-rule", "bot-deployment-status"];
		const policyList = "/api/shape/bot/namespaces/default/bot_endpoint_policys";
		const suggest = "/api/shape/bot/namespaces/default/suggest-values";
		const visited: string[] = [];
		let servePolicyList = true;
		let showViewMarker = true;
		let useSuggest = true;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			fetch: (async url => {
				const path = new URL(String(url)).pathname.slice(prefix.length);
				if (path === policyList) return Response.json({ items: [] });
				if (!path.startsWith(base)) return new Response(null, { status: 404 });
				visited.push(path);
				if (path.startsWith(base + "system/")) {
					const leaf = path.slice((base + "system").length);
					const defaultPage = leaf === infrastructure || scopedViews.has(leaf) ? leaf : roles;
					return new Response(null, {
						status: 302,
						headers: { location: prefix + base + "default" + defaultPage },
					});
				}
				const viewMarker =
					path.startsWith(base + "default/") && scopedViews.get(path.slice((base + "default").length));
				if (viewMarker) {
					const heading = viewMarker === "Mobile Base Configurations" ? "Bot Defense" : "Management";
					return new Response(
						showViewMarker
							? `<main><h1>${heading}</h1><span class="breadcrumb-item">${viewMarker}</span></main>`
							: "<main><h1>Bot Defense</h1></main>",
						{ headers: { "content-type": "text/html" } },
					);
				}
				if (path === base + "default" + roles) {
					return new Response(
						`<main><h1>Endpoint Policy</h1>
						<volterra-bot-defense-bot-policies><volterra-common-bot-policy-table-wrapper>Policies</volterra-common-bot-policy-table-wrapper></volterra-bot-defense-bot-policies>
						</main>${servePolicyList ? `<script>fetch("${prefix + policyList}?report_fields=")</script>` : ""}`,
						{ headers: { "content-type": "text/html" } },
					);
				}
				return new Response(
					`<main><h1>Bot Infrastructure</h1></main>
					${useSuggest ? `<script>fetch("${prefix + suggest}",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});</script>` : ""}`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = async (scope: string, leaf: string) => {
					const path = base + scope + leaf;
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path,
						template: path,
						catalog: scopedViews.has(leaf) ? scopedCatalogue : catalog,
						mode: prefix ? "managed_support" : "direct",
						signal: controller.signal,
						timeout: { navigation: 3500, action: 4000 },
					});
				};
				for (const leaf of ["/manage/applications", "/manage/bot-policies", roles]) {
					visited.length = 0;
					expect(await visit("system", leaf)).toMatchObject({
						result: {
							outcome: "unavailable",
							landing: base + "default" + roles,
							botDefaultNamespaceBoundary: true,
						},
						defaultBotPolicyListInspected: true,
						botPolicyListInspected: false,
					});
					expect(visited).toContain(base + "system" + roles);
				}
				for (const subview of policySubviews) {
					const outcome = await visit("system", "/manage/bot-policies/" + subview);
					expect(outcome).toMatchObject({
						result: {
							outcome: "unavailable",
							landing: base + "default" + roles,
							botDefaultNamespaceBoundary: true,
						},
						defaultBotPolicyListInspected: true,
					});
				}
				for (const leaf of scopedViews.keys()) {
					expect(await visit("system", leaf)).toMatchObject({
						result: {
							outcome: "unavailable",
							landing: base + "default" + leaf,
							botDefaultNamespaceBoundary: true,
						},
					});
				}
				for (const leaf of scopedViews.keys()) {
					expect((await visit("default", leaf)).result.outcome).toBe("page-rendered");
				}
				showViewMarker = false;
				expect((await visit("system", "/manage/mobile/mobile-sdk-integrator")).result.outcome).toBe("inconclusive");
				expect(await visit("system", infrastructure)).toMatchObject({
					result: {
						outcome: "unavailable",
						landing: base + "default" + infrastructure,
						botDefaultNamespaceBoundary: true,
					},
					defaultBotSuggestValuesRefused: true,
				});
				expect((await visit("default", roles)).result.outcome).toBe("page-rendered");
				expect(await visit("default", infrastructure)).toMatchObject({
					result: { outcome: "page-rendered", botInfrastructureSuggestPolicyBoundary: true },
					botInfrastructureSuggestRefused: true,
				});
				servePolicyList = false;
				expect((await visit("system", roles)).result.outcome).toBe("inconclusive");
				useSuggest = false;
				expect((await visit("system", infrastructure)).result.outcome).toBe("inconclusive");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	60_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"verifies the Load Balancer panel and all three scoped read responses without clicking Add",
	async () => {
		const controller = new AbortController();
		const path = "/web/workspaces/distributed-apps/namespaces/default/load_balancers/http";
		const graph = "/api/data/namespaces/default/graph/service";
		const security = "/api/data/namespaces/default/app_security/events/aggregation";
		const list = "/api/config/namespaces/default/http_loadbalancers";
		let currentPage: () => string | undefined = () => undefined;
		let button = true;
		let graphStatus = 200;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: { path, currentPage: () => currentPage() },
			fetch: (async url => {
				const requested = new URL(String(url)).pathname;
				if (requested === graph) return Response.json({}, { status: graphStatus });
				if (requested === security || requested === list) return Response.json({});
				if (requested !== path) return new Response(null, { status: 404 });
				return new Response(
					`<main><h1>Distributed Apps</h1>
					${button ? "<button onclick='window.addClicked=true'>Add HTTP Load Balancer</button>" : ""}</main>
					<script>
						window.addClicked = false;
						fetch("${list}?report_fields=");
						for (const [endpoint, body] of [
							["${graph}", {field_selector:{},start_time:"1798718400",end_time:"1798722000"}],
							["${security}",{namespace:"default",query:"",aggs:{},start_time:"2026-12-30T12:00:00Z",end_time:"2026-12-31T12:00:00Z"}]
						]) fetch(endpoint,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
					</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			currentPage = () => browser.page.url();
			try {
				const visit = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix: "",
						path,
						template: path,
						catalog,
						mode: "direct",
						signal: controller.signal,
						timeout: { navigation: 3500, action: 4000 },
					});
				};
				const initial = await visit();
				expect(initial).toMatchObject({
					result: { outcome: "page-rendered" },
					loadBalancerBootstrapReadsInspected: 2,
					loadBalancerListInspected: true,
				});
				expect(await browser.page.evaluate("window.addClicked")).toBe(false);
				button = false;
				expect((await visit()).result.outcome).toBe("inconclusive");
				button = true;
				graphStatus = 404;
				expect((await visit()).result.outcome).toBe("inconclusive");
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
	"verifies the Site Map from its visible panel and both scoped graph reads",
	async () => {
		const controller = new AbortController();
		const path = "/web/workspaces/distributed-apps/namespaces/default/sites/site_map";
		const site = "/api/data/namespaces/default/graph/site";
		const service = "/api/data/namespaces/default/graph/service";
		let reportPath = path;
		let includeService = true;
		let panel = true;
		let serviceAvailable = true;
		let currentPage: () => string | undefined = () => undefined;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: {
				get path() {
					return reportPath;
				},
				currentPage: () => currentPage(),
			},
			fetch: (async url => {
				const target = new URL(String(url)).pathname;
				if (target === site) return Response.json({});
				if (target === service) return Response.json({}, { status: serviceAvailable ? 200 : 404 });
				if (target === reportPath && target !== path)
					return new Response(null, { status: 302, headers: { location: path } });
				if (target !== path) return new Response(null, { status: 404 });
				const map = panel
					? "<vs-stellar-site-map><vs-stellar-graph-container><vscv-simple-map>Map controls</vscv-simple-map></vs-stellar-graph-container></vs-stellar-site-map>"
					: "";
				return new Response(
					`<main><h1>Distributed Apps</h1>${map}</main><script>
						for (const endpoint of ${JSON.stringify(includeService ? [site, service] : [site])}) {
							fetch(endpoint, {method:"POST", headers:{"Content-Type":"application/json"},
								body:JSON.stringify({field_selector:{}, step:"60s"})}).then(response => response.json());
						}
					</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			currentPage = () => browser.page.url();
			try {
				const visit = async (requested = path) => {
					reportPath = requested;
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix: "",
						path: requested,
						template: requested,
						catalog,
						mode: "direct",
						signal: controller.signal,
						timeout: { navigation: 3_500, action: 4_000 },
					});
				};
				const completed = await visit();
				expect(completed.result.outcome).toBe("page-rendered");
				expect(completed.coverage).toEqual({ interactions: "complete", responses: "complete" });
				expect(completed.exactSiteMapReads).toBe(2);

				panel = false;
				const shell = await visit();
				expect(shell.result.outcome).toBe("inconclusive");
				expect(shell.exactSiteMapReads).toBe(2);
				panel = true;
				serviceAvailable = false;
				const partial = await visit();
				expect(partial.result.outcome).toBe("inconclusive");
				expect(partial.exactSiteMapReads).toBe(1);

				serviceAvailable = true;
				for (const namespace of ["shared", "system"]) {
					const boundary = await visit(path.replace("/default/", `/${namespace}/`));
					expect(boundary).toMatchObject({
						result: { outcome: "unavailable", landing: path, siteMapDefaultNamespaceBoundary: true },
						coverage: { responses: "complete" },
						exactSiteMapReads: 0,
					});
				}
				expect((await visit(path.replace("/default/", "/other/"))).result.outcome).toBe("inconclusive");
				includeService = false;
				expect((await visit(path.replace("/default/", "/shared/"))).result.outcome).toBe("inconclusive");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	20_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"verifies the selected Access Logs report from its panel and both freshly inspected reads",
	async () => {
		const controller = new AbortController();
		const [query, aggregation] = accessLogQueryPaths("");
		let panel = true;
		let aggregationValid = true;
		let showListbox = true;
		let currentPage: () => string | undefined = () => undefined;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: { path: ACCESS_LOG_REPORT, currentPage: () => currentPage() },
			fetch: (async url => {
				const path = new URL(String(url)).pathname;
				if (path === query) return Response.json({});
				if (path === aggregation) {
					return aggregationValid
						? Response.json({})
						: new Response("{", { headers: { "content-type": "application/json" } });
				}
				if (path !== ACCESS_LOG_REPORT) return new Response(null, { status: 404 });
				const logComponents = panel
					? "<ves-access-logs-nav>Access Logs navigation</ves-access-logs-nav><ves-logs-agg>Breakdown</ves-logs-agg>" +
						"<ves-logs-filter>Filters</ves-logs-filter><volterra-table><ngx-datatable><table><thead><tr><th>Time</th></tr></thead></table></ngx-datatable></volterra-table>"
					: "<table><thead><tr><th>Time</th></tr></thead></table>";
				const body = JSON.stringify({
					namespace: "default",
					query: "{}",
					aggs: {},
					start_time: "2024-01-01T00:00:00Z",
					end_time: "2024-01-01T01:00:00Z",
				});
				return new Response(
					`<main><h1>Distributed Apps</h1>${logComponents}
						<div id="mesh-selector" aria-haspopup="listbox" aria-expanded="false" aria-controls="vsui-overlay-fixture">
							Service Mesh: default
						</div>
						<div id="vsui-overlay-fixture" hidden></div>
					</main><script>
						document.querySelector("#mesh-selector").addEventListener("click", event => {
							event.currentTarget.setAttribute("aria-expanded", "true");
							document.querySelector("#vsui-overlay-fixture").remove();
							if (${showListbox}) setTimeout(() => {
								document.body.insertAdjacentHTML("beforeend",
									'<vsui-overlay><div id="portal-listbox" role="listbox">' +
									'<vsui-option role="option">Fixture mesh</vsui-option></div></vsui-overlay>');
							}, 400);
						});
						for (const endpoint of ${JSON.stringify([query, aggregation])})
							fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
								body: ${JSON.stringify(body)} }).then(reply => reply.text());
					</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			currentPage = () => browser.page.url();
			try {
				const visit = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix: "",
						path: ACCESS_LOG_REPORT,
						template: ACCESS_LOG_REPORT,
						catalog,
						mode: "direct",
						signal: controller.signal,
						timeout: { navigation: 3_500, action: 4_000 },
					});
				};
				const complete = await visit();
				expect(complete.result.outcome).toBe("page-rendered");
				expect(complete.coverage).toEqual({ interactions: "complete", responses: "complete" });
				expect(complete.exactAccessLogReads).toBe(2);
				expect(complete.readiness).toContainEqual(
					expect.objectContaining({ signal: "access-log-panel-and-reads", settled: true }),
				);

				expect(complete.readiness).toContainEqual(
					expect.objectContaining({ signal: "open-flyout", settled: true }),
				);
				expect(complete.controls).toContainEqual(
					expect.objectContaining({ label: "Fixture mesh", role: "option", hierarchy: ["Service Mesh: default"] }),
				);

				showListbox = false;
				const expanded = await visit();
				expect(expanded.result.outcome).toBe("page-rendered");
				expect(expanded.coverage).toEqual({ interactions: "pending", responses: "gap" });
				expect(expanded.readiness).toContainEqual(
					expect.objectContaining({ signal: "open-flyout", settled: false }),
				);

				panel = false;
				const shell = await visit();
				expect(shell.result.outcome).toBe("inconclusive");
				expect(shell.exactAccessLogReads).toBe(2);

				panel = true;
				aggregationValid = false;
				const partial = await visit();
				expect(partial.result.outcome).toBe("inconclusive");
				expect(partial.exactAccessLogReads).toBe(1);
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	25_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each([
	{
		kind: "origin_pool",
		list: "/web/workspaces/example/namespaces/default/origin-pools",
		collection: "/api/config/namespaces/default/origin_pools",
		prefix: "",
		mode: "direct",
	},
	{
		kind: "protected_application",
		list: "/web/workspaces/bot-defense/namespaces/default/manage/saved_filters",
		collection: "/api/shape/bot/namespaces/default/protected_applications",
		prefix: "/managed_tenant/demo",
		mode: "managed_support",
	},
	{
		kind: "bot_endpoint_policy",
		list: "/web/workspaces/bot-defense/namespaces/default/manage/bot-policies",
		collection: "/api/shape/bot/namespaces/default/bot_endpoint_policys",
		prefix: "/managed_tenant/demo",
		mode: "managed_support",
	},
	{
		kind: "report_config",
		list: "/web/workspaces/bot-defense/namespaces/default/manage/reports/report_management",
		collection: "/api/report/namespaces/default/report_configs",
		prefix: "",
		mode: "direct",
	},
	{
		kind: "report_config",
		list: "/web/workspaces/bot-defense/namespaces/default/manage/reports/report_management",
		collection: "/api/report/namespaces/default/report_configs",
		prefix: "/managed_tenant/demo",
		mode: "managed_support",
	},
] as const)(
	"verifies a read-only drawer with visible identity and the exact documented object read (%j)",
	async ({ kind, list, collection, prefix, mode }) => {
		const controller = new AbortController();
		const template = `${list}(overlay:object-editor;mode=view;name={name};namespace=default;objectType=${kind})`;
		const canonical =
			kind === "bot_endpoint_policy"
				? template.replace("/bot-policies(", "/bot-policies/endpoint-policy(")
				: undefined;
		const plans = new SurveyCatalog({
			routes: (canonical ? [template, canonical] : [template]).map(template => ({
				template,
				labels: [],
				kinds: [kind],
				object_view: true,
			})),
			controls: [],
		});
		const plan = plans.plan({ template }, "default", { [kind]: { name: "sample", namespace: "default" } })!;
		let variant: "correct" | "other-get" | "other-visible" = "correct";
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async url => {
				const path = new URL(String(url)).pathname.slice(prefix.length);
				if (path.startsWith(collection + "/")) return Response.json({});
				if (path !== list) return new Response(null, { status: 404 });
				const subjectUrl = `${prefix}${collection}/${variant === "other-get" ? "other" : "sample"}`;
				const relocate = canonical
					? `<script>history.replaceState(null, "", ${JSON.stringify(prefix + canonical.replace("{name}", "sample"))});</script>`
					: "";
				return new Response(
					relocate +
						'<vs-stellar-object-editor-overlay></vs-stellar-object-editor-overlay><section role="dialog"><span>View</span><span>Form</span>' +
						`<button role="tab" id="jsonView" aria-selected="false">JSON</button><div class="label-object active"><span class="label-object__header-name">${variant === "other-visible" ? "other" : "sample"}</span></div></section>` +
						"<script>fetch(" +
						JSON.stringify(subjectUrl) +
						").then(res => res.json()); " +
						'jsonView.onclick = () => { jsonView.setAttribute("aria-selected", "true"); ' +
						'history.replaceState(null, "", location.pathname.slice(0, -1) + ";initialActiveTab=JSON)"); }; </script>',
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
						proxy,
						prefix,
						template,
						catalog: plans,
						mode,
						timeout: { navigation: 2_500, action: 3_000 },
						signal: controller.signal,
						discover: true,
					});
				const confirmed = await visit();
				expect(confirmed.exactObjectRead).toBe(true);
				expect(confirmed.coverage.interactions).toBe("complete");
				expect(confirmed.discovered).toEqual([]);
				if (canonical) {
					expect(confirmed.result).toEqual({ outcome: "redirect", landing: canonical });
					expect(browser.page.url()).toBe(proxy.origin + prefix + canonical.replace("{name}", "sample"));
				} else {
					expect(confirmed.result.outcome).toBe("subject-verified");
					expect(confirmed.controls).toContainEqual(expect.objectContaining({ label: "JSON", selected: true }));
					expect(browser.page.url()).toEndWith(";initialActiveTab=JSON)");
				}
				variant = "other-get";
				await browser.page.goto("about:blank");
				const other = await visit();
				expect(other.exactObjectRead).toBe(false);
				expect(other.result.outcome).toBe("subject-unconfirmed");
				variant = "other-visible";
				await browser.page.goto("about:blank");
				const mismatch = await visit();
				expect(mismatch.exactObjectRead).toBeTrue();
				expect(mismatch.result.outcome).toBe("subject-unconfirmed");
				expect(mismatch.readiness.at(-1)).toMatchObject({ signal: "verified-subject", settled: false });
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

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each([
	["", "direct"],
	["/managed_tenant/demo", "managed_support"],
] as const)(
	"verifies Data Receivers with its breadcrumb and inspected list (%s)",
	async (prefix, mode) => {
		const controller = new AbortController();
		const path = "/web/workspaces/data-intelligence/manage/data_delivery";
		const list = "/api/data-intelligence/namespaces/system/receivers";
		let label = "Data Receivers";
		let status = 200;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async input => {
				const url = new URL(String(input));
				if (url.pathname === prefix + list) return Response.json({ items: [] }, { status });
				if (url.pathname !== prefix + path) return new Response(null, { status: 404 });
				const crumb = ["Home", "Data Intelligence", "Manage", label]
					.map(value => `<span class="breadcrumb-item-title">${value}</span>`)
					.join("");
				return new Response(
					`<main><h1>Data Intelligence</h1><vsui-breadcrumbs>${crumb}</vsui-breadcrumbs></main>` +
						`<script>fetch(${JSON.stringify(prefix + list + "?report_fields=")}).then(reply => reply.text());</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path,
						template: path,
						catalog,
						mode,
						signal: controller.signal,
						discover: false,
						timeout: { navigation: 2_500, action: 3_000 },
					});
				};
				const ready = await visit();
				expect(ready.result.outcome).toBe("page-rendered");
				expect(ready.dataReceiversListInspected).toBe(true);
				expect(ready.coverage.responses).toBe("complete");

				status = 403;
				const denied = await visit();
				expect(denied.result.outcome).toBe("inconclusive");
				expect(denied.dataReceiversListInspected).toBe(false);

				status = 200;
				label = "About";
				const unrelated = await visit();
				expect(unrelated.result.outcome).toBe("inconclusive");
				expect(unrelated.dataReceiversListInspected).toBe(true);
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	20_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each([
	["", "direct"],
	["/managed_tenant/demo", "managed_support"],
] as const)(
	"reapplies the stripped Applications drawer in the same namespace (%s)",
	async (prefix, mode) => {
		const controller = new AbortController();
		const list = "/web/workspaces/bot-defense/namespaces/team/manage";
		const endpoint = "/bot-policies/endpoint-policy";
		const overlay = "(overlay:object-editor;mode=view;name={name};namespace={ns};objectType=protected_application)";
		const template = `/web/workspaces/bot-defense/namespaces/{ns}/manage/applications${overlay}`;
		const canonical = template.replace("/manage/applications(", `/manage${endpoint}(`);
		const plans = new SurveyCatalog(
			{
				routes: [{ template, labels: [], kinds: ["protected_application"], object_view: true }],
				controls: [],
			},
			"team",
		);
		const subject = { name: "sample", namespace: "team" };
		const plan = plans.plan({ template }, "team", { protected_application: subject })!;
		const canonicalPath = plan.path.replace("/manage/applications(", `/manage${endpoint}(`);
		const requested: string[] = [];
		let displayed = "sample";
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async url => {
				const path = new URL(String(url)).pathname.slice(prefix.length);
				requested.push(path);
				const read = "/api/shape/bot/namespaces/team/protected_applications/sample";
				if (path === read) return Response.json({});
				const policyTable =
					"<volterra-bot-defense-bot-policies><volterra-common-bot-policy-table-wrapper>" +
					"<h1>Endpoint Policy</h1></volterra-common-bot-policy-table-wrapper></volterra-bot-defense-bot-policies>";
				let html = "";
				if (path === list + "/applications") {
					const stripped = mode === "direct" ? list + endpoint : list.replace("/team/", "/default/") + endpoint;
					html =
						policyTable +
						`<script>history.replaceState(null, "", ${JSON.stringify(prefix + stripped)});</script>`;
				}
				if (path === list + endpoint) {
					html =
						policyTable +
						'<vs-stellar-object-editor-overlay></vs-stellar-object-editor-overlay><section role="dialog">' +
						"<span>View</span><span>Form</span><span>JSON</span><h2>" +
						displayed +
						"</h2></section>" +
						`<script>fetch(${JSON.stringify(prefix + read + "?response_format=default")}).then(res => res.json());</script>`;
				}
				return new Response(html, { status: html ? 200 : 404, headers: { "content-type": "text/html" } });
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						...plan,
						page: browser.page,
						proxy,
						prefix,
						template,
						catalog: plans,
						mode,
						signal: controller.signal,
						discover: false,
						timeout: { navigation: 2_500, action: 3_000 },
					});
				};
				const recovered = await visit();
				expect(recovered.result).toEqual({ outcome: "redirect", landing: canonical });
				expect(recovered.exactObjectRead).toBe(true);
				expect(recovered.coverage.responses).toBe("complete");
				expect(recovered.discovered).toEqual([{ template: canonical, path: canonicalPath }]);
				expect(requested).toContain(list + endpoint);
				expect(browser.page.url()).toBe(proxy.origin + prefix + canonicalPath);

				displayed = "other";
				const mismatch = await visit();
				expect(mismatch.result.outcome).toBe("subject-unconfirmed");
				expect(mismatch.discovered).toEqual([]);
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	20_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"verifies Bot Deployment Status only from the stable deployment table and its scoped list read",
	async () => {
		const controller = new AbortController();
		const prefix = "/managed_tenant/demo";
		const template = "/web/workspaces/bot-defense/namespaces/{ns}/manage/bot-policies/bot-deployment-status";
		const path = template.replace("{ns}", "default");
		const neighbor = "/web/workspaces/bot-defense/namespaces/default/manage/saved_filters";
		const endpoint = "/api/shape/bot/custom/namespaces/default/bot_deployments";
		const otherNamespace = endpoint.replace("/default/", "/system/");
		const headers = [
			"Date",
			"Bot Infrastructure",
			"Policies / Rule",
			"Traffic Channel",
			"Status",
			"Modified By",
			"Note",
			"Actions",
		];
		const cases = [
			{ name: "table and complete GET", path, headers, read: endpoint, valid: true, inspected: true },
			{ name: "shell only", path, headers: [], read: "", valid: true, inspected: false },
			{ name: "response only", path, headers: [], read: endpoint, valid: true, inspected: true },
			{ name: "table only", path, headers, read: "", valid: true, inspected: false },
			{ name: "different namespace", path, headers, read: otherNamespace, valid: true, inspected: false },
			{ name: "invalid JSON", path, headers, read: endpoint, valid: false, inspected: false },
			{
				name: "different columns",
				path,
				headers: headers.map(h => (h === "Traffic Channel" ? "Channel" : h)),
				read: endpoint,
				valid: true,
				inspected: true,
			},
			{ name: "neighboring route", path: neighbor, headers, read: endpoint, valid: true, inspected: undefined },
		];
		let current = cases[0]!;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async url => {
				const pathname = new URL(String(url)).pathname;
				if (pathname === prefix + endpoint || pathname === prefix + otherNamespace) {
					return current.valid
						? Response.json({ items: [] })
						: new Response("{", { headers: { "content-type": "application/json" } });
				}
				if (pathname !== prefix + current.path) return new Response(null, { status: 404 });
				const table = current.headers.length
					? `<table><thead><tr>${current.headers.map(header => `<th>${header}</th>`).join("")}</tr></thead></table>`
					: "";
				const fetchList = current.read
					? `fetch(${JSON.stringify(prefix + current.read)}).then(reply => reply.text());`
					: "";
				return new Response(`<main><h1>Bot Defense</h1>${table}</main><script>${fetchList}</script>`, {
					headers: { "content-type": "text/html" },
				});
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				for (const item of cases) {
					current = item;
					await browser.page.goto("about:blank");
					const result = await visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path: item.path,
						template: item.path === path ? template : neighbor,
						catalog,
						mode: "managed_support",
						signal: controller.signal,
						discover: false,
						timeout: { navigation: 2_500, action: 3_000 },
					});
					const ready = item === cases[0];
					expect(result.result.outcome, item.name).toBe(ready ? "page-rendered" : "inconclusive");
					expect(result.botDeploymentListInspected, item.name).toBe(item.inspected);
					if (ready) expect(result.coverage).toEqual({ interactions: "complete", responses: "complete" });
				}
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
	"records and verifies dismissal of the survey 405 notification before continuing",
	async () => {
		const controller = new AbortController();
		const path = "/web/workspaces/security-dashboard";
		const methodRefusal = "/api/web/survey-refusal-fixture";
		let behavior = "delayed";
		const forwarded: string[] = [];
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async (url, init) => {
				const target = new URL(String(url)).pathname;
				forwarded.push(`${init?.method} ${target}`);
				if (target !== path) return new Response(null, { status: 404 });
				return new Response(
					`<style>
						vs-stellar-error-notification { position: fixed; right: 16px; bottom: 16px; display: block; }
						vsui-toast-notification { display: block; background: white; }
					</style>
					<main aria-busy="true"><h1>Security Dashboard</h1>
						<button id="details" role="tab" aria-selected="false" aria-controls="panel">Details</button>
						<div id="panel" role="tabpanel" hidden>Dashboard details</div>
					</main>
					<script>
						const behavior = ${JSON.stringify(behavior)};
						fetch(${JSON.stringify(methodRefusal)}, { method: "POST" }).then(async reply => {
							const notification = document.createElement("vs-stellar-error-notification");
							notification.className = "ng-animating";
							notification.innerHTML = '<vsui-toast-notification><strong></strong><p></p>' +
								'<button type="button" class="close-notification">' +
								'<i class="close-notification-icon vsi-close_xs">×</i></button>' +
								'<button type="button">More</button><button type="button">Copy</button></vsui-toast-notification>';
							notification.querySelector("strong").textContent = ` +
						`"Http failure response: " + reply.status + " Method Not Allowed";` +
						`
							notification.querySelector("p").textContent = behavior === "unrelated" ? "Another error." : await reply.text();
							notification.querySelector(".close-notification").onclick = () => {
								if (notification.classList.contains("ng-animating") || behavior === "stuck") return;
								setTimeout(() => notification.remove(), 350);
							};
							document.body.append(notification);
							document.querySelector("main").removeAttribute("aria-busy");
							setTimeout(() => notification.classList.remove("ng-animating"), 450);
						});
						details.onclick = () => {
							if (behavior === "delayed" && document.querySelector("vsui-toast-notification")) return;
							details.setAttribute("aria-selected", "true");
							panel.hidden = false;
						};
					</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix: "",
						path,
						template: path,
						catalog,
						mode: "direct",
						signal: controller.signal,
						timeout: { navigation: 4_000, action: 4_000 },
					});
				};
				const recovered = await visit();
				expect(recovered.toastRecoveries).toEqual([
					{
						action: "navigation",
						phase: "readiness",
						dismissAttempts: 1,
						verifiedDismissals: 1,
						remaining: 0,
						cleared: true,
					},
				]);
				expect(recovered.requests).toContainEqual(
					expect.objectContaining({ method: "POST", status: 405, refusedPath: methodRefusal }),
				);
				expect(recovered.readiness).toContainEqual(
					expect.objectContaining({ signal: "selected-panel", settled: true }),
				);
				expect(recovered.coverage).toEqual({ interactions: "complete", responses: "complete" });

				behavior = "unrelated";
				const ignored = await visit();
				expect(ignored.toastRecoveries).toBeUndefined();
				expect(await browser.page.evaluate('Boolean(document.querySelector("vsui-toast-notification"))')).toBe(
					true,
				);
				expect(ignored.coverage.interactions).toBe("complete");

				behavior = "stuck";
				const unresolved = await visit();
				expect(unresolved.toastRecoveries).toEqual([
					{
						action: "navigation",
						phase: "readiness",
						dismissAttempts: 1,
						verifiedDismissals: 0,
						remaining: 1,
						cleared: false,
					},
				]);
				expect(unresolved.coverage.responses).toBe("gap");
				expect(unresolved.readiness.some(step => step.signal === "selected-panel")).toBe(false);
				expect(forwarded.some(request => request === `GET ${path}`)).toBe(true);
				expect(forwarded.every(request => request.startsWith("GET ") && !request.endsWith(methodRefusal))).toBe(
					true,
				);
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
	"requires a visible Malicious Users view in addition to its inspected event read",
	async () => {
		const controller = new AbortController();
		const path = "/web/workspaces/web-app-and-api-protection/namespaces/default/overview/security/malicious-users";
		const endpoint = "/api/data/namespaces/default/app_security/events/aggregation";
		let currentPage = () => "";
		let showView = false;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			waapReport: { path, currentPage: () => currentPage() },
			fetch: (async url => {
				if (new URL(String(url)).pathname === endpoint) return Response.json({});
				const body = JSON.stringify({
					aggs: {},
					namespace: "default",
					query: "",
					start_time: "2026-12-30T12:00:00Z",
					end_time: "2026-12-31T12:00:00Z",
				});
				return new Response(
					`<main>${showView ? '<volterra-app-and-apis-malicious-users style="display:block">Fixture view</volterra-app-and-apis-malicious-users>' : ""}
					<script>fetch("${endpoint}", { method: "POST", headers: { "content-type": "application/json" }, body: ${JSON.stringify(body)} });</script></main>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				currentPage = () => browser.page.url();
				const visit = () =>
					visitSurveyPage({
						page: browser.page,
						proxy,
						prefix: "",
						path,
						template: path,
						catalog,
						mode: "direct",
						signal: controller.signal,
						discover: false,
						timeout: { navigation: 3000, action: 1000 },
					});
				const shell = await visit();
				expect(shell.exactWaapReads).toBe(1);
				expect(shell.result.outcome).toBe("inconclusive");
				showView = true;
				await browser.page.goto("about:blank");
				const view = await visit();
				expect(view.exactWaapReads).toBe(1);
				expect(view.result.outcome).toBe("page-rendered");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	20_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"verifies the filtered Audit Logs view only after both scoped reads and the rendered filter tag",
	async () => {
		const controller = new AbortController();
		const path = `${AUDIT_LOGS};dateTime=604800;logsFilter=${surveyFilter}`;
		const prefix = "/managed_tenant/example";
		const [query, aggregation] = auditLogQueryPaths(prefix);
		let pageUrl = () => "";
		let showFilter = true;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			auditLogReport: { path, currentPage: () => pageUrl() },
			fetch: (async url => {
				const pathname = new URL(String(url)).pathname;
				if (pathname === query || pathname === aggregation) return Response.json({});
				if (pathname !== prefix + AUDIT_LOGS) return new Response(null, { status: 404 });
				const end = Date.now();
				const body = {
					namespace: "system",
					query: `{req_id="${surveyFilterValue}"}`,
					start_time: new Date(end - 604_800_000).toISOString(),
					end_time: new Date(end).toISOString(),
				};
				return new Response(
					`<main><ves-audit-log><ves-audit-logs-nav><button>Last 7 days</button>${
						showFilter
							? '<vsui-tag class="vsui-label-selection__tag-value"><span class="tag-content">' +
								surveyFilterValue +
								"</span></vsui-tag>"
							: ""
					}</ves-audit-logs-nav><ves-audit-log-table><p>Audit events</p></ves-audit-log-table></ves-audit-log>
					<script>for (const [endpoint,body] of ${JSON.stringify([
						[query, { ...body, sort: "DESCENDING", aggs: {} }],
						[aggregation, { ...body, aggs: { dateAggregation_auto: { date_aggregation: { step: "auto" } } } }],
					])}) fetch(endpoint,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});</script></main>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				pageUrl = () => browser.page.url();
				const visit = () =>
					visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path,
						template: path,
						catalog,
						mode: "managed_support",
						signal: controller.signal,
						discover: false,
						timeout: { navigation: 4500, action: 1000 },
					});
				const complete = await visit();
				expect(complete.exactAuditLogReads).toBe(2);
				expect(complete.result.outcome).toBe("page-rendered");
				showFilter = false;
				await browser.page.goto("about:blank");
				const missing = await visit();
				expect(missing.exactAuditLogReads).toBe(2);
				expect(missing.result.outcome).toBe("inconclusive");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	20_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"verifies Bot Policy markers and an alias using the exact scoped list",
	async () => {
		const controller = new AbortController();
		const prefix = "/managed_tenant/example";
		const base = "/web/workspaces/bot-defense/namespaces/default/manage";
		const alias = `${base}/applications`;
		const endpoint = `${base}/bot-policies/endpoint-policy`;
		const list = `${prefix}/api/shape/bot/namespaces/default/bot_endpoint_policys?report_fields=`;
		let landing = endpoint;
		let hasPanel = true;
		let read = list;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async url => {
				const path = new URL(String(url)).pathname;
				if (path.startsWith(`${prefix}/api/`)) return Response.json({ items: [] });
				if (path === prefix + alias)
					return new Response(null, { status: 302, headers: { Location: prefix + landing } });
				const panel = hasPanel
					? "<volterra-bot-defense-bot-policies><volterra-common-bot-policy-table-wrapper>Scope panel</volterra-common-bot-policy-table-wrapper></volterra-bot-defense-bot-policies>"
					: "";
				return new Response(
					`<main><h1>Bot and Risk Management</h1>${panel}<script>fetch("${read}");</script></main>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const check = async (path: string) => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path,
						template: path,
						catalog,
						mode: "managed_support",
						signal: controller.signal,
						discover: false,
						timeout: { navigation: 2500, action: 1000 },
					});
				};
				expect((await check(endpoint)).result.outcome).toBe("page-rendered");
				expect((await check(alias)).result).toMatchObject({ outcome: "redirect", landing: endpoint });
				hasPanel = false;
				expect((await check(endpoint)).result.outcome).toBe("inconclusive");
				hasPanel = true;
				read = list.replace("default", "elsewhere");
				expect((await check(endpoint)).result.outcome).toBe("inconclusive");
				read = `${list}&namespace=elsewhere`;
				expect((await check(endpoint)).result.outcome).toBe("inconclusive");
				read = list;
				landing = endpoint.replace("default", "elsewhere");
				expect((await check(alias)).result.outcome).toBe("inconclusive");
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
	"reopens a managed Bot Defense Applications alias in its requested namespace",
	async () => {
		const controller = new AbortController();
		const prefix = "/managed_tenant/example";
		const base = "/web/workspaces/bot-defense/namespaces/{ns}/manage";
		const aliasTemplate = base + "/applications";
		const endpointTemplate = base + "/bot-policies/endpoint-policy";
		const endpoint = endpointTemplate.replace("{ns}", "demo");
		const defaultEndpoint = endpointTemplate.replace("{ns}", "default");
		const alias = aliasTemplate.replace("{ns}", "demo");
		const read = (namespace: string) =>
			`${prefix}/api/shape/bot/namespaces/${namespace}/bot_endpoint_policys?report_fields=`;
		const catalogue = new SurveyCatalog(
			{
				routes: [aliasTemplate, endpointTemplate].map(template => ({ template, labels: [], kinds: [] })),
				controls: [],
			},
			"demo",
		);
		let selectedReadStatus = 200;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async url => {
				const address = new URL(String(url));
				if (address.pathname + address.search === read("demo"))
					return Response.json({ items: [] }, { status: selectedReadStatus });
				if (address.pathname + address.search === read("default")) return Response.json({ items: [] });
				const misdirected = address.pathname === prefix + alias;
				if (!misdirected && address.pathname !== prefix + endpoint) return new Response(null, { status: 404 });
				const move = misdirected
					? `history.replaceState(null, "", ${JSON.stringify(prefix + defaultEndpoint)});`
					: "";
				return new Response(
					`<main><volterra-bot-defense-bot-policies><volterra-common-bot-policy-table-wrapper>
						Endpoint Policy
					</volterra-common-bot-policy-table-wrapper></volterra-bot-defense-bot-policies></main>
					<script>${move}fetch(${JSON.stringify(read(misdirected ? "default" : "demo"))});</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path: alias,
						template: aliasTemplate,
						catalog: catalogue,
						mode: "managed_support",
						discover: false,
						signal: controller.signal,
						timeout: { navigation: 3500, action: 2000 },
					});
				};
				const recovered = await visit();
				expect(recovered).toMatchObject({
					result: { outcome: "redirect", landing: endpointTemplate },
					coverage: { responses: "complete" },
					privateLandingPath: prefix + endpoint,
					botPolicyListInspected: true,
					botPolicyScopeRecoveries: 1,
				});
				expect(recovered.discovered).toEqual([]);
				selectedReadStatus = 503;
				expect(await visit()).toMatchObject({
					result: { outcome: "inconclusive" },
					botPolicyListInspected: false,
				});
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	20_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"records missing Bot Coverage fixtures only on an exact empty report with a verified inventory",
	async () => {
		const controller = new AbortController();
		const prefix = "/managed_tenant/fixture";
		const path = "/web/workspaces/bot-defense/namespaces/default/report/protection-coverage-report";
		const alternate = path.replace("/default/", "/other/");
		let inventory: { status: number; body: unknown; retryAfter?: string } = { status: 200, body: { items: [] } };
		let showPanel = true;
		let showCoverageMarker = false;
		let redirect = false;
		let documents = 0;
		let refusedPath: string | undefined;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async url => {
				const pathname = new URL(String(url)).pathname;
				if (pathname === prefix + path && redirect)
					return new Response(null, { status: 302, headers: { Location: prefix + alternate } });
				if (pathname !== prefix + path && pathname !== prefix + alternate)
					return new Response(null, { status: 404 });
				documents++;
				const panel = showPanel
					? "<vs-stellar-bot-defense-protection-coverage-report><volterra-bot-defense-no-applications>No applications</volterra-bot-defense-no-applications></vs-stellar-bot-defense-protection-coverage-report>"
					: "<h2>No applications</h2>";
				const refusal = refusedPath
					? `<script>
						fetch(${JSON.stringify(refusedPath)}, {method:"POST"}).then(response => {
							if (response.status === 405) document.body.insertAdjacentHTML("beforeend",
								"<vs-stellar-error-notification><vsui-toast-notification>405 Method Not Allowed Console survey request method refused.</vsui-toast-notification></vs-stellar-error-notification>");
						});
					</script>`
					: "";
				const title = showCoverageMarker ? "Protection Coverage Report" : "Bot Defense";
				return new Response(`<main><h1>${title}</h1>${panel}</main>${refusal}`, {
					headers: { "content-type": "text/html" },
				});
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const open = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path,
						template: path,
						catalog,
						mode: "managed_support",
						signal: controller.signal,
						discover: false,
						timeout: { navigation: 2000, action: 1000 },
						inventoryContext: {
							tenant: "fixture",
							tenantId: "private-tenant",
							client: {
								readConsoleInventory: async (_id, namespace) => {
									expect(namespace).toBe("default");
									return inventory;
								},
							},
						},
					});
				};
				const missing = await open();
				expect(missing.result.outcome).toBe("fixture-unavailable");
				expect(missing.botCoverageInventory).toMatchObject({ status: 200, empty: true });
				refusedPath = `${prefix}/api/shape/bot/namespaces/default/reporting/endpoint/categories`;
				const expectedRefusal = await open();
				expect(expectedRefusal.result.outcome).toBe("fixture-unavailable");
				expect(expectedRefusal.coverage.responses).toBe("complete");
				refusedPath = `${prefix}/api/config/namespaces/default/unrelated`;
				const unexpectedRefusal = await open();
				expect(unexpectedRefusal.result.outcome).toBe("inconclusive");
				expect(unexpectedRefusal.coverage.responses).toBe("gap");
				refusedPath = undefined;
				showPanel = false;
				expect((await open()).result.outcome).toBe("inconclusive");
				showPanel = true;
				redirect = true;
				expect((await open()).result.outcome).toBe("inconclusive");
				redirect = false;
				const applications = [{ name: "eligible", namespace: "default" }];
				inventory = { status: 200, body: { items: applications } };
				expect((await open()).result.outcome).toBe("inconclusive");
				showCoverageMarker = true;
				refusedPath = prefix + "/api/shape/bot/namespaces/default/v2/reporting/endpoint/summary";
				expect(await open()).toMatchObject({
					result: { outcome: "policy-blocked", landing: path, botCoveragePolicyBoundary: true },
					coverage: { responses: "complete" },
				});
				inventory = { status: 200, body: { items: applications, partial: true } };
				expect((await open()).result.outcome).toBe("inconclusive");
				inventory = { status: 200, body: { items: [], partial: true } };
				expect((await open()).result.outcome).toBe("inconclusive");
				inventory = { status: 403, body: null };
				expect((await open()).result.outcome).toBe("inconclusive");
				const priorDocuments = documents;
				inventory = { status: 429, body: null, retryAfter: "120" };
				expect((await open()).result).toMatchObject({ outcome: "rate-limited", retryAfterMs: 120_000 });
				expect(documents).toBe(priorDocuments);
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	25_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"inspects each CDN Performance metrics response independently of the report landing",
	async () => {
		const controller = new AbortController();
		const prefix = "/managed_tenant/fixture";
		const path = "/web/workspaces/content-delivery-network/namespaces/default/monitoring/performance";
		const endpoint = `${prefix}/api/cdn/namespaces/default/cdn_loadbalancer/metrics`;
		const catalogue = new SurveyCatalog({
			routes: [{ template: path, kinds: [], labels: ["CDN Performance"] }],
			controls: [],
		});
		const reads = ["HTTP_VERSION", "TLS_VERSION"].map(group => ({
			namespace: "default",
			start_time: "1700000000",
			end_time: "1700000900",
			filter: [],
			field_selector: ["REQUEST_TOTAL_SUM"],
			group_by: [group],
			step: "900s",
		}));
		let sendReads = true;
		let failOne = false;
		let currentPage: () => string | undefined = () => undefined;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: { path, currentPage: () => currentPage() },
			fetch: (async (url, init) => {
				const route = new URL(String(url)).pathname;
				if (route === endpoint) {
					const body = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array));
					return failOne && body.group_by[0] === "TLS_VERSION"
						? new Response("{", { headers: { "content-type": "application/json" } })
						: Response.json({ series: [] });
				}
				if (route !== prefix + path) return new Response(null, { status: 404 });
				const script = sendReads
					? "<script>for (const body of " +
						JSON.stringify(reads) +
						") fetch(" +
						JSON.stringify(endpoint) +
						', {method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(body)}).then(r => r.text());</script>'
					: "";
				return new Response(`<main><h1>CDN Performance</h1></main>${script}`, {
					headers: { "content-type": "text/html" },
				});
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			currentPage = () => browser.page.url();
			try {
				const visit = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path,
						template: path,
						catalog: catalogue,
						mode: "managed_support",
						signal: controller.signal,
						timeout: { navigation: 5000, action: 2500 },
						discover: false,
					});
				};
				const verified = await visit();
				expect(verified.result.outcome).toBe("page-rendered");
				expect(verified).toMatchObject({
					cdnReadsRequested: 2,
					cdnReadsInspected: 2,
					coverage: { responses: "complete" },
				});
				failOne = true;
				expect(await visit()).toMatchObject({
					cdnReadsRequested: 2,
					cdnReadsInspected: 1,
					coverage: { responses: "gap" },
				});
				sendReads = false;
				expect(await visit()).toMatchObject({
					cdnReadsRequested: 0,
					cdnReadsInspected: 0,
					coverage: { responses: "complete" },
				});
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	15_000,
);
test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each([
	["", "direct"],
	["/managed_tenant/fixture", "managed_support"],
] as const)(
	"documents the reserved CDN Performance namespace fallback (%s)",
	async (prefix, mode) => {
		const controller = new AbortController();
		const template = "/web/workspaces/content-delivery-network/namespaces/{ns}/monitoring/performance";
		const defaultPanel = template.replace("{ns}", "default");
		const endpoint = prefix + "/api/cdn/namespaces/default/cdn_loadbalancer/metrics";
		let requestMetric = true;
		const forwarded: string[] = [];
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			fetch: (async (url, init) => {
				forwarded.push(init?.method ?? "GET");
				const path = new URL(String(url)).pathname.slice(prefix.length);
				if (!path.startsWith("/web/workspaces/content-delivery-network/"))
					return new Response(null, { status: 404 });
				const request = requestMetric
					? `fetch(${JSON.stringify(endpoint)}, {method:"POST", headers:{"content-type":"application/json"}, body:"{}"});`
					: "";
				return new Response(
					"<main><h1>Content Delivery Network</h1><h2>Delivery Resources</h2>" +
						'<vsui-breadcrumbs><span class="breadcrumb-item-title">Performance</span></vsui-breadcrumbs></main>' +
						`<script>history.replaceState(null, "", ${JSON.stringify(prefix + defaultPanel)});${request}</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = async (namespace: string) => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						template,
						path: template.replace("{ns}", namespace),
						catalog,
						mode,
						signal: controller.signal,
						discover: false,
						timeout: { navigation: 2_500, action: 2_500 },
					});
				};
				for (const namespace of ["shared", "system"]) {
					const result = await visit(namespace);
					expect(result.result).toEqual({
						outcome: "unavailable",
						landing: defaultPanel,
						cdnDefaultNamespaceBoundary: true,
					});
					expect(result.cdnReadsInspected).toBe(0);
					expect(result.coverage.responses).toBe("complete");
				}
				expect((await visit("team")).result.outcome).toBe("inconclusive");
				requestMetric = false;
				expect((await visit("system")).result.outcome).toBe("inconclusive");
				expect(forwarded).not.toContain("POST");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	20_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"verifies the Transit Usage interface list and both inspected JSON reads",
	async () => {
		const controller = new AbortController();
		const prefix = "/managed_tenant/fixture";
		const [metrics, peers] = transitUsageReadPaths(prefix);
		const catalog = new SurveyCatalog({
			routes: [TRANSIT_USAGE, TRANSIT_USAGE_LANDING].map(template => ({ template, labels: [], kinds: [] })),
			controls: [],
		});
		const requests = [
			[
				metrics,
				{
					namespace: "system",
					start_time: "1700000000",
					end_time: "1700086400",
					step: "15m",
					group_by: ["CIRCUIT_ID"],
					field_selector: [
						"IN_THROUGHPUT_BYTES",
						"OUT_THROUGHPUT_BYTES",
						"IN_THROUGHPUT_PACKETS",
						"OUT_THROUGHPUT_PACKETS",
					],
				},
			],
			[peers, { namespace: "system" }],
		];
		let currentPage: () => string | undefined = () => undefined;
		let reportStatus = 200;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: { path: TRANSIT_USAGE, currentPage: () => currentPage() },
			fetch: (async url => {
				const path = new URL(String(url)).pathname;
				if (path === metrics || path === peers)
					return Response.json({ items: [] }, { status: path === metrics ? reportStatus : 200 });
				if (path === prefix + TRANSIT_USAGE)
					return new Response(null, { status: 302, headers: { location: prefix + TRANSIT_USAGE_LANDING } });
				if (path !== prefix + TRANSIT_USAGE_LANDING) return new Response(null, { status: 404 });
				return new Response(
					'<nav aria-label="Breadcrumb"><a href="/web/home">Routed DDoS</a><a href="/web/home">Secure Backbone</a><a href="/web/home">Traffic Usage</a></nav>' +
						"<main><table><thead><tr><th>Name</th><th>Outbound Traffic (bps)</th><th>Inbound Traffic (bps)</th></tr></thead></table></main>" +
						"<script>for (const [url, body] of " +
						JSON.stringify(requests) +
						') fetch(url, {method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(body)}).then(reply => reply.text());</script>',
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			currentPage = () => browser.page.url();
			try {
				const visit = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path: TRANSIT_USAGE,
						template: TRANSIT_USAGE,
						catalog,
						mode: "managed_support",
						signal: controller.signal,
						discover: false,
						timeout: { navigation: 4000, action: 2000 },
					});
				};
				expect(await visit()).toMatchObject({
					result: { outcome: "redirect", landing: TRANSIT_USAGE_LANDING },
					exactTransitUsageReads: 2,
					coverage: { responses: "complete" },
				});
				reportStatus = 503;
				expect(await visit()).toMatchObject({
					result: { outcome: "inconclusive" },
					exactTransitUsageReads: 1,
					coverage: { responses: "gap" },
				});
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	15_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each([
	["/web/workspaces/big-ip-utilities/notifications/alerts", "system"],
	["/web/workspaces/bot-defense/namespaces/fixture/notifications/alerts", "fixture"],
	["/web/workspaces/content-delivery-network/namespaces/fixture/notifications/alerts", "fixture"],
])(
	"verifies Alerts History only after inspecting its aggregation (%s)",
	async (template, namespace) => {
		const controller = new AbortController();
		const prefix = "/managed_tenant/fixture";
		const history = `${template};scope=all`;
		const path = namespace === "system" ? history : template;
		const endpoint = `${prefix}/api/data/namespaces/${namespace}/alerts/history/aggregation`;
		let currentPage: () => string | undefined = () => undefined;
		let valid = true;
		let allSelected = true;
		const body = JSON.stringify({
			namespace,
			filter: "",
			start_time: "2026-12-31T22:30:00Z",
			end_time: template.includes("/bot-defense/") ? "2026-12-31T23:30:00Z" : "2026-12-31T22:35:00Z",
			aggs: {
				dateAggregation_auto: {
					date_aggregation: {
						step: "auto",
						sub_aggs: { SEVERITY_: { field_aggregation: { field: "SEVERITY" } } },
					},
				},
			},
		});
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: { path, currentPage: () => currentPage() },
			fetch: (async url => {
				const route = new URL(String(url)).pathname;
				if (route === endpoint) return Response.json({}, { status: valid ? 200 : 503 });
				if (route !== prefix + template) return new Response(null, { status: 404 });
				return new Response(
					`<main><h1>Alerts</h1><button role="tab" aria-selected="${allSelected}">All Alerts</button></main>
					<script>if (location.pathname.endsWith(";scope=all")) fetch(${JSON.stringify(endpoint)}, { method:"POST", headers:{"content-type":"application/json"},
						body:${JSON.stringify(body)} }).then(reply => reply.json());</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			currentPage = () => browser.page.url();
			try {
				const visit = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path,
						template,
						catalog,
						mode: "managed_support",
						signal: controller.signal,
						timeout: { navigation: 3500, action: 2500 },
						discover: false,
					});
				};
				const verified = await visit();
				expect(verified.result.outcome).toBe("page-rendered");
				expect(verified.alertsHistoryInspected).toBe(true);
				expect(verified.coverage.responses).toBe("complete");
				if (template.includes("/content-delivery-network/")) {
					expect(verified.readiness).toContainEqual(
						expect.objectContaining({
							signal: "alerts-history-and-selected-tab",
							settled: true,
						}),
					);
					allSelected = false;
					expect((await visit()).result.outcome).toBe("inconclusive");
					allSelected = true;
				}
				valid = false;
				const failed = await visit();
				expect(failed.result.outcome).toBe("inconclusive");
				expect(failed.alertsHistoryInspected).toBe(false);
				expect(failed.coverage.responses).toBe("gap");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	15_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each(["default", "shared"] as const)(
	"verifies a Client-Side Defense alias only after the canonical list and scoped read are visible (%s)",
	async namespace => {
		const controller = new AbortController();
		const prefix = "/managed_tenant/fixture";
		const base = `/web/workspaces/client-side-defense/namespaces/${namespace}/monitoring`;
		const alias = `${base}/form-fields`;
		const path = `${alias}/list`;
		const endpoint = `${prefix}/api/shape/csd/namespaces/${namespace}/formFields`;
		const catalogue = new SurveyCatalog({
			routes: [alias, path].map(page => ({
				template: page.replace(`/namespaces/${namespace}/`, "/namespaces/{ns}/"),
				kinds: [],
				labels: [],
			})),
			controls: [],
		});
		let currentPage: () => string | undefined = () => undefined;
		let marker = "Form Fields";
		const body = JSON.stringify({
			start_time: "1798670100",
			end_time: "1798756500",
			page_size: 50,
			page_number: 1,
			page_token: "",
		});
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: { path: alias, currentPage: () => currentPage() },
			fetch: (async url => {
				const route = new URL(String(url)).pathname;
				if (route === endpoint) return Response.json({ items: [] });
				if (route === prefix + alias)
					return new Response(null, { status: 302, headers: { location: prefix + path } });
				if (route !== prefix + path) return new Response(null, { status: 404 });
				return new Response(
					`<nav aria-label="Breadcrumb"><a href="/web/home">Client-Side Defense</a><a aria-current="page">${marker}</a></nav>
						<main><h1>Monitoring</h1></main>
						<script>fetch(${JSON.stringify(endpoint)}, { method:"POST", headers:{"content-type":"application/json"},
							body:${JSON.stringify(body)} }).then(reply => reply.json());</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			currentPage = () => browser.page.url();
			try {
				const visit = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path: alias,
						template: alias.replace(`/namespaces/${namespace}/`, "/namespaces/{ns}/"),
						catalog: catalogue,
						mode: "managed_support",
						signal: controller.signal,
						timeout: { navigation: 3500, action: 2500 },
						discover: false,
					});
				};
				const verified = await visit();
				expect(verified.result).toMatchObject({
					outcome: "redirect",
					landing: path.replace(`/namespaces/${namespace}/`, "/namespaces/{ns}/"),
				});
				expect(verified.csdListInspected).toBe(true);
				expect(verified.coverage.responses).toBe("complete");
				marker = "Unrelated";
				expect((await visit()).result.outcome).toBe("inconclusive");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	15_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"requires the scoped List Scripts response on the Client-Side Defense Script List",
	async () => {
		const controller = new AbortController();
		const alias = "/web/workspaces/client-side-defense/namespaces/default/monitoring/script-list";
		const path = alias + "/list";
		const endpoint = "/api/shape/csd/namespaces/default/scripts";
		const catalogue = new SurveyCatalog({
			routes: [alias, path].map(template => ({ template, kinds: [], labels: [] })),
			controls: [],
		});
		const body = JSON.stringify({
			start_time: "1798670100",
			end_time: "1798756500",
			page_size: 50,
			page_number: 1,
			page_token: "",
		});
		let currentPage: () => string | undefined = () => undefined;
		let status = 200;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: { path: alias, currentPage: () => currentPage() },
			fetch: (async url => {
				const route = new URL(String(url)).pathname;
				if (route === endpoint) return Response.json({ scripts: [] }, { status });
				if (route === alias) return new Response(null, { status: 302, headers: { location: path } });
				if (route !== path) return new Response(null, { status: 404 });
				return new Response(
					`<nav aria-label="Breadcrumb"><a aria-current="page">Script List</a></nav>
						<script>fetch(${JSON.stringify(endpoint)}, { method: "POST", headers: { "content-type": "application/json" },
							body: ${JSON.stringify(body)} }).then(reply => reply.json());</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			currentPage = () => browser.page.url();
			try {
				const visit = async (target = alias) => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix: "",
						path: target,
						template: target,
						catalog: catalogue,
						mode: "direct",
						signal: controller.signal,
						timeout: { navigation: 3500, action: 2500 },
						discover: false,
					});
				};
				expect(await visit()).toMatchObject({
					result: { outcome: "redirect", landing: path },
					coverage: { responses: "complete" },
					csdScriptReadsRequested: 1,
					csdScriptReadsInspected: 1,
				});
				expect(await visit(path)).toMatchObject({
					result: { outcome: "page-rendered" },
					csdScriptReadsInspected: 1,
				});
				status = 503;
				expect(await visit()).toMatchObject({
					result: { outcome: "inconclusive" },
					csdScriptReadsRequested: 1,
					csdScriptReadsInspected: 0,
				});
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	12_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"inspects each Client-Side Defense dashboard response when charts share an endpoint",
	async () => {
		const controller = new AbortController();
		const prefix = "/managed_tenant/fixture";
		const path = "/web/workspaces/client-side-defense/namespaces/default/monitoring/dashboard";
		const endpoint = prefix + "/api/shape/csd/namespaces/default/detectedDomains";
		const catalogue = new SurveyCatalog({
			routes: [{ template: path, labels: ["Dashboard"], kinds: [] }],
			controls: [],
		});
		let address: () => string | undefined = () => undefined;
		let requested = 0;
		let failSecond = false;
		const payload = JSON.stringify({
			start_time: "1700000000",
			end_time: "1700086400",
			page_size: 50,
			page_number: 1,
			page_token: "",
			risk: "high",
		});
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: { path, currentPage: () => address() },
			fetch: (async url => {
				if (new URL(String(url)).pathname === endpoint) {
					requested++;
					return Response.json({ items: [] }, { status: failSecond && requested === 2 ? 503 : 200 });
				}
				return new Response(
					"<main><h1>Dashboard</h1></main><script>for(let i=0;i<2;i++)fetch(" +
						JSON.stringify(endpoint) +
						',{method:"POST",headers:{"content-type":"application/json"},body:' +
						JSON.stringify(payload) +
						"}).then(response=>response.text());</script>",
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			address = () => browser.page.url();
			try {
				const visit = async () => {
					await browser.page.goto("about:blank");
					requested = 0;
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path,
						template: path,
						catalog: catalogue,
						mode: "managed_support",
						signal: controller.signal,
						discover: false,
						timeout: { navigation: 4000, action: 1500 },
					});
				};
				expect(await visit()).toMatchObject({
					result: { outcome: "page-rendered" },
					csdDashboardReadsRequested: 2,
					csdDashboardReadsInspected: 2,
					coverage: { responses: "complete" },
				});
				failSecond = true;
				expect(await visit()).toMatchObject({
					result: { outcome: "page-rendered" },
					csdDashboardReadsRequested: 2,
					csdDashboardReadsInspected: 1,
					coverage: { responses: "gap" },
				});
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	15000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each([
	["offscreen", 1603, ""],
	[
		"covered by a narrow layout",
		805,
		'<style>.cover{position:fixed;left:770px;top:25px;width:240px;height:150px;z-index:5}@media(min-width:1201px){.cover{display:none}}</style><div class="cover"></div>',
	],
])(
	"widens the survey viewport when the target tab is %s",
	async (_geometry, left, overlay) => {
		const controller = new AbortController();
		const path = "/web/workspaces/example/summary";
		const catalogue = new SurveyCatalog({
			routes: [{ template: path, labels: ["Summary"], kinds: [] }],
			controls: [],
		});
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async url =>
				new URL(String(url)).pathname !== path
					? new Response(null, { status: 404 })
					: new Response(
							overlay +
								'<main><h1>Summary</h1><button role="tab" aria-controls="display" aria-selected="false" ' +
								'style="position:fixed;left:' +
								left +
								"px;top:40px\" onclick=\"this.setAttribute('aria-selected','true');" +
								"document.getElementById('display').hidden=false\">Details</button>" +
								'<section id="display" role="tabpanel" hidden><h2>Read-only details</h2></section></main>',
							{ headers: { "content-type": "text/html" } },
						)) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				await browser.page.setViewport({ width: 1050, height: 687 });
				const visit = await visitSurveyPage({
					page: browser.page,
					proxy,
					prefix: "",
					path,
					template: path,
					catalog: catalogue,
					mode: "direct",
					signal: controller.signal,
					timeout: { navigation: 4000, action: 4500 },
				});
				expect(visit).toMatchObject({
					result: { outcome: "page-rendered" },
					widenedViewport: true,
					coverage: { interactions: "complete", responses: "complete" },
				});
				expect(visit.readiness.some(step => step.signal === "selected-panel" && step.settled)).toBe(true);
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	15000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"records the Console router's exact unavailable destination for a verified namespace alias",
	async () => {
		const controller = new AbortController();
		const prefix = "/managed_tenant/fixture";
		const path = NAMESPACE_DETAIL_TEMPLATE.replace("{name}", "fixture");
		let destination = "/web/page_not_found";
		const catalogue = new SurveyCatalog({
			routes: [{ template: NAMESPACE_DETAIL_TEMPLATE, labels: [], kinds: [], object_view: true }],
			controls: [],
		});
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async url => {
				if (new URL(String(url)).pathname === prefix + path)
					return new Response(null, { status: 302, headers: { location: prefix + destination } });
				return new Response("<main><h1>Console</h1></main>", { headers: { "content-type": "text/html" } });
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path,
						template: NAMESPACE_DETAIL_TEMPLATE,
						subject: { kind: "namespace", namespace: "fixture", name: "fixture" },
						catalog: catalogue,
						mode: "managed_support",
						signal: controller.signal,
						discover: false,
						timeout: { navigation: 3000, action: 1500 },
					});
				};
				expect(await visit()).toMatchObject({
					result: { outcome: "unavailable" },
					coverage: { responses: "complete" },
				});
				destination = "/web/workspaces/admin/other";
				expect((await visit()).result.outcome).toBe("subject-unconfirmed");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	15_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each([
	{ namespace: "default", fixtureNamespace: "shared", tab: "config_map", label: "Config Maps" },
	{ namespace: "fixture-scope", fixtureNamespace: "fixture-scope", tab: "config_map", label: "Config Maps" },
	{ namespace: "fixture-scope", fixtureNamespace: "fixture-scope", tab: "deployment", label: "Deployments" },
])(
	"inspects the Virtual Sites inventory and the exact named tab (%s)",
	async ({ namespace, fixtureNamespace, tab, label }) => {
		const controller = new AbortController();
		const prefix = "/managed_tenant/fixture";
		const template = `/web/workspaces/distributed-apps/namespaces/${namespace === "default" ? "default" : "{ns}"}/applications/virtual_sites/{name}/${tab}`;
		const path = template.replace("{name}", "fixture").replace("{ns}", namespace);
		const inventory = `${prefix}/api/config/namespaces/${namespace}/virtual_sites`;
		const objectPath = path.slice(0, path.lastIndexOf("/"));
		const listPath = objectPath.slice(0, objectPath.lastIndexOf("/"));
		const catalogue = new SurveyCatalog({
			routes: [{ template, labels: [], kinds: [], object_view: true }],
			controls: [],
		});
		let navigation = path;
		const sibling = objectPath + "/site_map";
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async url => {
				const target = new URL(String(url)).pathname;
				if (target === inventory) return Response.json({ items: [] });
				if (target === prefix + listPath)
					return new Response(
						'<main><a href="' +
							prefix +
							objectPath +
							'">Selected site</a></main>' +
							"<script>fetch(" +
							JSON.stringify(inventory) +
							").then(response => response.text())</script>",
						{ headers: { "content-type": "text/html" } },
					);
				if (target !== prefix + path) return new Response(null, { status: 404 });
				return new Response(
					'<main><nav><a href="' +
						prefix +
						navigation +
						'">' +
						label +
						"</a></nav>" +
						(namespace === "default"
							? ""
							: `<button role="tab" aria-selected="false" onclick="location.assign('${prefix + sibling}')">Site Map Site Map</button>`) +
						"</main>" +
						"<script>fetch(" +
						JSON.stringify(inventory) +
						").then(response => response.text())</script>",
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path,
						template,
						catalog: catalogue,
						subject: { name: "fixture", namespace: fixtureNamespace, kind: "virtual_site" },
						mode: "managed_support",
						signal: controller.signal,
						discover: namespace !== "default",
						timeout: { navigation: 3000, action: 1500 },
					});
				};
				const receipt = await visit();
				expect(receipt).toMatchObject({
					result: { outcome: "subject-verified" },
					virtualSiteInventoryInspected: true,
					privateLandingPath: prefix + path,
					coverage: { responses: "complete" },
				});
				if (namespace !== "default")
					expect(receipt.discovered).toContainEqual({ template: catalogue.normalize(sibling), path: sibling });
				navigation = path.replace("/fixture/", "/foreign/");
				expect((await visit()).result.outcome).toBe("subject-unconfirmed");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	15_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"verifies the current Support detail from its exact scoped provider response",
	async () => {
		const controller = new AbortController();
		const prefix = "/managed_tenant/fixture";
		const path = SUPPORT_DETAIL_TEMPLATE.replace("{name}", "CASE-123");
		const detailRead = prefix + "/api/web/namespaces/system/managed_client/customer_supports/CASE-123";
		const catalogue = new SurveyCatalog({
			routes: [{ template: SUPPORT_DETAIL_TEMPLATE, labels: [], kinds: [], object_view: true }],
			controls: [],
		});
		let fetched = detailRead;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async url => {
				if (new URL(String(url)).pathname !== prefix + path) return Response.json({ items: [] });
				return new Response(
					"<main><h1>Support</h1></main><script>fetch(" +
						JSON.stringify(fetched) +
						").then(reply=>reply.text());</script>",
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path,
						template: SUPPORT_DETAIL_TEMPLATE,
						catalog: catalogue,
						mode: "managed_support",
						signal: controller.signal,
						discover: false,
						subject: { name: "CASE-123", namespace: "system", kind: "support_case" },
						timeout: { navigation: 3000, action: 1500 },
					});
				};
				expect(await visit()).toMatchObject({
					result: { outcome: "subject-verified" },
					supportDetailInspected: true,
					coverage: { responses: "complete" },
				});
				fetched = detailRead.replace("CASE-123", "CASE-111");
				expect((await visit()).result.outcome).toBe("subject-unconfirmed");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	15_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"verifies the encoded Billing Usage landing and inspected daily report",
	async () => {
		const controller = new AbortController();
		const prefix = "/managed_tenant/fixture";
		const canonical = BILLING_USAGE_DETAILS + "/" + encodeURIComponent("Example – Usage") + "/details";
		const summary = prefix + BILLING_USAGE_SUMMARY_READ;
		const details = prefix + "/api/data/namespaces/system/billing/usage_details";
		const usageType = "EXAMPLE_USAGE";
		const catalogue = new SurveyCatalog({
			routes: [BILLING_USAGE_DETAILS, BILLING_USAGE_DETAIL].map(template => ({ template, labels: [], kinds: [] })),
			controls: [],
		});
		const query = { start_time: "2025-11-01T00:00:00Z", end_time: "2025-11-02T00:00:00Z" };
		const read = (endpoint: string, body: object) =>
			`fetch(${JSON.stringify(endpoint)}, {method:"POST", headers:{"content-type":"application/json"}, body:${JSON.stringify(JSON.stringify(body))}}).then(response=>response.text());`;
		let currentPage: () => string | undefined = () => undefined;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: { path: BILLING_USAGE_DETAILS, currentPage: () => currentPage() },
			billingFeatureType: name => (name === "Example – Usage" ? usageType : undefined),
			fetch: (async url => {
				const path = new URL(String(url)).pathname;
				if (path === summary)
					return Response.json({ usage_summary_items: [{ name: "Example – Usage", usage_type: usageType }] });
				if (path === details) return Response.json({ usage_detail_items: [] });
				if (path === prefix + BILLING_USAGE_DETAILS)
					return new Response(null, { status: 302, headers: { location: prefix + canonical } });
				return new Response(
					`<main><h1>Usage Details</h1></main><script>${read(summary, query)}${read(details, { ...query, filters: [{ usage_type: usageType }] })}</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			currentPage = () => browser.page.url();
			try {
				expect(
					await visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path: BILLING_USAGE_DETAILS,
						template: BILLING_USAGE_DETAILS,
						catalog: catalogue,
						mode: "managed_support",
						signal: controller.signal,
						discover: false,
						timeout: { navigation: 4000, action: 1500 },
					}),
				).toMatchObject({
					result: { outcome: "redirect", landing: BILLING_USAGE_DETAIL },
					billingSummaryInspected: true,
					billingDetailsInspected: true,
					billingReadsRequested: 2,
					billingReadsInspected: 2,
					coverage: { responses: "complete" },
				});
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	15_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each([
	["", "direct"],
	["/managed_tenant/fixture", "managed_support"],
] as const)(
	"verifies an empty HTTP Monitors panel and scoped inventory (%s)",
	async (prefix, mode) => {
		const controller = new AbortController();
		const workspace = "/web/workspaces/observability/namespaces/default/synthetic-monitors/http-monitors";
		const dashboard = workspace + "/dashboard";
		const list = workspace + "/all-monitors";
		const read = "/api/observability/synthetic_monitor/namespaces/default/v1_http_monitors";
		const requests: string[] = [];
		let status = 200;
		let incomplete = false;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async input => {
				const path = new URL(String(input)).pathname;
				requests.push(path);
				if (path === prefix + read) return Response.json({ items: [] }, { status });
				if (path !== prefix + dashboard && path !== prefix + list) return new Response(null, { status: 404 });
				return new Response(
					'<main><h1>Observability</h1><vsui-breadcrumbs><span class="breadcrumb-item-title">HTTP Monitors</span></vsui-breadcrumbs>' +
						"<vs-stellar-no-data-page><h2>No HTTP Monitors added yet</h2>" +
						'<button type="button">Add HTTP Monitor</button></vs-stellar-no-data-page></main>' +
						`<script>fetch(${JSON.stringify(prefix + read + "?report_fields=")}).then(reply => reply.text());</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = async (path: string, discover: boolean) => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path,
						template: path,
						catalog,
						mode,
						signal: controller.signal,
						discover,
						timeout: { navigation: 2_500, action: 2_500 },
						inventoryContext: {
							tenant: "fixture",
							tenantId: "private-tenant",
							client: {
								readConsoleInventory: async (id, namespace) => {
									expect(["route-9278dbe2a545de39ca0b", "route-eca3a51a40e460a9cea3"]).toContain(id);
									expect(namespace).toBe("default");
									return { status: 200, body: { items: [], ...(incomplete ? { has_more: true } : {}) } };
								},
							},
						},
					});
				};
				for (const path of [dashboard, list]) {
					for (const discover of [true, false]) {
						const result = await visit(path, discover);
						expect(result.result.outcome).toBe("page-rendered");
						expect(result.httpMonitorEmptyInventoryVerified).toBe(true);
						expect(result.httpMonitorHealthReadsRequested).toBe(0);
						expect(result.coverage).toEqual({ interactions: "complete", responses: "complete" });
					}
				}
				expect(requests.some(path => path.endsWith("/http-monitors-health"))).toBe(false);
				incomplete = true;
				expect((await visit(dashboard, false)).result.outcome).toBe("inconclusive");
				incomplete = false;
				status = 403;
				expect((await visit(dashboard, false)).result.outcome).toBe("inconclusive");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	25_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each([
	["", "direct"],
	["/managed_tenant/fixture", "managed_support"],
] as const)(
	"documents the reserved Client-Side Defense Dashboard fallback (%s)",
	async (prefix, mode) => {
		const controller = new AbortController();
		const template = "/web/workspaces/client-side-defense/namespaces/{ns}/monitoring/dashboard";
		const defaultDashboard = template.replace("{ns}", "default");
		const endpoint = prefix + "/api/shape/csd/namespaces/default/detectedDomains";
		let requestDefault = true;
		const methods: string[] = [];
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			fetch: (async (request, init) => {
				methods.push(init?.method ?? "GET");
				if (!new URL(String(request)).pathname.endsWith("/monitoring/dashboard")) {
					return new Response(null, { status: 404 });
				}
				const requestRead = requestDefault
					? `fetch(${JSON.stringify(endpoint)}, {method:"POST",headers:{"content-type":"application/json"},body:"{}"});`
					: "";
				return new Response(
					'<main><h1>Client-Side Defense</h1><vsui-breadcrumbs><span class="breadcrumb-item-title">Client-Side Defense</span>' +
						'<span class="breadcrumb-item-title">Dashboard</span></vsui-breadcrumbs>' +
						"<table><tr><th>Domain</th><th>Domain Category</th></tr></table></main>" +
						`<script>history.replaceState(null, "", ${JSON.stringify(prefix + defaultDashboard)});${requestRead}</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = async (namespace: string) => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						template,
						path: template.replace("{ns}", namespace),
						catalog,
						mode,
						signal: controller.signal,
						discover: false,
						timeout: { navigation: 2_500, action: 2_500 },
					});
				};
				for (const namespace of ["shared", "system"]) {
					const result = await visit(namespace);
					expect(result.result).toEqual({
						outcome: "unavailable",
						landing: defaultDashboard,
						csdDefaultNamespaceBoundary: true,
					});
					expect(result.csdDashboardReadsInspected).toBe(0);
					expect(result.coverage.responses).toBe("complete");
				}
				expect((await visit("team")).result.outcome).toBe("inconclusive");
				requestDefault = false;
				expect((await visit("system")).result.outcome).toBe("inconclusive");
				expect(methods).not.toContain("POST");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	20_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each([
	["", "direct"],
	["/managed_tenant/fixture", "managed_support"],
] as const)(
	"documents the reserved HTTP Monitor namespace fallback (%s)",
	async (prefix, mode) => {
		const controller = new AbortController();
		const template = "/web/workspaces/observability/namespaces/{ns}/synthetic-monitors/http-monitors";
		const defaultDashboard = template.replace("{ns}", "default") + "/dashboard";
		const read = "/api/observability/synthetic_monitor/namespaces/default/v1_http_monitors";
		let status = 200;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async input => {
				const path = new URL(String(input)).pathname.slice(prefix.length);
				if (path === read) return Response.json({ items: [] }, { status });
				if (!path.startsWith("/web/workspaces/observability/")) return new Response(null, { status: 404 });
				return new Response(
					'<main><h1>Observability</h1><vsui-breadcrumbs><span class="breadcrumb-item-title">default</span>' +
						'<span class="breadcrumb-item-title">HTTP Monitors</span></vsui-breadcrumbs></main>' +
						`<script>history.replaceState(null, "", ${JSON.stringify(prefix + defaultDashboard)});` +
						`fetch(${JSON.stringify(prefix + read + "?report_fields=")}).then(reply => reply.text());</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = async (namespace: string, view: string) => {
					await browser.page.goto("about:blank");
					const route = `${template}/${view}`;
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						template: route,
						path: route.replace("{ns}", namespace),
						catalog,
						mode,
						signal: controller.signal,
						discover: false,
						timeout: { navigation: 2_500, action: 2_500 },
					});
				};
				for (const namespace of ["system", "shared"]) {
					for (const view of ["dashboard", "all-monitors"]) {
						const result = await visit(namespace, view);
						expect(result.result).toEqual({
							outcome: "unavailable",
							landing: defaultDashboard,
							httpMonitorDefaultNamespaceBoundary: true,
						});
						expect(result.httpMonitorFallbackListInspected).toBe(true);
						expect(result.coverage.responses).toBe("complete");
					}
				}
				expect((await visit("team", "dashboard")).result.outcome).toBe("inconclusive");
				status = 403;
				expect((await visit("system", "dashboard")).result.outcome).toBe("inconclusive");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	25_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"reopens the dashboard and the All Monitors view with inspected HTTP Monitor Health reads",
	async () => {
		const controller = new AbortController();
		const template = "/web/workspaces/observability/namespaces/{ns}/synthetic-monitors/http-monitors/dashboard";
		const listTemplate = template.replace(/dashboard$/, "all-monitors");
		const path = template.replace("{ns}", "default");
		const allMonitors = listTemplate.replace("{ns}", "default");
		const read = "/api/observability/synthetic_monitor/namespaces/default/http-monitors-health";
		const catalog = new SurveyCatalog(
			{
				routes: [
					{ template, labels: ["HTTP Monitors"], kinds: [] },
					{ template: listTemplate, labels: ["All Monitors"], kinds: [] },
				],
				controls: [],
			},
			"default",
		);
		let currentPage: () => string | undefined = () => undefined;
		let healthQueries = 0;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: { path, currentPage: () => currentPage() },
			fetch: (async (url, init) => {
				const pathname = new URL(String(url)).pathname;
				if (pathname === read) {
					expect(init?.method).toBe("POST");
					healthQueries++;
					return Response.json({ items: [{ monitor_name: "monitor-a", health: "healthy" }] });
				}
				if (pathname !== path && pathname !== allMonitors) return new Response(null, { status: 404 });
				const listOpen = pathname === allMonitors;
				return new Response(
					`<main><h1>HTTP Monitors</h1><button id="monitors" role="tab" aria-selected="${listOpen}"
					aria-controls="monitor-list">All Monitors All Monitors</button>
					<section id="monitor-list" role="tabpanel" hidden></section>
					<script>
						const showHealth = async () => {
							const response = await fetch(${JSON.stringify(read)}, {
								method: "POST",
								headers: { "content-type": "application/json" },
								body: JSON.stringify({ monitor_names: ["monitor-a"] }),
							});
							if (!response.ok) return;
							const body = await response.json();
							monitors.setAttribute("aria-selected", "true");
							const list = document.getElementById("monitor-list");
							list.textContent = body.items[0].health;
							list.hidden = false;
						};
						monitors.onclick = () => {
							history.pushState(null, "", ${JSON.stringify(allMonitors)});
							showHealth();
						};
						if (${listOpen}) showHealth();
					</script></main>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				currentPage = () => browser.page.url();
				const visit = await visitSurveyPage({
					page: browser.page,
					proxy,
					prefix: "",
					path,
					template,
					catalog,
					mode: "direct",
					discover: false,
					signal: controller.signal,
				});
				expect(visit.result.outcome).toBe("page-rendered");
				expect(visit.coverage).toEqual({ interactions: "complete", responses: "complete" });
				expect(visit.httpMonitorHealthReadsRequested).toBe(1);
				expect(visit.httpMonitorHealthReadsInspected).toBe(1);
				expect(healthQueries).toBe(1);
				expect(browser.page.url()).toBe(proxy.origin + allMonitors);

				await browser.page.goto("about:blank");
				const directList = await visitSurveyPage({
					page: browser.page,
					proxy,
					prefix: "",
					path: allMonitors,
					template: listTemplate,
					catalog,
					mode: "direct",
					discover: false,
					signal: controller.signal,
				});
				expect(directList.result.outcome).toBe("page-rendered");
				expect(directList.coverage).toEqual({ interactions: "complete", responses: "complete" });
				expect(directList.httpMonitorHealthReadsInspected).toBe(1);
				expect(healthQueries).toBe(2);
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
	"requires the selected Client-Side Defense network list and its parsed inventory",
	async () => {
		const controller = new AbortController();
		const routes = "/web/workspaces/client-side-defense/namespaces/default/monitoring/network";
		const api = "/api/shape/csd/namespaces/default";
		const allow = routes + "/allow-list";
		const mitigate = routes + "/mitigate-list";
		const catalog = new SurveyCatalog({
			routes: [allow, mitigate].map(template => ({ template, labels: [], kinds: [] })),
			controls: [],
		});
		let variant: "correct" | "other-tab" | "failed-read" = "correct";
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async url => {
				const path = new URL(String(url)).pathname;
				if (path === api + "/allowed_domains" || path === api + "/mitigated_domains")
					return Response.json({ items: [] }, { status: variant === "failed-read" ? 503 : 200 });
				if (path !== allow && path !== mitigate) return new Response(null, { status: 404 });
				const allowed = path === allow;
				const allowSelected = allowed === (variant !== "other-tab");
				const read = api + (allowed ? "/allowed_domains" : "/mitigated_domains");
				return new Response(
					`<main><h1>Network</h1><div role="tablist">
						<button role="tab" aria-selected="${allowSelected}">Allow List Allow List</button>
						<button role="tab" aria-selected="${!allowSelected}">Mitigate List Mitigate List</button>
					</div></main><script>fetch(${JSON.stringify(read)}).then(reply => reply.json());</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = async (path: string) => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix: "",
						path,
						template: path,
						catalog,
						mode: "direct",
						discover: false,
						signal: controller.signal,
						timeout: { navigation: 3_500, action: 2_000 },
					});
				};
				for (const path of [allow, mitigate]) {
					expect(await visit(path)).toMatchObject({
						result: { outcome: "page-rendered" },
						coverage: { responses: "complete" },
						csdNetworkListInspected: true,
					});
				}

				variant = "other-tab";
				expect(await visit(allow)).toMatchObject({
					result: { outcome: "inconclusive" },
					csdNetworkListInspected: true,
				});

				variant = "failed-read";
				expect(await visit(mitigate)).toMatchObject({
					result: { outcome: "inconclusive" },
					csdNetworkListInspected: false,
				});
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
	"verifies current Routed DDoS breadcrumbs and the exact visibility dashboard redirect",
	async () => {
		const controller = new AbortController();
		const prefix = "/managed_tenant/fixture";
		const workspace = "/web/workspaces/ddos-and-transit-services";
		const visibility = workspace + "/infraprotect/visibility";
		const dashboard = visibility + "/dashboard";
		const management = workspace + "/manage/firewall_rules/infraprotect_firewall_rule_group";
		const catalog = new SurveyCatalog({
			routes: [visibility, dashboard, management].map(template => ({ template, labels: [], kinds: [] })),
			controls: [],
		});
		let marker = "Firewall Rule Groups";
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async url => {
				const path = new URL(String(url)).pathname.slice(prefix.length);
				if (path === visibility)
					return new Response(null, { status: 302, headers: { location: prefix + dashboard } });
				const links = path === dashboard ? ["DDoS Protection", "Visibility"] : ["Manage", "Firewall Rules", marker];
				const breadcrumbs = ["Home", "Routed DDoS", ...links]
					.map(label => '<a href="' + prefix + path + '">' + label + "</a>")
					.join("");
				const charts =
					path === dashboard
						? "<h2>Traffic by Network</h2><h2>Traffic by Application</h2><h2>Traffic by Zone</h2>"
						: "";
				return new Response(
					'<nav aria-label="Breadcrumb">' + breadcrumbs + "</nav><main><h1>Routed DDoS</h1>" + charts + "</main>",
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const visit = async (path: string) => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path,
						template: path,
						catalog,
						mode: "managed_support",
						signal: controller.signal,
						discover: false,
						timeout: { navigation: 3000, action: 1500 },
					});
				};
				expect((await visit(visibility)).result).toMatchObject({ outcome: "redirect", landing: dashboard });
				expect((await visit(management)).result.outcome).toBe("page-rendered");
				marker = "Firewall Rulesets";
				expect((await visit(management)).result.outcome).toBe("inconclusive");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	15_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"verifies the DNS Requests table and inspected reads with a workspace heading",
	async () => {
		const controller = new AbortController();
		const path = "/web/workspaces/dns-management/overview/performance/requests";
		const metrics = "/api/data/namespaces/system/dns_zones/metrics";
		const logs = "/api/data/namespaces/system/dns_zones/request_logs";
		const headers = ["Time", "RR Type", "Response", "Requested Record", "Return Code", "Client", "Geolocation"];
		const end = Math.floor(Date.now() / 1000);
		const window = {
			namespace: "system",
			start_time: String(end - 86_400),
			end_time: String(end),
		};
		const chart = { ...window, step: "0s", group_by: ["RESPONSE_CODE"], filter: "" };
		const rows = { ...window, filter: '{RESPONSE_CODE=~"NOERROR|SERVFAIL|NXDOMAIN|REFUSED|FORMERR|NOTAUTH"}' };
		const routeCatalog = new SurveyCatalog({
			routes: [{ template: path, labels: ["Requests"], kinds: [] }],
			controls: [],
		});
		let currentPage: () => string | undefined = () => undefined;
		let available = true;
		const browserRead = (operation: string, query: Record<string, unknown>) =>
			`fetch(${JSON.stringify(operation)}, { method: "POST", headers: {"content-type": "application/json"}, body: ${JSON.stringify(JSON.stringify(query))} }).then(reply => reply.json())`;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: { path, currentPage: () => currentPage() },
			fetch: (async url => {
				const pathname = new URL(String(url)).pathname;
				if (pathname === metrics) return Response.json({ metrics: [] });
				if (pathname === logs) return Response.json({ rows: [] }, { status: available ? 200 : 503 });
				if (pathname !== path) return new Response(null, { status: 404 });
				return new Response(
					`<main><h1>DNS Management</h1><table><thead><tr>${headers
						.map(label => `<th>${label}</th>`)
						.join("")}</tr></thead><tbody></tbody></table></main>
					<script>${browserRead(metrics, chart)};${browserRead(logs, rows)};</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			currentPage = () => browser.page.url();
			try {
				const visit = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix: "",
						path,
						template: path,
						catalog: routeCatalog,
						mode: "direct",
						signal: controller.signal,
						timeout: { navigation: 4000, action: 2500 },
						discover: false,
					});
				};
				expect(await visit()).toMatchObject({
					result: { outcome: "page-rendered" },
					coverage: { responses: "complete" },
					dnsReadsRequested: 2,
					dnsReadsInspected: 2,
				});
				available = false;
				expect(await visit()).toMatchObject({
					result: { outcome: "inconclusive" },
					coverage: { responses: "gap" },
					dnsReadsRequested: 2,
					dnsReadsInspected: 1,
				});
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	15_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each(["", "/managed_tenant/fixture"] as const)(
	"keeps Primary DNS Zone evidence when discovering the href-less Secondary tab (%s)",
	async prefix => {
		const controller = new AbortController();
		const base = "/web/workspaces/dns-management/overview/dns_zones";
		const primary = base + "/primary";
		const secondary = base + "/secondary";
		const metrics = "/api/data/namespaces/system/dns_zones/metrics";
		const end = Math.floor(Date.now() / 1000);
		const chart = {
			namespace: "system",
			start_time: String(end - 86_400),
			end_time: String(end),
			step: "86400s",
			group_by: ["DNS_ZONE_NAME"],
			filter: "",
		};
		const catalog = new SurveyCatalog({
			routes: [{ template: primary, labels: ["DNS Zones"], kinds: [] }],
			controls: [],
		});
		let selected = primary;
		let currentPage: () => string | undefined = () => undefined;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: {
				get path() {
					return selected;
				},
				currentPage: () => currentPage(),
			},
			fetch: (async url => {
				const pathname = new URL(String(url)).pathname;
				if (pathname === prefix + metrics) return Response.json({ metrics: [] });
				if (pathname !== prefix + primary && pathname !== prefix + secondary)
					return new Response(null, { status: 404 });
				const onPrimary = pathname === prefix + primary;
				return new Response(
					`<main><h1>DNS Zones</h1>
					<span class="breadcrumb-item">DNS Management</span><span class="breadcrumb-item">Overview</span><span class="breadcrumb-item">DNS Zones</span>
					<button role="tab" aria-selected="${onPrimary}">Primary</button>
					<button id="secondary" role="tab" aria-selected="${!onPrimary}">Secondary</button></main>
					<script>
						document.querySelector("#secondary").onclick = () => location.assign(${JSON.stringify(prefix + secondary)});
						fetch(${JSON.stringify(prefix + metrics)}, { method: "POST", headers: {"content-type": "application/json"},
							body: ${JSON.stringify(JSON.stringify(chart))} }).then(reply => reply.json());
					</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			currentPage = () => browser.page.url();
			try {
				const resumed: SurveyProgress = {
					pending: [
						[
							{
								key: "saved-secondary-tab",
								control: {
									role: "tab",
									label: "Secondary",
									hierarchy: [],
									action: "select",
									open: false,
									panelVisible: false,
									selected: false,
								},
							},
						],
					],
					done: [],
					controls: [],
				};
				for (const progress of [undefined, resumed]) {
					await browser.page.goto("about:blank");
					const result = await visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path: primary,
						template: primary,
						catalog,
						mode: prefix ? "managed_support" : "direct",
						signal: controller.signal,
						progress,
						timeout: { navigation: 4000, action: 2500 },
					});
					expect(result).toMatchObject({
						result: { outcome: "page-rendered" },
						coverage: { interactions: "complete", responses: "complete" },
						privateLandingPath: prefix + primary,
						dnsReadsInspected: 1,
						discovered: [{ template: secondary, path: secondary }],
						progress: { pending: [] },
					});
				}
				selected = secondary;
				await browser.page.goto("about:blank");
				expect(
					await visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path: secondary,
						template: secondary,
						catalog,
						mode: prefix ? "managed_support" : "direct",
						signal: controller.signal,
						timeout: { navigation: 4000, action: 2500 },
						discover: false,
					}),
				).toMatchObject({
					result: { outcome: "page-rendered" },
					coverage: { responses: "complete" },
					privateLandingPath: prefix + secondary,
					dnsReadsInspected: 1,
				});
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	15_000,
);

for (const mode of ["direct", "managed_support"] as const) {
	test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
		"verifies scoped TCP load balancer pages and preserves report policy in " + mode,
		async () => {
			const signal = AbortSignal.timeout(40_000);
			const prefix = mode === "managed_support" ? "/managed_tenant/example" : "";
			const base = "/web/workspaces/distributed-apps/namespaces/default/load_balancers/tcp";
			const name = "sample";
			const data = "/api/data/namespaces/default";
			const graph = data + "/graph/service";
			const layout = "/api/web/custom/namespaces/default/dashboards/vhost-tcp-lb-dashboard";
			const tcpList = "/api/config/namespaces/default/tcp_loadbalancers";
			const read = (method: "GET" | "POST", path: string) =>
				"<script>fetch(" + JSON.stringify(prefix + path) + ",{method:" + JSON.stringify(method) + "});</script>";
			const pages = new Map([
				[base, "<p>TCP Load Balancers</p>" + read("GET", tcpList)],
				[base + "/" + name + "/metrics", "<h2>Metrics</h2>"],
				[
					base + "/" + name + "/alerts",
					"<vs-stellar-vhost-alerts><vs-stellar-node-alerts-table>Alerts</vs-stellar-node-alerts-table>" +
						"</vs-stellar-vhost-alerts>" +
						read("GET", data + "/alerts"),
				],
				[
					base + "/" + name + "/clients",
					"<table><thead><tr><th>Traffic from Country</th><th>Traffic to Site</th></tr></thead></table>" +
						read("POST", graph + "/node/instances"),
				],
				[
					base + "/" + name + "/dashboard",
					"<vs-stellar-vhost-dashboard><f5xc-customizable-dashboard>Dashboard</f5xc-customizable-dashboard>" +
						"<span role=progressbar>Loading report</span></vs-stellar-vhost-dashboard>" +
						read("GET", layout + "/layouts") +
						read("GET", layout + "/current_layout") +
						read("POST", graph + "/node/instances") +
						read("POST", graph) +
						read("POST", data + "/service_policy/latency") +
						read("POST", data + "/service_policy/hits"),
				],
			]);
			const catalog = new SurveyCatalog({
				routes: [...pages.keys()].map(template => ({ template, labels: [], kinds: [] })),
				controls: [],
			});
			const outboundMethods: string[] = [];
			const proxy = await startConsoleProxy({
				upstream: "https://fixture.example.test",
				prefix,
				token: "fixture",
				signal,
				mode: "survey",
				fetch: (async (url, init) => {
					outboundMethods.push(init?.method ?? "");
					const path = new URL(String(url)).pathname.slice(prefix.length);
					const html = pages.get(path);
					if (html) {
						return new Response("<main><h1>Distributed Apps</h1>" + html + "</main>", {
							headers: { "content-type": "text/html" },
						});
					}
					if (path.startsWith("/api/")) return Response.json({ items: [] });
					return new Response(null, { status: 404 });
				}) as typeof fetch,
			});
			let namedReads = 0;
			let returnedName = name;
			let namedStatus = 200;
			let listItems: { namespace: string; name: string }[] = [];
			const client = {
				async readConsoleInventory() {
					return { status: 200, body: { items: listItems } };
				},
				async readOriginPoolInventoryObject(kind: string, namespace: string, object: string) {
					expect([kind, namespace, object]).toEqual(["tcp", "default", name]);
					namedReads++;
					if (namedStatus === 404) return { status: namedStatus, body: null };
					return {
						status: 200,
						body: { metadata: { name: returnedName, namespace, tenant: "example" }, spec: {} },
					};
				},
			};
			try {
				const browser = await launchConsoleBrowser({ proxy, signal });
				try {
					const visit = async (path: string) => {
						await browser.page.goto("about:blank");
						return visitSurveyPage({
							page: browser.page,
							proxy,
							prefix,
							path,
							template: path,
							catalog,
							mode,
							inventoryContext: { client, tenant: "example", tenantId: "example-id" },
							signal,
							discover: false,
							timeout: { navigation: 6_000, action: 4_000 },
						});
					};
					for (const path of pages.keys()) {
						const result = await visit(path);
						if (path.endsWith("/clients") || path.endsWith("/dashboard")) {
							expect(result.result).toEqual({
								outcome: "policy-blocked",
								landing: path,
								tcpReportPolicyBoundary: true,
							});
							expect(result.requests).toContainEqual(expect.objectContaining({ boundary: "method-refused" }));
						} else {
							expect(result.result.outcome).toBe("page-rendered");
						}
						expect(result.coverage.responses).toBe("complete");
					}
					expect(namedReads).toBe(4);
					expect(new Set(outboundMethods)).toEqual(new Set(["GET"]));
					returnedName = "another";
					const alerts = base + "/" + name + "/alerts";
					expect((await visit(alerts)).result.outcome).toBe("inconclusive");
					namedStatus = 404;
					for (const view of ["alerts", "metrics", "origin_servers", "request", "traffic"]) {
						expect((await visit(base + "/" + name + "/" + view)).result).toEqual({
							outcome: "fixture-unavailable",
							fixtureCheck: { kind: "tcp_loadbalancer", outcome: "empty" },
						});
					}
					listItems = [{ namespace: "default", name }];
					expect((await visit(alerts)).result.outcome).toBe("subject-unconfirmed");
				} finally {
					await browser.close();
				}
			} finally {
				proxy.close();
			}
		},
		45_000,
	);
}

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"records an unavailable saved notification control on a settled destination",
	async () => {
		const signal = AbortSignal.timeout(30_000);
		const route = "/web/workspaces/notification-fixture";
		const catalog = new SurveyCatalog({
			routes: [{ template: route, labels: ["Notification Fixture"], kinds: [] }],
			controls: [],
		});
		let showButton = true;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal,
			mode: "survey",
			fetch: (async (url, init) => {
				expect(init?.method).toBe("GET");
				if (new URL(String(url)).pathname !== route) return new Response(null, { status: 404 });
				const button = showButton ? '<button aria-haspopup="true" aria-expanded="false">2</button>' : "";
				return new Response(
					"<main><h1>Notification Fixture</h1><vs-stellar-alerts-dropdown style='display:block;min-height:20px'>" +
						button +
						"</vs-stellar-alerts-dropdown></main>",
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal });
			try {
				const interrupted = new AbortController();
				let progress: SurveyProgress | undefined;
				const visit = (options: Partial<Parameters<typeof visitSurveyPage>[0]>) =>
					visitSurveyPage({
						page: browser.page,
						proxy,
						prefix: "",
						path: route,
						template: route,
						catalog,
						mode: "direct",
						signal,
						timeout: { navigation: 6_000, action: 4_000 },
						...options,
					});
				await expect(
					visit({
						signal: interrupted.signal,
						async onProgress(checkpoint) {
							progress = structuredClone(checkpoint);
							interrupted.abort();
						},
					}),
				).rejects.toThrow();
				expect(progress?.pending[0]?.[0]?.control.notificationToggle).toBeTrue();
				showButton = false;
				await browser.page.goto("about:blank");
				const result = await visit({ progress });
				expect(result.result.outcome).toBe("page-rendered");
				expect(result.coverage).toEqual({ interactions: "complete", responses: "complete" });
				expect(result.progress.pending).toEqual([]);
				expect(result.readiness).toContainEqual(
					expect.objectContaining({ signal: "notification-control-unavailable", settled: true }),
				);
			} finally {
				await browser.close();
			}
		} finally {
			proxy.close();
		}
	},
	35_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each(["", "/managed_tenant/fixture"] as const)(
	"verifies the unavailable Alert Policies namespace drawer from its exact failed lookup (%s)",
	async prefix => {
		const signal = AbortSignal.timeout(20_000);
		const base =
			"/web/workspaces/content-delivery-network/namespaces/default/manage/alert_config/active_alert_policies";
		const path = base + "(overlay:object-editor;mode=view;name=default;namespace=default;objectType=namespace)";
		const lookup = "/api/config/namespaces/default/namespaces";
		let drawerLookup = lookup;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal,
			mode: "survey",
			fetch: (async (url, init) => {
				expect(init?.method).toBe("GET");
				const destination = new URL(String(url)).pathname.slice(prefix.length);
				if (destination !== base) return Response.json({}, { status: 404 });
				return new Response(
					"<main><h1>Active Alert Policies</h1><vs-stellar-object-editor-overlay></vs-stellar-object-editor-overlay>" +
						'<vsui-side-modal role="dialog"><button>Form</button><button>JSON</button></vsui-side-modal></main>' +
						"<script>fetch(" +
						JSON.stringify(prefix + drawerLookup) +
						");</script>",
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal });
			try {
				const visit = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path,
						template: path,
						catalog,
						mode: prefix ? "managed_support" : "direct",
						subject: { name: "default", namespace: "default", kind: "namespace" },
						signal,
						timeout: { navigation: 4_000, action: 3000 },
					});
				};
				expect(await visit()).toMatchObject({
					result: { outcome: "unavailable", landing: path, namespaceAlertPolicyDrawerBoundary: true },
					namespaceAlertLookupNotFound: true,
					exactObjectRead: false,
					coverage: { responses: "complete" },
				});
				drawerLookup = lookup.replace("/default/", "/system/");
				expect((await visit()).result.outcome).toBe("subject-unconfirmed");
			} finally {
				await browser.close();
			}
		} finally {
			proxy.close();
		}
	},
	25_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each(["", "/managed_tenant/fixture"] as const)(
	"records exact Bot schema and CDN configuration boundaries (%s)",
	async prefix => {
		const signal = AbortSignal.timeout(25_000);
		const cdn =
			"/web/workspaces/content-delivery-network/namespaces/default/monitoring/performance/http/ves-io-http-loadbalancer-sample/requests";
		const named = "/api/config/namespaces/default/http_loadbalancers/sample";
		const bot = "/web/workspaces/bot-defense/namespaces/default/manage/reports/bot_detection_rule_updates";
		const drawer =
			bot + "(overlay:object-editor;mode=view;name=sample;namespace=default;objectType=bot_detection_rule)";
		const schema = "/api/schemas/pbjson/extschema/ves.io/schema/pbac/bot_detection_rule";
		const objectFields = schema + "/formFieldsObject.json";
		const getFields = schema + "/formFieldsGet.json";
		let serveNamed = true;
		let serveGetFields = false;
		const read = (path: string) => "<script>fetch(" + JSON.stringify(prefix + path) + ");</script>";
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			mode: "survey",
			signal,
			bootstrapReads: true,
			fetch: (async (url, init) => {
				expect(init?.method).toBe("GET");
				const path = new URL(String(url)).pathname.slice(prefix.length);
				if (path === named) return Response.json({}, { status: serveNamed ? 200 : 404 });
				if (path === objectFields || path === getFields)
					return Response.json({}, { status: path === getFields && serveGetFields ? 200 : 502 });
				const html =
					path === cdn
						? "<main><vs-cdn-performance-loadbalancer><h2>Feature not configured</h2></vs-cdn-performance-loadbalancer></main>" +
							read(named)
						: path === bot
							? "<main><vs-stellar-object-editor-overlay></vs-stellar-object-editor-overlay>" +
								'<vsui-side-modal role="dialog"><button>Form</button><button>JSON</button></vsui-side-modal></main>' +
								read(objectFields) +
								read(getFields)
							: undefined;
				return new Response(html, { status: html ? 200 : 404, headers: { "content-type": "text/html" } });
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal });
			try {
				const visit = async (path: string, kind: string) => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path,
						template: path,
						catalog,
						mode: prefix ? "managed_support" : "direct",
						signal,
						subject: { namespace: "default", name: "sample", kind },
						timeout: { navigation: 4_000, action: 3_000 },
					});
				};
				expect(await visit(cdn, "http_loadbalancer")).toMatchObject({
					result: { outcome: "unavailable", cdnRequestsConfigurationBoundary: true },
					exactObjectRead: true,
					coverage: { responses: "complete" },
				});
				expect(await visit(drawer, "bot_detection_rule")).toMatchObject({
					result: { outcome: "unavailable", botDetectionRuleDrawerBoundary: true },
					botDetectionSchemasFailed: 2,
					coverage: { responses: "complete" },
				});
				serveNamed = false;
				serveGetFields = true;
				expect((await visit(cdn, "http_loadbalancer")).result.outcome).toBe("subject-unconfirmed");
				expect((await visit(drawer, "bot_detection_rule")).result.outcome).toBe("subject-unconfirmed");
			} finally {
				await browser.close();
			}
		} finally {
			proxy.close();
		}
	},
	30_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each(["", "/managed_tenant/fixture"] as const)(
	"verifies the system Reports History boundary from the default view and refused read (%s)",
	async prefix => {
		const controller = new AbortController();
		const requested = "/web/workspaces/bot-defense/namespaces/system/manage/reports/report_history";
		const landing = requested.replace("/system/", "/default/");
		const read = prefix + "/api/report/namespaces/default/report_configs/list-reports-history";
		let attemptRead = true;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async input => {
				const path = new URL(String(input)).pathname;
				if (path === prefix + requested)
					return new Response(null, { status: 302, headers: { Location: prefix + landing } });
				if (path !== prefix + landing) return new Response(null, { status: 404 });
				const query = attemptRead ? `<script>fetch(${JSON.stringify(read)}, { method: "POST" });</script>` : "";
				return new Response(`<main><span class="breadcrumb-item">Reports History</span></main>${query}`, {
					headers: { "content-type": "text/html" },
				});
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const open = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path: requested,
						template: requested,
						catalog,
						mode: prefix ? "managed_support" : "direct",
						signal: controller.signal,
						timeout: { navigation: 2500, action: 1000 },
					});
				};
				expect(await open()).toMatchObject({
					result: { outcome: "unavailable", landing, botDefaultNamespaceBoundary: true },
					coverage: { responses: "complete" },
				});
				attemptRead = false;
				expect((await open()).result.outcome).toBe("inconclusive");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	20_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each(["", "/managed_tenant/fixture"] as const)(
	"verifies the CDN Cache Rules breadcrumb on the exact fixed landing (%s)",
	async prefix => {
		const controller = new AbortController();
		const path = "/web/workspaces/distributed-apps/namespaces/default/manage/cdn_cache_rule";
		let breadcrumb = "CDN Cache Rules";
		let redirect = false;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async input => {
				const route = new URL(String(input)).pathname;
				if (route === prefix + path && redirect)
					return new Response(null, {
						status: 302,
						headers: { Location: prefix + path.replace("/default/", "/other/") },
					});
				return new Response(
					`<main><h1>Distributed Apps</h1><h2>CDN Cache Rules</h2><span class="breadcrumb-item">${breadcrumb}</span></main>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const open = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path,
						template: path,
						catalog,
						mode: prefix ? "managed_support" : "direct",
						signal: controller.signal,
						timeout: { navigation: 2800, action: 1000 },
					});
				};
				expect(await open()).toMatchObject({
					result: { outcome: "page-rendered" },
					privateLandingPath: prefix + path,
					coverage: { responses: "complete" },
				});
				breadcrumb = "Other Rules";
				expect((await open()).result.outcome).toBe("inconclusive");
				breadcrumb = "CDN Cache Rules";
				redirect = true;
				expect((await open()).result.outcome).toBe("inconclusive");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	20_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each(["", "/managed_tenant/fixture"] as const)(
	"verifies the system Audit Logs fallback with both refused default-namespace reads (%s)",
	async prefix => {
		const controller = new AbortController();
		const path = "/web/workspaces/bot-defense/namespaces/system/notifications/audit-logs";
		const landing = path.replace("/system/", "/default/");
		const queryPaths = auditLogQueryPaths(prefix, "default");
		let reads = [...queryPaths];
		let label = "Audit Logs";
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async input => {
				const route = new URL(String(input)).pathname;
				if (route === prefix + path)
					return new Response(null, { status: 302, headers: { Location: prefix + landing } });
				if (route !== prefix + landing) return new Response(null, { status: 404 });
				return new Response(
					`<main><span class="breadcrumb-item">${label}</span></main><script>
					Promise.all(${JSON.stringify(reads)}.map(url => fetch(url, { method: "POST" }))).then(
						results => {
							if (results.every(response => response.status === 405)) document.body.insertAdjacentHTML(
								"beforeend", '<vs-stellar-error-notification><vsui-toast-notification>405 Method Not Allowed Console survey request method refused.</vsui-toast-notification></vs-stellar-error-notification>'
							);
						}
					);
					</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const open = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path,
						template: path,
						catalog,
						mode: prefix ? "managed_support" : "direct",
						signal: controller.signal,
						timeout: { navigation: 2700, action: 1000 },
					});
				};
				expect(await open()).toMatchObject({
					result: { outcome: "unavailable", landing, botDefaultNamespaceBoundary: true },
					coverage: { responses: "complete" },
				});
				reads = [queryPaths[0]];
				expect((await open()).result.outcome).toBe("inconclusive");
				reads = [...queryPaths];
				label = "Other";
				expect((await open()).result.outcome).toBe("inconclusive");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	20_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each(["", "/managed_tenant/fixture"] as const)(
	"verifies fixed Multi-Cloud App Connect routes and selected discovery tabs (%s)",
	async prefix => {
		const controller = new AbortController();
		const base = "/web/workspaces/multi-cloud-app-connect/namespaces/default/manage";
		const discovery = base + "/discovery";
		const kubernetes = discovery + "/k8s";
		const bigIp = discovery + "/cbip";
		const cache = base + "/cdn_cache_rule";
		const cases = [
			{ path: cache, landing: cache, tab: "", outcome: "page-rendered" },
			{ path: discovery, landing: kubernetes, tab: "K8s K8s", outcome: "redirect" },
			{ path: kubernetes, landing: kubernetes, tab: "K8s K8s", outcome: "page-rendered" },
			{ path: bigIp, landing: bigIp, tab: "BIG-IP BIG-IP", outcome: "page-rendered" },
			{
				path: discovery + "/consul",
				landing: discovery + "/consul",
				tab: "Consul Consul",
				outcome: "page-rendered",
			},
			{
				path: discovery + "/third-party",
				landing: discovery + "/third-party",
				tab: "Third-Party Third-Party EAfilters active This is in Early Access",
				outcome: "page-rendered",
			},
		];
		const catalogueRoutes = cases.map(({ path }) => ({ template: path, labels: [], kinds: [] }));
		const catalog = new SurveyCatalog({ routes: catalogueRoutes, controls: [] });
		const discoveryCatalog = new SurveyCatalog({
			routes: catalogueRoutes.filter(route => route.template !== bigIp),
			controls: [],
		});
		let active = cases[0]!;
		let wrongWorkspace = false;
		let wrongTab = false;
		let missingTab = false;
		let wrongLanding = false;
		let exploreSibling = false;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async input => {
				const route = new URL(String(input)).pathname;
				const landing = prefix + (wrongLanding ? bigIp : active.landing);
				if (route === prefix + active.path && route !== landing)
					return new Response(null, { status: 302, headers: { Location: landing } });
				const onBigIp = route === prefix + bigIp;
				if (route !== landing && !(exploreSibling && onBigIp)) return new Response(null, { status: 404 });
				const heading = wrongWorkspace ? "Distributed Apps" : "Multi-Cloud App Connect";
				const breadcrumb = active.path === cache ? "CDN Cache Rules" : "Service Discoveries";
				const selected = wrongTab ? "Consul Consul" : exploreSibling && onBigIp ? cases[3]!.tab : active.tab;
				const marker = selected ? `<button role="tab" aria-selected="${!missingTab}">${selected}</button>` : "";
				const sibling =
					exploreSibling && !onBigIp
						? `<button id="big-ip" role="tab" aria-selected="false">BIG-IP BIG-IP</button>
						<script>document.querySelector("#big-ip").onclick = () => location.assign(${JSON.stringify(prefix + bigIp)});</script>`
						: "";
				return new Response(
					`<main><h1>${heading}</h1><span class="breadcrumb-item">${breadcrumb}</span>${marker}${sibling}</main>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const open = async (discover = false) => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path: active.path,
						template: active.path,
						catalog: discover ? discoveryCatalog : catalog,
						mode: prefix ? "managed_support" : "direct",
						signal: controller.signal,
						discover,
						timeout: { navigation: 1700, action: 2500 },
					});
				};
				for (const candidate of cases) {
					active = candidate;
					expect(await open()).toMatchObject({
						result: { outcome: active.outcome },
						privateLandingPath: prefix + active.landing,
						coverage: { responses: "complete" },
					});
				}
				active = cases[2]!;
				exploreSibling = true;
				expect(await open(true)).toMatchObject({
					result: { outcome: "page-rendered" },
					privateLandingPath: prefix + kubernetes,
					coverage: { interactions: "complete", responses: "complete" },
					discovered: expect.arrayContaining([{ template: bigIp, path: bigIp }]),
				});
				exploreSibling = false;
				active = cases[3]!;
				wrongTab = true;
				expect((await open()).result.outcome).toBe("inconclusive");
				wrongTab = false;
				missingTab = true;
				expect((await open()).result.outcome).toBe("inconclusive");
				missingTab = false;
				active = cases[1]!;
				wrongLanding = true;
				expect((await open()).result.outcome).toBe("inconclusive");
				wrongLanding = false;
				active = cases[0]!;
				wrongWorkspace = true;
				expect((await open()).result.outcome).toBe("inconclusive");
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

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each(["", "/managed_tenant/fixture"] as const)(
	"qualifies the scoped CSD, CDN, and Bot report fallbacks independently (%s)",
	async prefix => {
		const controller = new AbortController();
		const csd = "/web/workspaces/client-side-defense/namespaces/{ns}/";
		const cdn = "/web/workspaces/content-delivery-network/namespaces/{ns}/";
		const auditReads = [
			"/api/data/namespaces/default/audit_logs",
			"/api/data/namespaces/default/audit_logs/aggregation",
		];
		const alertsRead = "/api/data/namespaces/default/alerts/history/aggregation";
		const monitoring = [
			{
				label: "Form Fields",
				landing: "form-fields/list",
				operation: "formFields",
				routes: ["form-fields", "form-fields/list"],
			},
			{
				label: "Network",
				landing: "network/all-domains",
				operation: "detectedDomains",
				routes: ["network", "network/all-domains", "network/allow-list", "network/mitigate-list"],
			},
			{
				label: "Script List",
				landing: "script-list/list",
				operation: "scripts",
				routes: ["script-list", "script-list/list"],
			},
		];
		const bot = "/web/workspaces/bot-defense/namespaces/{ns}/";
		const peers = "/api/shape/bot/namespaces/default/v2/reporting/peers/check";
		const categories = "/api/shape/bot/namespaces/default/reporting/endpoint/categories";
		const cases: {
			template: string;
			namespace: string;
			label: string;
			read?: string;
			reads?: string[];
			landing?: string;
		}[] = [
			{ template: csd + "manage/configuration", namespace: "shared", label: "Configuration" },
			{ template: csd + "manage/configuration", namespace: "system", label: "Configuration" },
			{ template: csd + "manage/reports", namespace: "system", label: "Reports" },
			{ template: csd + "manage/reports", namespace: "shared", label: "Reports" },
			...monitoring.flatMap(({ label, landing, operation, routes }) =>
				["shared", "system"].flatMap(namespace =>
					routes.map(route => ({
						template: csd + "monitoring/" + route,
						namespace,
						label,
						read: `/api/shape/csd/namespaces/default/${operation}`,
						landing: csd + "monitoring/" + landing,
					})),
				),
			),
			...["shared", "system"].flatMap(namespace => [
				{
					template: csd + "notifications/alerts",
					namespace,
					label: "Alerts",
					reads: namespace === "shared" ? [] : [alertsRead],
				},
				{ template: csd + "notifications/audit_logs", namespace, label: "Audit Logs", reads: auditReads },
				{ template: csd + "workspace-info/about", namespace, label: "About" },
				{
					template: cdn + "notifications/alerts",
					namespace,
					label: "Alerts",
					reads: namespace === "shared" ? [] : [alertsRead],
				},
				{ template: cdn + "notifications/audit_logs", namespace, label: "Audit Logs", reads: auditReads },
				{ template: cdn + "workspace-info/about", namespace, label: "About" },
				{ template: cdn + "manage/alert_config/alert_policies", namespace, label: "Alert Policies" },
				{ template: cdn + "manage/alert_config/active_alert_policies", namespace, label: "Active Alert Policies" },
				{ template: cdn + "manage/alert_config/alert_receivers", namespace, label: "Alert Receivers" },
				{ template: cdn + "manage/cdn_cache_rule", namespace, label: "CDN Cache Rules" },
				{ template: cdn + "manage/cdn_enabled_http_lbs", namespace, label: "CDN Enabled HTTP LBs" },
				{ template: cdn + "manage/distributions", namespace, label: "CDN Distributions" },
			]),
			{
				template: bot + "manage/saved_filters",
				namespace: "system",
				label: "Saved Filters",
				read: "/api/config/namespaces/default/filter_sets/find",
			},
			{
				template: bot + "overview/insights",
				landing: bot + "overview/monitor",
				namespace: "system",
				label: "Monitor",
			},
			{ template: bot + "report/known-bot-report", namespace: "system", label: "Known Bot Report" },
			{ template: bot + "report/peer-comparison", namespace: "system", label: "Peer Comparison", read: peers },
			{
				template: bot + "report/protection-coverage-report",
				namespace: "system",
				label: "Protection Coverage Report",
				read: categories,
			},
		];
		const scopedCatalogue = new SurveyCatalog({
			routes: cases.map(({ template, label }) => ({ template, labels: [label], kinds: [] })),
			controls: [],
		});
		let current = cases[0]!;
		let redirect = true;
		let wrongLanding = false;
		let showMarker = true;
		let showWorkspace = true;
		let empty = true;
		let refused: string[] = [];
		const forwarded: string[] = [];
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			fetch: (async (input, init) => {
				forwarded.push(init?.method ?? "GET");
				const route = new URL(String(input)).pathname;
				const requested = prefix + current.template.replace("{ns}", current.namespace);
				const fallback =
					prefix + (current.landing ?? current.template).replace("{ns}", wrongLanding ? "unrelated" : "default");
				if (redirect && route === requested)
					return new Response(null, { status: 302, headers: { Location: fallback } });
				if (route !== (redirect ? fallback : requested)) return new Response(null, { status: 404 });
				const crumbs =
					current.template.startsWith(csd) && showWorkspace
						? '<span class="breadcrumb-item">Client-Side Defense</span>'
						: "";
				let heading = "Fixture";
				if (showWorkspace) {
					if (current.template.startsWith(bot)) heading = "Bot and Risk Management";
					if (current.template.startsWith(cdn)) heading = "Content Delivery Network";
					if (current.template === csd + "workspace-info/about") heading = "Client-Side Defense";
				}
				return new Response(
					`<main><h1>${heading}</h1>${crumbs}<span class="breadcrumb-item">${showMarker ? current.label : "Other"}</span></main>
					<script>
						Promise.all(${JSON.stringify(refused.map(read => prefix + read))}.map(url => fetch(url, { method: "POST" }))).then(
							results => {
								if (results.some(response => response.status === 405)) document.body.insertAdjacentHTML(
									"beforeend", '<vs-stellar-error-notification><vsui-toast-notification>405 Method Not Allowed Console survey request method refused.</vsui-toast-notification></vs-stellar-error-notification>'
								);
							}
						);
					</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			try {
				const open = async () => {
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path: current.template.replace("{ns}", current.namespace),
						template: current.template,
						catalog: scopedCatalogue,
						mode: prefix ? "managed_support" : "direct",
						signal: controller.signal,
						discover: false,
						timeout: { navigation: 2500, action: 1000 },
						inventoryContext: {
							tenant: "fixture",
							tenantId: "fixture-id",
							client: {
								readConsoleInventory: async (_id, namespace) => {
									expect(namespace).toBe("system");
									return { status: 200, body: { items: empty ? [] : [{ namespace, name: "application" }] } };
								},
							},
						},
					});
				};
				for (const entry of cases) {
					current = entry;
					refused = entry.reads ?? (entry.read ? [entry.read] : []);
					const boundary = entry.template.startsWith(csd)
						? "csdDefaultNamespaceBoundary"
						: entry.template.startsWith(cdn)
							? "cdnDefaultNamespaceBoundary"
							: "botDefaultNamespaceBoundary";
					expect(await open()).toMatchObject({
						result: {
							outcome: "unavailable",
							landing: (entry.landing ?? entry.template).replace("{ns}", "default"),
							[boundary]: true,
						},
						coverage: { responses: "complete" },
					});
				}
				refused = [];
				expect((await open()).result.outcome).toBe("inconclusive");
				refused = [categories];
				empty = false;
				expect((await open()).result.outcome).toBe("inconclusive");
				empty = true;
				refused = [categories, "/api/config/namespaces/default/unrelated"];
				expect((await open()).result.outcome).toBe("inconclusive");
				current = cases.find(entry => entry.template.endsWith("/network/allow-list"))!;
				refused = ["/api/shape/csd/namespaces/default/scripts"];
				expect((await open()).result.outcome).toBe("inconclusive");
				refused = [current.read!];
				showMarker = false;
				expect((await open()).result.outcome).toBe("inconclusive");
				showMarker = true;
				current = cases.find(entry => entry.template === cdn + "notifications/audit_logs")!;
				refused = [auditReads[0]!];
				expect((await open()).result.outcome).toBe("inconclusive");
				refused = [...auditReads, "/api/config/namespaces/default/unrelated"];
				expect((await open()).result.outcome).toBe("inconclusive");
				current = cases.find(entry => entry.template.endsWith("/cdn_cache_rule"))!;
				refused = [];
				showMarker = false;
				expect((await open()).result.outcome).toBe("inconclusive");
				showMarker = true;
				showWorkspace = false;
				expect((await open()).result.outcome).toBe("inconclusive");
				showWorkspace = true;
				wrongLanding = true;
				expect((await open()).result.outcome).toBe("inconclusive");
				redirect = false;
				expect((await open()).result.outcome).toBe("page-rendered");
				expect(forwarded).not.toContain("POST");
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	120_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each(["", "/managed_tenant/fixture"] as const)(
	"verifies each fixed Distributed Apps view through its scoped reads (%s)",
	async prefix => {
		const controller = new AbortController();
		const root = "/web/workspaces/distributed-apps/namespaces/default";
		const mesh = `${root}/mesh/service_mesh/default`;
		const sites = `${root}/sites`;
		const traffic = `${sites}/app_traffic`;
		const api = "/api/data/namespaces/default";
		const graph = `${api}/graph/service`;
		const site = `${api}/graph/site`;
		const logs = `${api}/access_logs`;
		const views = [
			{
				route: `${mesh}/alerts`,
				tag: ["vs-stellar-service-mesh-alerts", "vs-stellar-node-alerts-table"],
				reads: [],
			},
			{
				route: `${mesh}/connections`,
				tag: ["vs-stellar-service-mesh-request"],
				reads: [logs, `${logs}/aggregation`],
			},
			{ route: `${mesh}/dashboard`, tag: ["vs-stellar-service-mesh-dashboard"], reads: [graph] },
			{ route: `${mesh}/endpoints`, tag: ["vs-stellar-service-mesh", "vs-stellar-endpoints"], reads: [graph] },
			{ route: `${mesh}/graph`, tag: ["vs-stellar-service-mesh-graph"], reads: [graph] },
			{ route: `${mesh}/metrics`, tag: ["vs-stellar-service-mesh-metrics"], reads: [graph] },
			{
				route: `${mesh}/virtual_services`,
				tag: ["vs-stellar-service-mesh", "vs-stellar-virtual-services-table"],
				reads: [graph],
			},
			{
				route: traffic,
				landing: `${traffic}/graph`,
				tag: ["vs-stellar-app-traffic", "vs-stellar-traffic-graph"],
				reads: [site, graph],
			},
			{
				route: `${traffic}/graph`,
				tag: ["vs-stellar-app-traffic", "vs-stellar-traffic-graph"],
				reads: [site, graph],
			},
			{ route: `${traffic}/metrics`, tag: ["vs-stellar-app-traffic-metrics"], reads: [site] },
			{ route: `${sites}/site_list`, tag: ["vs-stellar-site-list-table"], reads: [site, graph] },
		];
		const localCatalog = new SurveyCatalog({
			routes: views.map(({ route }) => ({ template: route, labels: [], kinds: [] })),
			controls: [],
		});
		let entry = views[0]!;
		let showMarker = true;
		let wrongNamespace = false;
		let extraRead = false;
		let wrongLanding = false;
		let graphUnavailable = false;
		let activePage: () => string | undefined = () => undefined;
		const sent: string[] = [];
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix,
			token: "fixture",
			mode: "survey",
			bootstrapReads: true,
			signal: controller.signal,
			scopedReport: {
				get path() {
					return entry.route;
				},
				currentPage: () => activePage(),
			},
			fetch: (async (input, init) => {
				const route = new URL(String(input)).pathname.slice(prefix.length);
				if (init?.method === "POST") {
					sent.push(route);
					if (graphUnavailable && route === graph) return Response.json({ code: 5 }, { status: 404 });
					return Response.json({ items: [] });
				}
				const landing = wrongLanding ? `${mesh}/other` : (entry.landing ?? entry.route);
				if (route === entry.route && route !== landing)
					return new Response(null, { status: 302, headers: { location: prefix + landing } });
				if (route !== landing) return new Response(null, { status: 404 });
				const marker = showMarker
					? entry.tag.reduceRight((html, tag) => `<${tag}>${html}</${tag}>`, "<p>Fixture view</p>")
					: "<p>Other</p>";
				const end = Date.now();
				const post = (extraRead ? [...entry.reads, site] : entry.reads).map(read => ({
					path: prefix + read,
					body: read.startsWith(logs)
						? {
								namespace: wrongNamespace ? "foreign" : "default",
								query: "",
								aggs: {},
								start_time: new Date(end - 3600000).toISOString(),
								end_time: new Date(end).toISOString(),
							}
						: { namespace: wrongNamespace ? "foreign" : "default", field_selector: {} },
				}));
				return new Response(
					`<main><h1>Distributed Apps</h1>${marker}</main>
					<script>
						${JSON.stringify(post)}.forEach(({path,body}) => fetch(path,{method:"POST",headers:{
							"content-type":"application/json"
						},body:JSON.stringify(body)}));
					</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			activePage = () => browser.page.url();
			try {
				const open = async () => {
					sent.length = 0;
					await browser.page.goto("about:blank");
					return visitSurveyPage({
						page: browser.page,
						proxy,
						prefix,
						path: entry.route,
						template: entry.route,
						catalog: localCatalog,
						mode: prefix ? "managed_support" : "direct",
						signal: controller.signal,
						discover: false,
						timeout: { navigation: 2300, action: 1000 },
					});
				};
				for (entry of views) {
					const result = await open();
					expect(result).toMatchObject({
						result: entry.landing
							? { outcome: "redirect", landing: entry.landing }
							: { outcome: "page-rendered" },
						coverage: { responses: "complete" },
						distributedAppsDistinctReads: entry.reads.length,
						distributedAppsReadsInspected: entry.reads.length,
					});
					expect([...sent].sort()).toEqual([...entry.reads].sort());
				}
				entry = views[2]!;
				graphUnavailable = true;
				expect(await open()).toMatchObject({
					result: { outcome: "unavailable", landing: entry.route, distributedAppsGraphBoundary: true },
					coverage: { responses: "complete" },
					distributedAppsReadsRequested: 1,
					distributedAppsReadsInspected: 0,
					distributedAppsGraphReadsUnavailable: 1,
				});
				graphUnavailable = false;
				await open();
				const follow = (url: string, endpoint: string, body: object) =>
					browser.page.evaluate(
						async (landing, path, query) => {
							const { history } = globalThis as typeof globalThis & {
								history: { replaceState(state: unknown, title: string, url: string): void };
							};
							history.replaceState(null, "", landing);
							const response = await fetch(path, {
								method: "POST",
								headers: { "content-type": "application/json" },
								body: JSON.stringify(query),
							});
							return response.status;
						},
						prefix + url,
						prefix + endpoint,
						body,
					);
				const end = Date.now();
				expect(
					await follow(`${mesh}/connections`, logs, {
						namespace: "default",
						query: "",
						aggs: {},
						start_time: new Date(end - 3600000).toISOString(),
						end_time: new Date(end).toISOString(),
					}),
				).toBe(200);
				expect(await follow(`${mesh}/alerts;scope=all`, graph, { field_selector: {} })).toBe(200);
				expect(await follow(`${mesh}/alerts;scope=other`, graph, { field_selector: {} })).toBe(405);
				expect(await follow(`${traffic}/graph`, graph, { field_selector: {} })).toBe(405);
				extraRead = true;
				await open();
				expect(sent).toEqual([graph]);
				extraRead = false;
				wrongNamespace = true;
				expect((await open()).result.outcome).toBe("inconclusive");
				expect(sent).toEqual([]);
				wrongNamespace = false;
				showMarker = false;
				expect((await open()).result.outcome).toBe("inconclusive");
				showMarker = true;
				wrongLanding = true;
				expect((await open()).result.outcome).toBe("inconclusive");
				expect(sent).toEqual([]);
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	35_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"recovers the exact cancelled App Firewall read and records linked monitoring tabs as destinations",
	async () => {
		const controller = new AbortController();
		const namespace = "default";
		const name = "fixture-lb";
		const base = `/web/workspaces/distributed-apps/namespaces/${namespace}/load_balancers/http/ves-io-http-loadbalancer-${name}/security_monitoring`;
		const path = `${base}/app_firewall`;
		const linked = `${base}/endpoints`;
		const config = `/api/config/namespaces/${namespace}`;
		const events = `/api/data/namespaces/${namespace}/app_security/events`;
		const query = {
			namespace,
			query: `{vh_name="ves-io-http-loadbalancer-${name}"}`,
			start_time: "2026-12-31T01:00:00Z",
			end_time: "2026-12-31T01:05:00Z",
		};
		const cancelled = { ...query, aggs: { chart: { size: 1 } } };
		const current = { ...query, aggs: { chart: { size: 2 }, another: { size: 1 } } };
		const browserRead = (url: string, body: object, signal = "undefined") =>
			`fetch(${JSON.stringify(url)}, { method: "POST", headers: {"content-type": "application/json"},
				body: ${JSON.stringify(JSON.stringify(body))}, signal: ${signal} }).then(response => response.text()).catch(() => {})`;
		const catalogue = new SurveyCatalog({ routes: [{ template: path, labels: [], kinds: [] }], controls: [] });
		const aggregations: unknown[] = [];
		let currentPage: () => string | undefined = () => undefined;
		let linkedVisits = 0;
		let cancelFirstAggregation = true;
		const proxy = await startConsoleProxy({
			upstream: "https://fixture.example.test",
			prefix: "",
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: { path, currentPage: () => currentPage() },
			fetch: (async (url, init) => {
				const endpoint = new URL(String(url)).pathname;
				if (endpoint === path)
					return new Response(
						`<main><span class="breadcrumb-item">HTTP Load Balancer: ${name}</span><h1>API Classification</h1>
						<a href="${linked}"><span role="tab" aria-selected="false">API Endpoints</span></a>
						<button role="tab" aria-selected="false" onclick="this.setAttribute('aria-selected', 'true')">Area</button>
						<button aria-expanded="false" aria-controls="support-panel"
							onkeydown="if (event.key === 'Enter') {this.setAttribute('aria-expanded', 'true'); document.getElementById('support-panel').hidden = false;}">Support</button>
						<div id="support-panel" hidden>Help topics</div>
						</main><script>
						const abort = new AbortController();
						${browserRead(`${events}/aggregation`, cancelled, "abort.signal")};
						setTimeout(() => abort.abort(), 200);
						${browserRead(`${events}/aggregation`, current)};
						${browserRead(`${config}/application_inventory`, {})};
						${browserRead(`${config}/filter_sets/find`, { namespace, context_keys: ["security_monitoring_http_dashboard"] })};
						${browserRead(events, { ...current, limit: 20 })};
						${browserRead(`/api/ml/data/namespaces/${namespace}/api_endpoints/stats`, {
							namespace,
							vhosts_filter: [`ves-io-http-loadbalancer-${name}`],
							vhosts_types_filter: ["http_loadbalancer"],
							include_per_vhost_stats: false,
						})};
						</script>`,
						{ headers: { "content-type": "text/html" } },
					);
				if (endpoint === linked) linkedVisits++;
				if (endpoint === `${events}/aggregation`) {
					const body = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array));
					aggregations.push(body);
					if (body.aggs.chart.size === 1 && cancelFirstAggregation) {
						cancelFirstAggregation = false;
						const signal = init?.signal;
						return new Promise<Response>((_resolve, reject) => {
							if (signal?.aborted) reject(signal.reason);
							else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
						});
					}
				}
				return Response.json({ items: [] });
			}) as typeof fetch,
		});
		try {
			const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
			currentPage = () => browser.page.url();
			try {
				const visit = await visitSurveyPage({
					page: browser.page,
					proxy,
					prefix: "",
					path,
					template: path,
					subject: { kind: "http_loadbalancer", namespace, name },
					catalog: catalogue,
					mode: "direct",
					signal: controller.signal,
					timeout: { navigation: 6000, action: 2500 },
				});
				expect(visit).toMatchObject({
					result: { outcome: "subject-verified" },
					coverage: { interactions: "complete", responses: "complete" },
					httpSecurityReadsCancelled: 1,
				});
				expect(
					aggregations.filter(body => JSON.stringify(body) === JSON.stringify(cancelled)).length,
				).toBeGreaterThanOrEqual(2);
				expect(visit.discovered).toContainEqual({ template: linked, path: linked });
				expect(visit.controls).toContainEqual(expect.objectContaining({ label: "Area", selected: true }));
				expect(visit.controls).toContainEqual(expect.objectContaining({ label: "Support", selected: true }));
				expect(linkedVisits).toBe(0);
			} finally {
				await browser.close();
			}
		} finally {
			controller.abort();
			proxy.close();
		}
	},
	20_000,
);
