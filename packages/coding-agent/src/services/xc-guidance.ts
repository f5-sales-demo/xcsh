import {
	defaultTlsPolicy,
	guidanceSections,
	guidanceTopics,
	pinnedGuidanceSchema,
	tls13Policy,
	unattachedHealthSection,
} from "./xc-guidance-content";
import type { GuidanceContinuation, GuidanceQuery, GuidanceTarget } from "./xc-guidance-intent";
import { guidanceGoals, guidanceName } from "./xc-guidance-intent";
import type { XcshRequestScope } from "./xcsh-request-scope";

export interface GuidanceFact {
	field: string;
	value: string;
}

export interface GuidancePreview {
	field: string;
	value: Record<string, unknown>;
	remove?: readonly string[];
	example?: boolean;
	resource?: GuidanceTarget;
}

export interface GuidanceRead {
	target: GuidanceTarget;
	path: string;
	status?: number;
	outcome: "verified" | "unavailable" | "identity-mismatch";
}

export interface GuidanceReport {
	schemaVersion: 1;
	goal: string;
	feasibility: string;
	console: string;
	steps: readonly string[];
	fields: readonly string[];
	verification: readonly string[];
	limitations: readonly string[];
	sources: readonly string[];
	current: GuidanceFact[];
	reads: GuidanceRead[];
	requestScope?: XcshRequestScope;
	continuation: GuidanceContinuation;
	clarification?: string;
	preview?: GuidancePreview;
}

export function object(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function objects(value: unknown): Record<string, unknown>[] {
	return Array.isArray(value) ? value.map(object) : [];
}

export function guidanceReference(
	value: unknown,
	namespace?: string,
): { name: string; namespace?: string } | undefined {
	const ref = object(value);
	if (!guidanceName(ref.name) || (ref.namespace && !guidanceName(ref.namespace))) return;
	return { name: ref.name, namespace: guidanceName(ref.namespace) ? ref.namespace : namespace };
}

function enumValue(value: unknown, choices: readonly string[]): string {
	return typeof value === "string" && choices.includes(value) ? value : "unknown";
}

function selected(record: Record<string, unknown>, choices: readonly string[]): string {
	const known = choices.filter(choice => record[choice] !== null && record[choice] !== undefined);
	return known.length === 1 ? known[0]! : "unknown";
}

function tlsScope(spec: Record<string, unknown>) {
	const branch = selected(spec, ["http", "https_auto_cert", "https"]);
	if (branch === "https_auto_cert") return { field: "spec.https_auto_cert", config: object(spec.https_auto_cert) };
	if (branch === "https") {
		const https = object(spec.https);
		const tls = selected(https, ["tls_parameters", "tls_cert_params"]);
		if (tls !== "unknown") return { field: `spec.https.${tls}`, config: object(https[tls]) };
	}
	return { field: "spec", config: {}, missing: branch === "http" ? "HTTP listener" : "HTTPS branch unresolved" };
}

function tlsFacts(field: string, config: Record<string, unknown>): GuidanceFact[] {
	const policy = object(config.tls_config);
	const profile = selected(policy, ["default_security", "medium_security", "low_security", "custom_security"]);
	const facts = [{ field: `${field}.tls_config`, value: profile }];
	if (profile === "custom_security") {
		const version = ["TLSv1_0", "TLSv1_1", "TLSv1_2", "TLSv1_3"];
		const custom = object(policy.custom_security);
		facts.push(
			{ field: `${field}.tls_config.custom_security.min_version`, value: enumValue(custom.min_version, version) },
			{ field: `${field}.tls_config.custom_security.max_version`, value: enumValue(custom.max_version, version) },
		);
	}
	return facts;
}

function knownRouteFacts(spec: Record<string, unknown>, namespace?: string): GuidanceFact[] {
	const routes = objects(spec.routes);
	return [
		{ field: "spec.routes", value: `${routes.length} configured routes` },
		{
			field: "spec.default_route_pools",
			value:
				objects(spec.default_route_pools)
					.map(entry => guidanceReference(entry.pool, namespace))
					.flatMap(ref => (ref ? [`${ref.namespace ? `${ref.namespace}/` : ""}${ref.name}`] : []))
					.join(", ") || "No current reference in this field",
		},
		...routes.slice(0, 12).map((route, index) => {
			const simple = object(route.simple_route);
			const path = selected(object(simple.path), ["path", "prefix", "regex"]);
			const method =
				typeof simple.http_method === "string" && /^[A-Z_]{1,20}$/.test(simple.http_method)
					? simple.http_method
					: undefined;
			const pools = objects(simple.origin_pools)
				.flatMap(entry => {
					const ref = guidanceReference(entry.pool, namespace);
					return ref ? [`${ref.namespace ? `${ref.namespace}/` : ""}${ref.name}`] : [];
				})
				.join(", ");
			const type = selected(route, [
				"simple_route",
				"redirect_route",
				"direct_response_route",
				"custom_route_object",
			]);
			return {
				field: `spec.routes[${index}]`,
				value: [
					selected(route, ["route_state_enabled", "route_state_disabled"]),
					type,
					path !== "unknown" ? `${path} path match` : undefined,
					method,
					pools,
				]
					.filter(Boolean)
					.join(" · "),
			};
		}),
	];
}

function wafFacts(spec: Record<string, unknown>): GuidanceFact[] {
	const detection = object(spec.detection_settings);
	return [
		{ field: "spec enforcement mode", value: selected(spec, ["blocking", "monitoring"]) },
		{
			field: "spec.detection_settings staging",
			value: selected(detection, ["stage_new_signatures", "stage_new_and_updated_signatures", "disable_staging"]),
		},
	];
}

function exactRoute(spec: Record<string, unknown>, path?: string) {
	if (!path) return;
	const matches = objects(spec.routes).flatMap((route, index) => {
		const simple = object(route.simple_route);
		return route.route_state_disabled == null && object(simple.path).path === path
			? [{ index, simple, options: object(simple.advanced_options) }]
			: [];
	});
	return matches.length === 1 ? matches[0] : undefined;
}

function healthFacts(spec: Record<string, unknown>): GuidanceFact[] {
	const type = selected(spec, ["http_health_check", "tcp_health_check", "udp_icmp_health_check"]);
	const http = object(spec.http_health_check);
	const path = typeof http.path === "string" && /^\/[a-zA-Z0-9/_.-]{0,120}$/.test(http.path) ? http.path : undefined;
	const codes = Array.isArray(http.expected_status_codes)
		? http.expected_status_codes
				.filter(code => typeof code === "string" && /^\d{3}(?:-\d{3})?$/.test(code))
				.slice(0, 16)
		: [];
	return [
		{ field: "spec check type", value: type },
		...(path ? [{ field: "spec.http_health_check.path", value: path }] : []),
		...(codes.length ? [{ field: "spec.http_health_check.expected_status_codes", value: codes.join(", ") }] : []),
		...["interval", "timeout", "healthy_threshold", "unhealthy_threshold"].flatMap(field =>
			typeof spec[field] === "number" ? [{ field: `spec.${field}`, value: String(spec[field]) }] : [],
		),
	];
}

export interface GuidanceConfiguration {
	spec: Record<string, unknown>;
	related?: { target: GuidanceTarget; spec: Record<string, unknown> }[];
}

function currentFacts(query: GuidanceQuery, config: GuidanceConfiguration): GuidanceFact[] {
	const { spec, related } = config;
	switch (query.family) {
		case "listener": {
			const listener = tlsScope(spec);
			return listener.missing
				? [{ field: "Listener type", value: listener.missing }]
				: tlsFacts(listener.field, listener.config);
		}
		case "origin": {
			if (selected(spec, ["no_tls", "use_tls"]) !== "use_tls")
				return [
					{
						field: "TLS on pool",
						value: selected(spec, ["no_tls", "use_tls"]) === "no_tls" ? "Disabled" : "Unknown",
					},
				];
			const tls = object(spec.use_tls);
			return [
				...tlsFacts("spec.use_tls", tls),
				{
					field: "spec.use_tls verification",
					value: selected(tls, ["volterra_trusted_ca", "use_server_verification", "skip_server_verification"]),
				},
				{ field: "spec.use_tls SNI mode", value: selected(tls, ["sni", "use_host_header_as_sni", "disable_sni"]) },
				{
					field: "spec.use_tls session caching",
					value: selected(tls, ["default_session_key_caching", "disable_session_key_caching", "max_session_keys"]),
				},
			];
		}
		case "health":
			if (query.target?.kind === "health-check") return healthFacts(spec);
			return [
				{
					field: "spec.healthcheck",
					value:
						objects(spec.healthcheck)
							.flatMap(row => {
								const ref = guidanceReference(row, query.target?.namespace);
								return ref ? [`${ref.namespace ? `${ref.namespace}/` : ""}${ref.name}`] : [];
							})
							.join(", ") || "No check reference observed",
				},
				{
					field: "spec health check port",
					value:
						typeof spec.health_check_port === "number"
							? String(spec.health_check_port)
							: spec.same_as_endpoint_port != null
								? "Same as endpoint port"
								: "Unknown",
				},
				...(related?.flatMap(({ target, spec }) => [
					{ field: "Health check", value: `${target.namespace}/${target.name}` },
					...healthFacts(spec),
				]) ?? []),
			];
		case "waf": {
			if (query.target?.kind === "waf-policy") return wafFacts(spec);
			const route = exactRoute(spec, query.path);
			return [
				{
					field: "Load balancer WAF",
					value:
						guidanceReference(spec.app_firewall)?.name ??
						(spec.disable_waf != null ? "Disabled" : "Attachment unresolved"),
				},
				...(route
					? [
							{
								field: `spec.routes[${route.index}].simple_route.advanced_options`,
								value:
									guidanceReference(route.options.app_firewall)?.name ??
									(selected(route.options, ["app_firewall", "inherited_waf", "disable_waf"]) === "disable_waf"
										? "Disabled on this configured route"
										: "No explicit policy in this route"),
							},
						]
					: []),
				{
					field: "Routes with explicit WAF choice",
					value: String(
						objects(spec.routes).filter(route => {
							const options = object(object(route.simple_route).advanced_options);
							return options.app_firewall != null || options.disable_waf != null;
						}).length,
					),
				},
				...(related?.flatMap(({ target, spec }) => [
					{ field: "App firewall", value: `${target.namespace}/${target.name}` },
					...wafFacts(spec),
				]) ?? []),
			];
		}
		case "routing": {
			const facts = knownRouteFacts(spec, query.target?.namespace);
			const matchingRoute = exactRoute(spec, query.path);
			if (matchingRoute)
				facts.unshift({ field: `spec.routes[${matchingRoute.index}].simple_route.path.path`, value: query.path! });
			return facts;
		}
	}
}

/** The same allowlisted projections used by configuration guidance. */
export function inspectGuidanceConfiguration(
	target: GuidanceTarget,
	spec: Record<string, unknown>,
	acceptTenant: (tenant: unknown) => boolean,
) {
	const families = {
		listener: ["listener", "routing", "waf"],
		pool: ["origin", "health"],
		"health-check": ["health"],
		"waf-policy": ["waf"],
	} as const;
	const queries = families[target.kind].map(family => ({ family, goal: guidanceGoals[family][0]!, target }));
	const related: GuidanceTarget[] = [];
	const addReference = (value: unknown, kind: GuidanceTarget["kind"]) => {
		const ref = guidanceReference(value, target.namespace);
		if (ref && acceptTenant(object(value).tenant)) related.push({ ...ref, kind });
	};
	if (target.kind === "pool") {
		for (const row of objects(spec.healthcheck).slice(0, 8)) addReference(row, "health-check");
	}
	if (target.kind === "listener") {
		addReference(spec.app_firewall, "waf-policy");
		const routes = objects(spec.routes)
			.slice(0, 12)
			.map(route => object(route.simple_route));
		const pools = [...objects(spec.default_route_pools), ...routes.flatMap(route => objects(route.origin_pools))];
		for (const pool of pools.slice(0, 48)) addReference(pool.pool, "pool");
		for (const route of routes) addReference(object(route.advanced_options).app_firewall, "waf-policy");
	}
	const facts = queries.flatMap(query => currentFacts(query, { spec }));
	if (target.kind === "pool") {
		if (typeof spec.port === "number") facts.push({ field: "spec.port", value: String(spec.port) });
		if (Array.isArray(spec.origin_servers))
			facts.push({ field: "spec.origin_servers", value: String(spec.origin_servers.length) });
	}
	return { facts, related };
}

export function relatedGuidanceTargets(query: GuidanceQuery, spec: Record<string, unknown>): GuidanceTarget[] {
	const namespace = query.target?.namespace;
	if (query.family === "health" && query.target?.kind === "pool") {
		const refs = new Map<string, GuidanceTarget>();
		for (const value of objects(spec.healthcheck).slice(0, 8)) {
			const ref = guidanceReference(value, namespace);
			if (ref) refs.set(`${ref.namespace}/${ref.name}`, { ...ref, kind: "health-check" });
		}
		return [...refs.values()];
	}
	if (query.family === "waf" && query.target?.kind === "listener") {
		const declared = guidanceReference(spec.app_firewall, namespace);
		const exact = guidanceReference(exactRoute(spec, query.path)?.options.app_firewall, namespace);
		const refs = new Map<string, GuidanceTarget>();
		for (const value of [declared, exact])
			if (value) refs.set(`${value.namespace}/${value.name}`, { ...value, kind: "waf-policy" });
		return [...refs.values()];
	}
	return [];
}

function makePreview(query: GuidanceQuery, config?: GuidanceConfiguration): GuidancePreview | undefined {
	if (!query.preview || (query.target && !config)) return;
	const spec = config?.spec;
	const example = !query.target;
	if (query.family === "listener" || query.family === "origin") {
		const value = query.goal === "tls13" ? tls13Policy : query.goal === "tls12" ? defaultTlsPolicy : undefined;
		if (!value) return;
		if (query.family === "origin") {
			if (spec && selected(spec, ["use_tls", "no_tls"]) !== "use_tls") return;
			return { field: "spec.use_tls.tls_config", value, example };
		}
		const listener = spec && tlsScope(spec);
		if (listener?.missing) return;
		return { field: `${listener?.field ?? "spec.https_auto_cert"}.tls_config`, value, example };
	}
	if (query.family === "waf" && (query.goal === "blocking" || query.goal === "monitoring")) {
		if (query.target && query.target.kind !== "waf-policy") return;
		const other = query.goal === "blocking" ? "monitoring" : "blocking";
		return { field: `spec.${query.goal}`, value: {}, remove: [`spec.${other}`], example };
	}
	if (query.family === "health" && query.goal === "http-health") {
		if (example)
			return {
				field: "spec.http_health_check",
				value: { path: query.path ?? "/ready", expected_status_codes: ["200"] },
				example,
			};
		const related = config?.related;
		const check =
			query.target?.kind === "health-check" && spec
				? { target: query.target, spec }
				: related?.length === 1 && objects(spec?.healthcheck).length === 1
					? related[0]
					: undefined;
		if (
			query.path &&
			check &&
			selected(check.spec, ["http_health_check", "tcp_health_check", "udp_icmp_health_check"]) ===
				"http_health_check"
		)
			return { field: "spec.http_health_check", value: { path: query.path }, resource: check.target };
	}
	if (query.family === "routing" && query.goal === "match" && example)
		return {
			field: "spec.routes[].simple_route",
			value: {
				path: { path: "/ready" },
				http_method: "GET",
				origin_pools: [{ pool: { name: "example-pool", namespace: "example" }, weight: 1 }],
			},
			example,
		};
}

export function buildGuidance(
	query: GuidanceQuery,
	config?: GuidanceConfiguration,
	reads: GuidanceRead[] = [],
	scope?: string,
): GuidanceReport {
	const section = query.goal === "unattached-http-health" ? unattachedHealthSection : guidanceSections[query.family];
	const topic = guidanceTopics[query.family][query.goal];
	if (!topic) throw new Error("Choose a supported configuration guidance goal.");
	const proposed = query.clarification ? undefined : makePreview({ ...query, preview: true }, config);
	const preview = query.preview ? proposed : undefined;
	const current = config ? currentFacts(query, config) : [];
	const already = proposed && current.find(fact => fact.field === proposed.field)?.value;
	const sameTLS13 =
		proposed &&
		already === "custom_security" &&
		query.goal === "tls13" &&
		current.find(fact => fact.field === `${proposed.field}.custom_security.min_version`)?.value === "TLSv1_3" &&
		current.find(fact => fact.field === `${proposed.field}.custom_security.max_version`)?.value === "TLSv1_3";
	const sameWaf =
		proposed &&
		query.family === "waf" &&
		current.find(fact => fact.field === "spec enforcement mode")?.value === query.goal;
	const noChange = (already === "default_security" && query.goal === "tls12") || sameTLS13 || sameWaf;
	const limitations = [...(topic.limitations ?? [])];
	if (query.target && !config)
		limitations.push("Current settings could not be verified. The steps below describe the workflow in general.");
	if (reads.some(read => read.outcome !== "verified") && config)
		limitations.push("One or more referenced objects could not be verified.");
	if (query.preview && !preview && !query.clarification && !noChange)
		limitations.push(
			"A field-level preview needs a supported change and enough configuration to select its exact field.",
		);
	return {
		schemaVersion: 1,
		goal: topic.goal,
		feasibility: noChange
			? "The current configuration already selects the requested setting. Verify behavior on the intended connection or route."
			: topic.feasibility,
		console: section.console,
		steps: noChange ? [] : topic.steps,
		fields: topic.fields,
		verification: [...(topic.verify ?? []), ...section.verify],
		limitations,
		sources: [...section.sources, pinnedGuidanceSchema],
		current,
		reads,
		continuation: { query, scope },
		clarification: query.clarification,
		preview: noChange ? undefined : preview,
	};
}

export function guidanceText(report: GuidanceReport): string {
	if (report.clarification) return report.clarification;
	const { query } = report.continuation;
	const target = query.target && [query.target.namespace, query.target.name].filter(Boolean).join("/");
	const preview =
		report.preview &&
		[
			`**${report.preview.example ? "API example" : "Configuration preview"}** · \`${report.preview.field}\``,
			...(report.preview.resource
				? [
						`Health check \`${[report.preview.resource.namespace, report.preview.resource.name].filter(Boolean).join("/")}\`. Merge these fields into the current check settings.`,
					]
				: []),
			`\`\`json\n${JSON.stringify(report.preview.value, null, 2)}\n\`\`\``,
			...(report.preview.remove?.length
				? [`Remove the mutually exclusive field \`${report.preview.remove.join(", ")}\`.`]
				: []),
		].join("\n");
	return [
		`**${report.goal}**${target ? ` · \`${target}\`` : ""}`,
		report.feasibility,
		report.current.length
			? `Current configuration · ${report.current
					.slice(0, 2)
					.map(fact => `\`${fact.field}\` ${fact.value}`)
					.join(" · ")}`
			: undefined,
		report.steps.length ? `**Change** · ${report.steps.join(" ")}\n\n**Console** · ${report.console}` : undefined,
		`**API field** · \`${report.fields[0]}\``,
		`**Verify** · ${report.verification.join(" ")}`,
		report.limitations.join(" "),
		preview,
		`[F5 documentation](${report.sources[0]}) · [Pinned API schema](${pinnedGuidanceSchema})`,
	]
		.filter(Boolean)
		.join("\n\n");
}
