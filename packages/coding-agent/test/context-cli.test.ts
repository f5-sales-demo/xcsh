import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-cli-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
async function invoke(args: string[], input = "", preload?: string) {
	const child = Bun.spawn(
		[
			process.execPath,
			...(preload ? ["--preload", preload] : []),
			path.resolve(import.meta.dir, "../src/cli.ts"),
			"context",
			...args,
		],
		{
			cwd: root,
			env: { ...process.env, XDG_CONFIG_HOME: root, XCSH_API_URL: "", XCSH_API_TOKEN: "" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	child.stdin.write(input);
	child.stdin.end();
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { stdout, stderr, code };
}
describe("deterministic context CLI", () => {
	it("lists JSON without prompts or inference", async () => {
		const result = await invoke(["--json"]);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual([]);
		expect(result.stderr).toBe("");
	});
	it.each([
		[["show"]],
		[["delete", "demo"]],
		[["create", "demo", "https://tenant.example.test"]],
		[["rename", "demo"]],
		[["edit", "demo"]],
	])("returns usage exit 2 for %j", async args => {
		const result = await invoke(args);
		expect(result.code).toBe(2);
		expect(result.stdout).toBe("");
	});
	it("imports stdin and masks ordinary JSON output", async () => {
		const bundle = {
			version: 2,
			tokensMasked: false,
			contexts: [
				{
					id: "627dadac-72f5-414f-a586-042fdbb6b244",
					version: 4,
					kind: "connection",
					apiUrl: "https://tenant.example.test",
					apiToken: "private-synthetic-token",
					env: { XCSH_PASSWORD: "private-synthetic-password" },
				},
			],
		};
		expect((await invoke(["import", "-", "--json"], JSON.stringify(bundle))).code).toBe(0);
		const result = await invoke(["show", "tenant", "--json"]);
		expect(result.code).toBe(0);
		expect(result.stdout).not.toContain("private-synthetic");
		expect(JSON.parse(result.stdout).context.selector).toBe("tenant@627dadac-72f5-414f-a586-042fdbb6b244");
		const exported = await invoke(["export", "tenant"]);
		expect(JSON.parse(exported.stdout).tokensMasked).toBe(true);
	}, 20_000);
	it("returns execution exit 1 and safe parse errors", async () => {
		expect((await invoke(["show", "missing", "--json"])).code).toBe(1);
		const result = await invoke(["import", "-"], "secret-synthetic-invalid-json");
		expect(result.code).toBe(1);
		expect(result.stderr).not.toContain("secret-synthetic");
	});
});

it("creates and replaces tokens from stdin, validates failures and never prints secrets", async () => {
	const mock = path.join(root, "auth-fixture.ts");
	fs.writeFileSync(
		mock,
		`globalThis.fetch = async url => new URL(url).pathname.endsWith("/managed_tenants_by_user")
		? Response.json({access_config: []})
		: Response.json({items: []});`,
	);
	let result = await invoke(
		["create", "https://stdin-demo.example.test", "--token-stdin", "--json"],
		"synthetic-private-token\n",
		mock,
	);
	expect(result.code).toBe(0);
	expect(result.stdout).not.toContain("synthetic-private-token");
	const selector = JSON.parse(result.stdout).selector;
	expect(selector).toMatch(/^stdin-demo@/);
	const otherEndpoint = await invoke(
		["edit", "stdin-demo", "--url", "https://other.example.test", "--json"],
		"",
		mock,
	);
	expect(otherEndpoint.code).toBe(2);
	expect(otherEndpoint.stderr).toContain("--token-stdin");
	result = await invoke(["edit", "stdin-demo", "--token-stdin", "--json"], "synthetic-replacement-token\n", mock);
	expect(result.code).toBe(0);
	expect(result.stdout).not.toContain("synthetic-replacement-token");
	expect(JSON.parse(result.stdout).selector).toBe(selector);
	fs.writeFileSync(mock, "globalThis.fetch = async () => Response.json({}, {status: 401});");
	result = await invoke(["validate", "stdin-demo", "--json"], "", mock);
	expect(result.code).toBe(1);
	expect(JSON.parse(result.stdout).failureReason).toBe("unauthorized");
	expect((await invoke(["edit", "stdin-demo", "--token-stdin"], "one\ntwo\n", mock)).code).toBe(2);
}, 20_000);

it("sets, validates and removes a dedicated SCIM token through the CLI", async () => {
	const mock = path.join(root, "scim-fixture.ts");
	const secret = "synthetic-scim-token-for-cli";
	fs.writeFileSync(
		mock,
		`globalThis.fetch = async (url, init) => {
			if (new URL(url).pathname === "/api/web/namespaces" &&
				new Headers(init.headers).get("Authorization") === "APIToken synthetic-standard-token")
				return Response.json({items: []});
			if (new URL(url).pathname === "/api/scim/namespaces/system/v2/Users" &&
				new URL(url).search === "?count=1" && init.method === "GET" && init.redirect === "manual" &&
				new Headers(init.headers).get("Authorization") === "Bearer ${secret}")
				return Response.json({Resources: [{echo: "${secret}"}]});
			return new Response(null, {status: 403});
		};`,
	);
	expect(
		(await invoke(["create", "https://scim-demo.example.test", "--token-stdin"], "synthetic-standard-token\n", mock))
			.code,
	).toBe(0);
	expect((await invoke(["scim", "scim-demo", "set"], secret, mock)).code).toBe(2);
	const set = await invoke(["scim", "scim-demo", "set", "--token-stdin"], `${secret}\n`, mock);
	expect(set.code).toBe(0);
	expect(JSON.stringify(set)).not.toContain(secret);
	const validation = await invoke(["scim", "scim-demo", "validate", "--json"], "", mock);
	expect(validation.code).toBe(0);
	expect(JSON.parse(validation.stdout)).toEqual({ status: "connected", httpStatus: 200 });
	expect((await invoke(["validate", "scim-demo", "--json"], "", mock)).code).toBe(0);
	expect((await invoke(["export", "scim-demo", "--include-token"])).stdout).not.toContain(secret);
	expect((await invoke(["scim", "scim-demo", "remove"])).code).toBe(0);
	expect((await invoke(["scim", "scim-demo", "validate"], "", mock)).code).toBe(1);
}, 20_000);

it("saves a delegated connection and links the operating selector", async () => {
	const mock = path.join(root, "managed-fixture.ts");
	fs.writeFileSync(
		mock,
		`globalThis.fetch = async url => {
			const { pathname } = new URL(url);
			if (pathname.endsWith("/managed_tenants_by_user"))
				return Response.json({ access_config: [{ name: "example-immutable-id", link: { name: "managed-demo" } }] });
			if (pathname === "/api/web/namespaces") return Response.json({ items: [] });
			return new Response(null, { status: 403 });
		};`,
	);
	const created = await invoke(["create", "https://operating.example.test", "--token-stdin"], "synthetic-token", mock);
	expect(created.code).toBe(0);
	const connection = JSON.parse(created.stdout);
	expect(connection.selector).toBe(`operating@${connection.target.name}`);
	const linked = await invoke(["link", connection.selector]);
	expect(linked.code).toBe(0);
	const link = JSON.parse(linked.stdout);
	expect(link.target.source).toBe("local");
	expect(link.target.name).not.toBe(connection.target.name);
	expect((await invoke(["show", "operating"])).stderr).toContain("Ambiguous");
	const result = await invoke(["show", "operating", "--source", "local", "--json"]);
	expect(result.code).toBe(0);
	const details = JSON.parse(result.stdout).context;
	expect(details.delegatedAccess).toBe(true);
	expect(details).not.toHaveProperty("defaultNamespace");
	expect(details).not.toHaveProperty("delegatedTenant");
	expect((await invoke(["show", "operating:managed-demo:default"])).code).toBe(1);
}, 20_000);
