import { expect, test } from "bun:test";
import { startConsoleProxy } from "../src/services/chrome-console/proxy";
import { SurveyCatalog } from "../src/services/chrome-console/survey-queue";
import {
	collectConsoleResponseReferences,
	inspectSurveyJson,
	visitSurveyResponse,
} from "../src/services/chrome-console/survey-response";

const upstream = "https://fixture.example.test";
const prefix = "/managed_tenant/example";
const home = "/web/home";
const next = "/web/workspaces/fixture";
const old = "/web/workspaces/old";
const catalog = new SurveyCatalog({
	routes: [{ template: home, labels: [], kinds: [] }],
	controls: [],
});

test("finds first-party HTML and JSON references and binds managed scope before recursion", async () => {
	const scope = { source: new URL(upstream + prefix + home), prefix, catalog };
	const html =
		'<a href="' +
		prefix +
		next +
		'">Open</a>' +
		'<a href="/web/home">Unscoped</a>' +
		'<a href="https://another.example.test/web/home">Outside</a>' +
		'<a href="' +
		prefix +
		'/web/app.js">Script asset</a>' +
		'<form action="' +
		prefix +
		'/web/workspaces/editor"></form>';
	const links = await collectConsoleResponseReferences(html, "text/html", scope);
	expect(links.references).toEqual([
		{ template: next, scoped: true, catalogued: false },
		{ template: home, scoped: false, catalogued: true },
	]);
	expect(links.discovered).toEqual([{ template: next, path: next }]);
	const values = JSON.stringify({ nested: [{ href: prefix + home }, { href: prefix + next }] });
	expect((await collectConsoleResponseReferences(values, "application/json", scope)).references).toEqual([
		{ template: next, scoped: true, catalogued: false },
		{ template: home, scoped: true, catalogued: true },
	]);
});

test("records identical HTTP 200 shells separately from rendered routes and follows explicit redirects", async () => {
	const controller = new AbortController();
	const calls: Array<{ path: string; method?: string }> = [];
	const proxy = await startConsoleProxy({
		upstream,
		prefix,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		fetch: (async (url, init) => {
			const path = new URL(String(url)).pathname;
			calls.push({ path, method: init?.method });
			if (path === prefix + old) return new Response(null, { status: 302, headers: { location: prefix + next } });
			return new Response(`<script src="/cdn/site.js"></script><a href="${prefix}${next}">View</a>`, {
				headers: { "content-type": "text/html" },
			});
		}) as typeof fetch,
	});
	const visit = (path: string) =>
		visitSurveyResponse({
			proxy,
			prefix,
			upstream,
			path,
			catalog,
			signal: controller.signal,
		});
	try {
		const first = await visit(home);
		const second = await visit(next);
		expect(first.result.outcome).toBe("response-inspected");
		expect(first.response?.status).toBe(200);
		expect(first.bodyDigest).toBeDefined();
		expect(first.bodyDigest).toBe(second.bodyDigest);
		expect(first.discovered).toEqual([{ template: next, path: next }]);
		expect((await visit(old)).result).toEqual({ outcome: "redirect", landing: next });
		expect(calls).toEqual([home, next, old].map(path => ({ path: prefix + path, method: "GET" })));
	} finally {
		controller.abort();
		proxy.close();
	}
});

test("streams split JSON references without retaining the body", async () => {
	const source = new URL("https://fixture.example.test/api/web/items");
	const input = Buffer.from(
		JSON.stringify({
			"/web/not-a-value": "ignored",
			routes: ["/web/workspaces/café", "https://outside.example.test/web/workspaces/other"],
			payload: "x".repeat(6 * 1024 * 1024),
		}),
	);
	const reader = inspectSurveyJson(source);
	try {
		const split = input.indexOf(Buffer.from("é")) + 1;
		await reader.write(input.subarray(0, split));
		for (let offset = split; offset < input.length; offset += 4_097) {
			await reader.write(input.subarray(offset, offset + 4_097));
		}
		expect(await reader.finish()).toEqual({ jsonReferences: ["/web/workspaces/café"] });
	} finally {
		reader.close();
	}
});

test("reports invalid JSON and overlong candidate references as gaps", async () => {
	const source = new URL("https://fixture.example.test/api/web/items");
	for (const [body, gap] of [
		['["/web/workspaces/unfinished"', "parse-failed"],
		[JSON.stringify(`/web/${"x".repeat(16 * 1024)}`), "truncated"],
	] as const) {
		const reader = inspectSurveyJson(source);
		try {
			await reader.write(Buffer.from(body));
			expect(await reader.finish()).toEqual({ gap });
		} finally {
			reader.close();
		}
	}
});
