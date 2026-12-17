import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { orderDependencies } from "../src/backup/bundle";
import { backupCoverage, type JsonObject } from "../src/backup/coverage";
import { BackupReader } from "../src/backup/reader";
import { completeBackupArguments, parseBackupCommand } from "../src/backup/request";
import { type BackupBinding, runBackup } from "../src/backup/service";

let cwd: string;
beforeEach(async () => {
	cwd = await mkdtemp(join(tmpdir(), "xcsh-backup-test-"));
});
afterEach(async () => {
	await rm(cwd, { recursive: true, force: true });
});

const fixtures: Record<string, JsonObject> = {
	"/api/web/namespaces": { items: [{ name: "apps" }, { name: "shared" }, { name: "system" }] },
	"/api/config/dns/namespaces/system/dns_zones": {
		items: [{ name: "test.example", namespace: "system" }],
		metadata: { continue: "next /+?" },
	},
	"/api/config/dns/namespaces/system/dns_zones?continue=next%20%2F%2B%3F": {
		items: [],
		metadata: { has_more: false },
	},
	"/api/config/dns/namespaces/system/dns_zones/test.example": {
		create_form: { metadata: { name: "", namespace: "", description: "" }, spec: { primary: { rr_set_group: [] } } },
	},
	"/api/config/namespaces/apps/http_loadbalancers": {
		items: [
			{ name: "demo", namespace: "apps" },
			{ name: "inherited", namespace: "shared" },
		],
	},
	"/api/config/namespaces/apps/http_loadbalancers/demo": {
		create_form: {
			metadata: { name: "demo", namespace: "apps", labels: { app: "demo" } },
			spec: {
				domains: ["demo.example", "another.example"],
				http: { dns_volterra_managed: false, port: 80 },
				default_route_pools: [{ pool: { name: "demo-pool", namespace: "shared", tenant: "test" }, weight: 1 }],
				no_service_policies: {},
			},
		},
		spec: { auto_cert_info: { generated: true } },
	},
	"/api/config/namespaces/shared/origin_pools/demo-pool": {
		create_form: {
			metadata: { name: "demo-pool", namespace: "shared" },
			spec: { origin_servers: [{ public_name: { dns_name: "upstream.example" } }], port: 80, no_tls: {} },
		},
	},
	"/api/web/namespaces/apps": { create_form: { metadata: { name: "apps" }, spec: {} } },
	"/api/web/namespaces/system/tenant/settings": {
		otp_enabled: true,
		max_credentials_expiry: { max_api_token_expiry_days: 90 },
		state: "active",
	},
};

const ok = (body: unknown) => ({ status: 200, body });
function options(
	handler = (path: string): { status: number; body: unknown; retryAfter?: string } =>
		fixtures[path.replace(/\?response_format=.*/, "")]
			? ok(fixtures[path.replace(/\?response_format=.*/, "")])
			: { status: 404, body: null },
	signal = new AbortController().signal,
) {
	const requests: string[] = [];
	const binding: BackupBinding = {
		source: { tenant: "test", context: "fixture", environment: "production" },
		apiUrl: "https://test.console.ves.volterra.io",
		apiToken: "fixture-private-value",
		namespace: "apps",
		assertCurrent() {},
	};
	return {
		cwd,
		signal,
		requests,
		binding,
		bind: () => binding,
		client: {
			async readBackupConfiguration(path: string) {
				requests.push(path);
				return handler(path);
			},
		},
	};
}

describe("backup command", () => {
	test("parses repeatable filters and quoted output", () => {
		expect(
			parseBackupCommand('partial --namespace apps --namespace shared --kind origin_pool --output="local dir"'),
		).toMatchObject({
			mode: "partial",
			namespaces: ["apps", "shared"],
			kinds: ["origin_pool"],
			output: "local dir",
		});
		expect(() => parseBackupCommand("partial --dry-run")).toThrow("requires at least one");
		expect(() => parseBackupCommand("full --include-dependencies --dry-run")).toThrow();
		expect(() => parseBackupCommand('verify "bad quote')).toThrow("Unclosed");
		expect(() => parseBackupCommand("full")).toThrow("requires --output");
		expect(completeBackupArguments("resource dns_")?.some(item => item.value === "resource dns_zone ")).toBe(true);
		expect(completeBackupArguments("full --format y")).toEqual([{ value: "full --format yaml ", label: "yaml" }]);
	});

	test("previews without requests or writes", async () => {
		const config = options();
		const result = await runBackup({ mode: "full", dryRun: true }, config);
		expect(result.status).toBe("preview");
		expect(result.coveredKinds).toBe(166);
		expect(config.requests).toEqual([]);
		expect(await readdir(cwd)).toEqual([]);
	});
});

describe("backup bundles", () => {
	test("paginates DNS in system and writes a verifiable YAML bundle", async () => {
		const config = options();
		const result = await runBackup(
			{
				mode: "partial",
				namespaces: ["system", "apps"],
				kinds: ["dns_zone"],
				excludeNamespaces: ["apps"],
				format: "yaml",
				output: "snapshot",
			},
			config,
		);
		expect(config.requests.filter(path => path.includes("?continue="))).toHaveLength(2);
		expect(config.requests.filter(path => path.includes("response_format="))).toHaveLength(1);
		expect(result.files.manifest).toBe(1);
		expect(result.status).toBe("complete");
		const verified = await runBackup(
			{ mode: "verify", directory: "snapshot" },
			{
				...config,
				bind() {
					throw Error("offline");
				},
			},
		);
		expect(verified.status).toBe("verified");
		expect(verified.files).toEqual(result.files);
	});

	test("follows cross-namespace references even when a source object needs review", async () => {
		const config = options();
		const result = await runBackup(
			{ mode: "resource", kind: "http_loadbalancer", name: "demo", includeDependencies: true, output: "snapshot" },
			config,
		);
		const index = JSON.parse(await readFile(join(cwd, "snapshot/backup.json"), "utf8"));
		expect(result.files).toEqual({ manifest: 1, settings: 0, fragment: 2 });
		expect(
			index.objects.find((object: JsonObject) => object.kind === "http_loadbalancer").dependencies,
		).toContainEqual({
			field: "spec.default_route_pools[0].pool",
			kind: "origin_pool",
			name: "demo-pool",
			namespace: "shared",
			status: "captured",
		});
		expect(index.dependencyOrder).toEqual(["origin_pool/shared/demo-pool"]);
		const manifest = JSON.parse(
			await readFile(join(cwd, "snapshot/fragments/namespaces/apps/http_loadbalancer/demo.json"), "utf8"),
		);
		expect(manifest.spec.domains).toEqual(["demo.example", "another.example"]);
		expect(manifest.spec.http.dns_volterra_managed).toBe(false);
		expect(manifest.spec.auto_cert_info).toBeUndefined();
		expect(await runBackup({ mode: "verify", directory: "snapshot" }, config)).toMatchObject({ status: "verified" });
	});

	test("respects explicit dependency exclusions and records denied inventory", async () => {
		const config = options(path => {
			const fixture = fixtures[path.replace(/\?response_format=.*/, "")];
			if (path.endsWith("/app_firewalls")) return { status: 403, body: { private: "fixture-private-value" } };
			return fixture ? ok(fixture) : { status: 404, body: null };
		});
		const result = await runBackup(
			{
				mode: "partial",
				kinds: ["http_loadbalancer", "app_firewall"],
				namespaces: ["apps"],
				excludeNamespaces: ["shared"],
				includeDependencies: true,
				output: "snapshot",
			},
			config,
		);
		const index = await readFile(join(cwd, "snapshot/backup.json"), "utf8");
		expect(result).toMatchObject({
			status: "partial",
			issues: { "inventory denied": 1, "dependencies excluded": 1 },
		});
		expect(config.requests.some(path => path.includes("shared/origin_pools"))).toBe(false);
		expect(index).not.toContain("fixture-private-value");
	});

	test("projects settings separately and omits known secret values", async () => {
		const config = options(path =>
			path.includes("/tenant/settings")
				? ok(fixtures["/api/web/namespaces/system/tenant/settings"])
				: ok({
						create_form: {
							metadata: { name: "test.example", namespace: "system", description: "fixture-private-value" },
							spec: { primary: { rr_set_group: [] } },
						},
					}),
		);
		const settings = await runBackup(
			{ mode: "partial", kinds: ["tenant_settings"], output: "settings-only" },
			config,
		);
		expect(settings.files.settings).toBe(1);
		const saved = await readFile(
			join(cwd, "settings-only/settings/tenant/tenant_settings/tenant_settings.json"),
			"utf8",
		);
		expect(JSON.parse(saved)).toEqual({
			otp_enabled: true,
			max_credentials_expiry: { max_api_token_expiry_days: 90 },
		});
		const resource = await runBackup(
			{ mode: "resource", kind: "dns_zone", name: "test.example", namespace: "system", output: "snapshot" },
			config,
		);
		expect(resource.files.fragment).toBe(1);
		const fragment = await readFile(
			join(cwd, "snapshot/fragments/namespaces/system/dns_zone/test.example.json"),
			"utf8",
		);
		expect(fragment).not.toContain("fixture-private-value");
		await expect(runBackup({ mode: "verify", directory: "snapshot" }, config)).resolves.toMatchObject({
			status: "verified",
		});
	});

	test("rejects unsafe input, modifications, and symlinks even when hashes match", async () => {
		const config = options();
		await expect(
			runBackup(
				{ mode: "resource", kind: "dns_zone", name: "../escape", namespace: "system", output: "snapshot" },
				config,
			),
		).rejects.toThrow("Invalid backup");
		await runBackup(
			{ mode: "resource", kind: "dns_zone", name: "test.example", namespace: "system", output: "snapshot" },
			config,
		);
		const manifest = join(cwd, "snapshot/resources/namespaces/system/dns_zone/test.example.json");
		const original = await readFile(manifest, "utf8");
		await writeFile(manifest, `${original}\n`);
		const verify = () => runBackup({ mode: "verify", directory: "snapshot" }, config);
		await expect(verify()).rejects.toThrow("verification failed");
		const tampered = JSON.stringify({ ...JSON.parse(original), spec: { nonsense: true } });
		await writeFile(manifest, tampered);
		const indexPath = join(cwd, "snapshot/backup.json");
		const index = JSON.parse(await readFile(indexPath, "utf8"));
		index.objects[0].sha256 = createHash("sha256").update(tampered).digest("hex");
		await writeFile(indexPath, JSON.stringify(index));
		await expect(verify()).rejects.toThrow("verification failed");
		await rm(manifest);
		const external = join(cwd, "external");
		await writeFile(external, tampered);
		await symlink(external, manifest);
		await expect(verify()).rejects.toThrow("verification failed");
	});

	test("cleans staging on auth failure, cancellation, and context changes", async () => {
		const input = {
			mode: "resource",
			kind: "dns_zone",
			name: "test.example",
			namespace: "system",
			output: "snapshot",
		};
		await expect(
			runBackup(
				input,
				options(() => ({ status: 401, body: null })),
			),
		).rejects.toThrow("authentication expired");
		const abort = new AbortController();
		const config = options(() => {
			abort.abort();
			return ok({});
		}, abort.signal);
		await expect(runBackup(input, config)).rejects.toThrow();
		let changed = false;
		const switching = options(() => {
			changed = true;
			return ok({});
		});
		switching.binding.assertCurrent = () => {
			if (changed) throw new Error("context changed");
		};
		await expect(runBackup(input, switching)).rejects.toThrow("context changed");
		expect(await readdir(cwd)).toEqual([]);
	});

	test("reports inventory changes on the second read", async () => {
		let reads = 0;
		const config = options(path => {
			if (path.endsWith("/http_loadbalancers") && ++reads === 2) return ok({ items: [] });
			return ok(fixtures[path.replace(/\?response_format=.*/, "")]);
		});
		const result = await runBackup(
			{
				mode: "partial",
				kinds: ["http_loadbalancer"],
				namespaces: ["apps"],
				output: "snapshot",
			},
			config,
		);
		expect(result).toMatchObject({ status: "partial", issues: { "inventory changed": 1 } });
	});

	test("pinned registry qualifies DNS and categorizes secret prerequisites", () => {
		expect(backupCoverage.get("dns_zone")).toMatchObject({ scope: "system", disposition: "partial" });
		expect(backupCoverage.get("cloud_credentials")?.disposition).toBe("manual prerequisite");
		expect(backupCoverage.get("tenant_configuration")?.disposition).toBe("excluded");
	});
});

test("GET retries exhaust and a continuation loop is rejected", async () => {
	let attempts = 0;
	const signal = new AbortController().signal;
	const reader = new BackupReader(
		{
			readBackupConfiguration: async () => {
				attempts++;
				return { status: 429, body: null, retryAfter: "0" };
			},
		},
		signal,
		() => {},
		0,
	);
	await expect(reader.get("/api/web/namespaces")).rejects.toThrow("unavailable");
	expect(attempts).toBe(4);
	const looping = new BackupReader(
		{ readBackupConfiguration: async () => ok({ items: [], continue: "same" }) },
		signal,
		() => {},
		0,
	);
	await expect(looping.list("/api/web/namespaces", () => {})).rejects.toThrow("changed");
});

test("orders validated manifest prerequisites before dependents and records cycles", () => {
	const base = { outcome: "captured", type: "manifest", namespace: "apps" } as const;
	const a = { ...base, kind: "origin_pool", name: "a" };
	const b = { ...base, kind: "healthcheck", name: "b" };
	const linked = {
		...a,
		dependencies: [
			{ kind: b.kind, name: b.name, namespace: b.namespace, field: "spec.healthcheck", status: "captured" as const },
		],
	};
	expect(orderDependencies([linked, b])).toEqual({
		dependencyOrder: ["healthcheck/apps/b", "origin_pool/apps/a"],
		dependencyCycles: [],
	});
	expect(
		orderDependencies([
			linked,
			{
				...b,
				dependencies: [
					{ kind: a.kind, name: a.name, namespace: a.namespace, field: "spec.test", status: "captured" },
				],
			},
		]).dependencyCycles,
	).toEqual(["healthcheck/apps/b", "origin_pool/apps/a"]);
});
