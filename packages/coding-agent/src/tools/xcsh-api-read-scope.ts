import { createHash } from "node:crypto";
import { appendFileSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

const QUERY_POSTS = new Set([
	"access_logs",
	"access_logs/aggregation",
	"app_security/events",
	"app_security/events/aggregation",
	"audit_logs",
	"audit_logs/scroll",
]);
const QUERY_GETS = new Set(["alerts/history", "dns_load_balancers/health_status"]);
const LIVE_MUTATION_NAMESPACE = /^xcsh-qa-mut-[a-f0-9]{12}$/;
const LIVE_MUTATION_NAME = "xcsh-qa-healthcheck";
const FIXTURE_NAME = /^xcsh-qa-(healthcheck|pool|lb)-[a-f0-9]{12}$/;
const QUOTA_ROUTES = new Set(["/api/web/namespaces/system/quota/usage", "/api/web/namespaces/system/quota/limits"]);
const NAMESPACE = /^[a-z0-9][a-z0-9_.-]{0,62}$/;

function hasScope(value: unknown, namespace: string): boolean {
	if (Array.isArray(value)) return value.every(item => hasScope(item, namespace));
	if (value && typeof value === "object") {
		return Object.entries(value).every(([key, item]) =>
			key.toLowerCase() === "namespace" ? item === namespace : hasScope(item, namespace),
		);
	}
	if (typeof value !== "string") return true;
	return [...value.matchAll(/\bnamespace\s*([^,}\s][^,}]*)/gi)].every(
		([, predicate]) => predicate.trim() === `="${namespace}"`,
	);
}

export function allowsScopedRead(method: string, url: URL, body: unknown, namespace: string): boolean {
	if (
		url.pathname.includes("%") ||
		![...url.searchParams].every(([key, value]) => hasScope({ [key]: value }, namespace))
	)
		return false;
	const configuration = `/api/config/namespaces/${namespace}/`;
	const data = `/api/data/namespaces/${namespace}/`;
	if (url.pathname.startsWith(configuration)) {
		return (
			method === "GET" &&
			body === undefined &&
			/^[a-z_]+(?:\/[a-z0-9][a-z0-9_.-]*)?$/.test(url.pathname.slice(configuration.length))
		);
	}
	if (url.pathname === `/api/config/dns/namespaces/${namespace}/dns_load_balancers`)
		return method === "GET" && body === undefined;
	if (!url.pathname.startsWith(data)) return false;
	const route = url.pathname.slice(data.length);
	if (method === "GET") return body === undefined && QUERY_GETS.has(route);
	return (
		method === "POST" &&
		QUERY_POSTS.has(route) &&
		!!body &&
		typeof body === "object" &&
		!Array.isArray(body) &&
		hasScope(body, namespace)
	);
}

type Fixture = {
	collection: "healthchecks" | "origin_pools" | "http_loadbalancers";
	name: string;
	methods: Array<"POST" | "PUT" | "DELETE">;
	healthcheck?: string;
	domain?: string;
};

type ScopeConfig = {
	origin: string;
	profileId: string;
	namespace: string;
	credential: string;
	healthcheck?: string;
	fixtures?: Fixture[];
};

function validFixtures(fixtures: Fixture[], namespace: string): boolean {
	return (
		Array.isArray(fixtures) &&
		fixtures.length >= 1 &&
		fixtures.length <= 2 &&
		new Set(fixtures.map(fixture => fixture?.collection)).size === fixtures.length &&
		fixtures.every(fixture => {
			const kind = FIXTURE_NAME.exec(fixture?.name)?.[1];
			if (fixture?.collection === "http_loadbalancers") {
				return (
					kind === "lb" &&
					fixtures.length === 1 &&
					LIVE_MUTATION_NAMESPACE.test(namespace) &&
					fixture.healthcheck === undefined &&
					Array.isArray(fixture.methods) &&
					fixture.methods.join(",") === "POST,DELETE" &&
					typeof fixture.domain === "string" &&
					fixture.domain.startsWith(`${fixture.name}.`) &&
					/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(fixture.domain)
				);
			}
			return (
				Array.isArray(fixture?.methods) &&
				fixture.methods.length >= 1 &&
				new Set(fixture.methods).size === fixture.methods.length &&
				fixture.methods.every(method => method === "POST" || method === "PUT") &&
				fixture.domain === undefined &&
				((fixture.collection === "healthchecks" && kind === "healthcheck" && fixture.healthcheck === undefined) ||
					(fixture.collection === "origin_pools" &&
						kind === "pool" &&
						fixtures.some(
							target => target?.collection === "healthchecks" && target.name === fixture.healthcheck,
						)))
			);
		})
	);
}

function allowsDeclaredFixture(
	method: string,
	url: URL,
	body: unknown,
	namespace: string,
	fixtures: Fixture[],
): boolean {
	if (url.search || url.hash) return false;
	if (method === "GET" && body === undefined && QUOTA_ROUTES.has(url.pathname))
		return fixtures.some(fixture => fixture.methods.includes("POST"));
	return fixtures.some(fixture => {
		const collection = `/api/config/namespaces/${namespace}/${fixture.collection}`;
		const named = `${collection}/${fixture.name}`;
		if (method === "GET")
			return (
				body === undefined &&
				(url.pathname === named ||
					(fixture.collection === "http_loadbalancers" && url.pathname === `${named}/get-dns-info`))
			);
		if (method === "DELETE") return fixture.methods.includes(method) && url.pathname === named && body === undefined;
		if (method !== "POST" && method !== "PUT") return false;
		if (!fixture.methods.includes(method) || url.pathname !== (method === "POST" ? collection : named)) return false;
		const object = body as {
			metadata?: { name?: string; namespace?: string; description?: string };
			spec?: {
				healthcheck?: Array<{ name?: string; namespace?: string }>;
				domains?: string[];
				https_auto_cert?: unknown;
				advertise_on_public_default_vip?: unknown;
			};
		} | null;
		if (
			!object?.spec ||
			typeof object.spec !== "object" ||
			Array.isArray(object.spec) ||
			object.metadata?.name !== fixture.name ||
			object.metadata.namespace !== namespace ||
			object.metadata.description !== "xcsh mutation acceptance " + fixture.name ||
			!hasScope(body, namespace)
		)
			return false;
		if (fixture.collection === "healthchecks") return true;
		if (fixture.collection === "http_loadbalancers") {
			const { domains, https_auto_cert, advertise_on_public_default_vip } = object.spec;
			return (
				Array.isArray(domains) &&
				domains.length === 1 &&
				domains[0] === fixture.domain &&
				!!https_auto_cert &&
				typeof https_auto_cert === "object" &&
				!Array.isArray(https_auto_cert) &&
				!!advertise_on_public_default_vip &&
				typeof advertise_on_public_default_vip === "object" &&
				!Array.isArray(advertise_on_public_default_vip) &&
				Object.keys(advertise_on_public_default_vip).length === 0 &&
				Object.keys(object.spec).length === 3
			);
		}
		const checks = object.spec.healthcheck;
		return (
			Array.isArray(checks) &&
			checks.length === 1 &&
			checks[0]?.name === fixture.healthcheck &&
			checks[0]?.namespace === namespace
		);
	});
}

export function allowsFixtureMutation(
	method: string,
	url: URL,
	body: unknown,
	namespace: string,
	name: string,
): boolean {
	if (!LIVE_MUTATION_NAMESPACE.test(namespace) || name !== LIVE_MUTATION_NAME || url.search || url.hash) return false;
	const collection = "/api/config/namespaces/" + namespace + "/healthchecks";
	const named = collection + "/" + name;
	if (method === "GET") return body === undefined && (url.pathname === named || QUOTA_ROUTES.has(url.pathname));
	if (method === "DELETE") return body === undefined && url.pathname === named;
	if (
		(method === "PUT" ? url.pathname !== named : method !== "POST" || url.pathname !== collection) ||
		!body ||
		typeof body !== "object" ||
		Array.isArray(body)
	)
		return false;
	const metadata = (body as { metadata?: { name?: string; namespace?: string } }).metadata;
	return metadata?.name === name && metadata.namespace === namespace && hasScope(body, namespace);
}

/** Restricts the real tool's transport in an owner-private installed acceptance session. */
export class XcApiReadScope {
	static load(): XcApiReadScope | undefined {
		const file = process.env.XCSH_LIVE_QA_POLICY;
		if (!file) return;
		const directory = dirname(file);
		const user = process.getuid?.();
		const fileMode = lstatSync(file);
		const dirMode = lstatSync(directory);
		if (
			!isAbsolute(file) ||
			!fileMode.isFile() ||
			!dirMode.isDirectory() ||
			[fileMode, dirMode].some(stat => stat.uid !== user || (stat.mode & 0o077) !== 0)
		) {
			throw new Error("XC API read scope requires an owner-private policy and directory");
		}
		const config = JSON.parse(readFileSync(file, "utf8")) as ScopeConfig;
		const url = new URL(config.origin);
		if (
			url.protocol !== "https:" ||
			url.origin !== config.origin ||
			!NAMESPACE.test(config.namespace) ||
			(config.healthcheck !== undefined &&
				(!LIVE_MUTATION_NAMESPACE.test(config.namespace) || config.healthcheck !== LIVE_MUTATION_NAME)) ||
			(config.fixtures !== undefined &&
				(config.healthcheck !== undefined || !validFixtures(config.fixtures, config.namespace))) ||
			!config.profileId ||
			!/^[a-f0-9]{64}$/.test(config.credential)
		) {
			throw new Error("Invalid XC API read scope policy");
		}
		const scope = new XcApiReadScope(config, join(directory, "wire"));
		writeFileSync(join(directory, "ready"), "ready\n", { mode: 0o600 });
		return scope;
	}

	readonly #config: ScopeConfig;
	readonly #wire: string;
	readonly #writes = new Set<string>();

	private constructor(config: ScopeConfig, wire: string) {
		this.#config = config;
		this.#wire = wire;
	}

	matches(
		origin: string | undefined,
		profileId: string | undefined,
		namespace: string | undefined,
		token: string | undefined,
	): boolean {
		return (
			origin?.replace(/\/+$/, "") === this.#config.origin &&
			profileId === this.#config.profileId &&
			namespace === this.#config.namespace &&
			!!token &&
			this.#matchesCredential(`APIToken ${token}`)
		);
	}

	get namespace(): string {
		return this.#config.namespace;
	}

	get allowsMergeUpdate(): boolean {
		return !!this.#config.healthcheck || !!this.#config.fixtures?.some(fixture => fixture.methods.includes("PUT"));
	}

	allowsMethod(method: string): boolean {
		return (
			method === "GET" ||
			method === "POST" ||
			(method === "PUT" && this.allowsMergeUpdate) ||
			(method === "DELETE" &&
				(!!this.#config.healthcheck ||
					!!this.#config.fixtures?.some(fixture => fixture.methods.includes("DELETE"))))
		);
	}

	get explanation(): string {
		if (this.#config.healthcheck || this.#config.fixtures)
			return `This session permits only declared fixture operations in ${this.namespace}.`;
		return `This session permits only scoped reads in ${this.namespace}.`;
	}

	blocked(): void {
		this.#record({ blocked: true });
	}

	#matchesCredential(header: string): boolean {
		return createHash("sha256").update(header).digest("hex") === this.#config.credential;
	}

	#record(entry: object): void {
		appendFileSync(this.#wire, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
	}

	#allowsRequest(method: string, url: URL, body: unknown): boolean {
		const { healthcheck, fixtures } = this.#config;
		if (healthcheck) return allowsFixtureMutation(method, url, body, this.namespace, healthcheck);
		if (fixtures) return allowsDeclaredFixture(method, url, body, this.namespace, fixtures);
		return allowsScopedRead(method, url, body, this.namespace);
	}

	async fetch(rawUrl: string, init: RequestInit): Promise<Response> {
		const url = new URL(rawUrl);
		const headers = new Headers(init.headers);
		const method = (init.method ?? "GET").toUpperCase();
		let body: unknown;
		if (init.body !== undefined) {
			try {
				body = typeof init.body === "string" ? JSON.parse(init.body) : null;
			} catch {
				body = null;
			}
		}
		const fixtureWrite = method !== "GET" && !!(this.#config.healthcheck || this.#config.fixtures);
		const writeKey = `${method} ${url.pathname}`;
		if (
			url.origin !== this.#config.origin ||
			url.username ||
			url.password ||
			!this.#matchesCredential(headers.get("authorization") ?? "") ||
			!this.#allowsRequest(method, url, body) ||
			(fixtureWrite && this.#writes.has(writeKey))
		) {
			this.blocked();
			return Response.json({ message: this.explanation }, { status: 403 });
		}
		if (fixtureWrite) this.#writes.add(writeKey);
		const request = { method, path: url.pathname + url.search, body, requestId: headers.get("x-request-id") };
		let response: Response;
		try {
			response = await fetch(rawUrl, { ...init, redirect: "error" });
		} catch (error) {
			this.#record({ ...request, status: 0 });
			throw error;
		}
		let cursor: string | undefined;
		if (method === "POST" && /\/audit_logs(?:\/scroll)?$/.test(url.pathname)) {
			const data = (await response
				.clone()
				.json()
				.catch(() => null)) as { scroll_id?: unknown } | null;
			if (typeof data?.scroll_id === "string") cursor = data.scroll_id;
		}
		this.#record({ ...request, status: response.status, cursor });
		return response;
	}
}
