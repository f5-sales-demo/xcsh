import { describe, expect, it } from "bun:test";
import { CONSOLE_CATALOG_DATA } from "../../src/internal-urls/console-catalog.generated";
import {
	canonicalizeResource,
	createConsoleResolver,
	resolveEmbeddedConsole,
} from "../../src/internal-urls/console-resolve";
import { parseInternalUrl } from "../../src/internal-urls/parse";

const catalog = {
	version: "test",
	workflows: {
		"http-load-balancer/create":
			"id: http-load-balancer-create\nlabel: Create HTTP Load Balancer\nsteps:\n  - id: navigate-to-list\n    action: navigate\n    url: /web/.../http_loadbalancers\n  - id: save\n    action: click\n    selector: \"button:text('Add HTTP Load Balancer')\"\n",
	},
	resources: {
		"http-load-balancer":
			"id: http-load-balancer\nlabel: HTTP Load Balancers\nconsole:\n  route_prefix: /web/workspaces/web-app-and-api-protection\n  route_pattern: /namespaces/{namespace}/manage/load_balancers/http_loadbalancers\n  menu_path: [Web App & API Protection, Manage, Load Balancers, HTTP Load Balancers]\n",
	},
	routes: {},
	navigation: null,
};

describe("createConsoleResolver", () => {
	it("lists resources at the root", async () => {
		const r = createConsoleResolver(catalog);
		const res = await r.resolve(parseInternalUrl("xcsh://console/") as never);
		expect(res.contentType).toBe("text/markdown");
		expect(res.content).toContain("http-load-balancer");
	});

	it("renders a resource's route and operations", async () => {
		const r = createConsoleResolver(catalog);
		const res = await r.resolve(parseInternalUrl("xcsh://console/http-load-balancer") as never);
		expect(res.content).toContain(
			"/web/workspaces/web-app-and-api-protection/namespaces/{namespace}/manage/load_balancers/http_loadbalancers",
		);
		expect(res.content).toContain("create");
	});

	it("renders route_pattern alone when route_prefix is absent", async () => {
		const noPrefix = {
			...catalog,
			resources: {
				"bare-resource":
					"id: bare-resource\nlabel: Bare Resource\nconsole:\n  route_pattern: /some/bare/path\n  menu_path: [Admin, Bare]\n",
			},
		};
		const r = createConsoleResolver(noPrefix);
		const res = await r.resolve(parseInternalUrl("xcsh://console/bare-resource") as never);
		expect(res.content).toContain("/some/bare/path");
		expect(res.content).not.toContain("/web/workspaces/");
	});

	it("renders ordered workflow steps for a resource/operation", async () => {
		const r = createConsoleResolver(catalog);
		const res = await r.resolve(parseInternalUrl("xcsh://console/http-load-balancer/create") as never);
		expect(res.content).toContain("navigate-to-list");
		expect(res.content).toContain("Add HTTP Load Balancer");
	});

	it("does not stringify malformed route or action values", async () => {
		const malformed = {
			...catalog,
			resources: {
				broken: "id: broken\nlabel: Broken\nconsole:\n  route_pattern:\n    nested: value\n",
			},
			workflows: {
				"broken/create":
					"id: broken-create\nlabel: Broken create\nsteps:\n  - id: malformed\n    action:\n      nested: value\n    description: malformed action\n",
			},
		};
		const resolver = createConsoleResolver(malformed);
		const resource = await resolver.resolve(parseInternalUrl("xcsh://console/broken") as never);
		const workflow = await resolver.resolve(parseInternalUrl("xcsh://console/broken/create") as never);

		expect(resource.content).not.toContain("[object Object]");
		expect(resource.content).not.toContain("**Route:**");
		expect(workflow.content).not.toContain("[object Object]");
		expect(workflow.content).toContain("**unknown**");
	});
});

const has = !!CONSOLE_CATALOG_DATA.resources["health-check"];

describe.skipIf(!has)("console resource canonicalization", () => {
	it("maps near-miss names to the canonical key", () => {
		for (const n of ["healthcheck", "health_check", "healthchecks", "Health-Check"]) {
			expect(canonicalizeResource(n, CONSOLE_CATALOG_DATA)).toBe("health-check");
		}
	});
	it("returns null for a genuinely unknown resource", () => {
		expect(canonicalizeResource("nonexistent-thing", CONSOLE_CATALOG_DATA)).toBeNull();
	});
	it("a near-miss resource URL renders the canonical resource, not 'Unknown'", async () => {
		const r = createConsoleResolver(CONSOLE_CATALOG_DATA);
		const res = await r.resolve({
			rawPathname: "/healthcheck",
			pathname: "/healthcheck",
			rawHost: "console",
			href: "xcsh://console/healthcheck",
		} as never);
		expect(res.content).not.toMatch(/Unknown console resource/);
		expect(res.content).toMatch(/health-check\/create/);
	});
	it("a truly unknown resource lists available resources", async () => {
		const r = createConsoleResolver(CONSOLE_CATALOG_DATA);
		const res = await r.resolve({
			rawPathname: "/nope",
			pathname: "/nope",
			rawHost: "console",
			href: "xcsh://console/nope",
		} as never);
		expect(res.content).toMatch(/Available resources/);
		expect(res.content).toMatch(/health-check/);
	});
});

describe("embedded Console planning contracts", () => {
	const workflows = Object.keys(CONSOLE_CATALOG_DATA.workflows).filter(key => /\/(?:create|read|update)$/.test(key));

	it.skipIf(workflows.length === 0)("renders every create, read and update step contract", async () => {
		for (const key of workflows) {
			const uri = `xcsh://console/${key}`;
			const resolved = await resolveEmbeddedConsole(uri);
			expect(resolved.sourcePath).toBe(uri);
			expect(resolved.content).toContain("## Steps");
			expect(resolved.content).toMatch(/^1\. \*\*\w+/m);
		}
	});
});
