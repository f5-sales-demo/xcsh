import {
	TENANT_FLOW_PATH,
	TENANT_IDM_PATH,
	TENANT_LOGO_PATH,
	TENANT_SETTINGS_PATH,
	TENANT_SUPPORT_ACCESS_PATH,
	VIRTUAL_SITE_REFERENCES_FORMAT,
} from "../src/services/tenant-overview-paths";
import { WHOAMI_PATH } from "../src/services/xcsh-api-paths";
import { DELEGATED_ACCESS_STANDARD_PATH, MANAGED_TENANTS_PATH } from "../src/services/xcsh-delegated-access";
import { NAMESPACE_PATH } from "../src/services/xcsh-namespace";

const routes = {
	operating: { id: "operating-id", only: "operating-only" },
	alpha: { id: "alpha-id", only: "alpha-only" },
	bravo: { id: "bravo-id", only: "bravo-only" },
};

export type Route = keyof typeof routes;
export const credentials = {
	delegated: "fixture-delegated-key",
	plain: "fixture-plain-key",
	wizard: "fixture-wizard-key",
	rotated: "fixture-rotated-key",
};
export const modelIds = ["west-text", "east-text"];
export const startupModelIds = ["gpt-6-luna", "gpt-5.6-terra", "gpt-6.2-sol"];
export const modelKey = "fixture-model-key";
export const publicIpPath = "/api/config/namespaces/system/public_ips";
export const virtualSitePath = "/api/config/namespaces/shared/virtual_sites/fixture-site";
export const namedVirtualSitePath = "/api/config/namespaces/demo-app/virtual_sites/example-site";
export const referencedLoadBalancerPath = "/api/config/namespaces/shared/http_loadbalancers/fixture-reader";
export const startupTranscriptToolPath = "/api/config/namespaces/default/http_loadbalancers/fixture-web";

export const profileIds = {
	delegated: "00000000-0000-4000-8000-000000000001",
	plain: "00000000-0000-4000-8000-000000000002",
};

function namespace(name: string, tenant: string, description = "", version = "1") {
	return {
		metadata: { name, description, labels: { source: "fixture" }, disable: false, namespace: "system" },
		system_metadata: { tenant, uid: `${tenant}-${name}` },
		resource_version: version,
		spec: {},
	};
}

export function namespaceFixture(cert: string, key: string) {
	const objects = new Map(
		Object.entries(routes).map(([route, { id, only }]) => [
			route,
			new Map(
				["default", "shared", "system", only, "app-common", "list", "west", "west-internal", "east"].map(name => [
					name,
					namespace(name, id),
				]),
			),
		]),
	);
	const requests: {
		method: string;
		destination: string;
		route: string;
		path: string;
		search: string;
		reportFields?: string;
		responseFormat?: string;
		cursor: string;
		credential: string;
	}[] = [];
	const failures: string[] = [];
	const modelRequests: {
		method: string;
		path: string;
		model?: string;
		question?: string;
		context?: string;
		virtualSiteFacts?: unknown;
	}[] = [];
	const options = {
		startupTranscript: false,
		consoleRouting: false,
		inventoryInteraction: undefined as
			| ((input: {
					url: URL;
					path: string;
					method: string;
					route: Route;
					tenant: string;
					hasNamespace: (namespace: string) => boolean;
			  }) => Response | undefined)
			| undefined,
		consoleClassifierGate: undefined as Promise<void> | undefined,
		consoleRowSuffix: "fixture-web",
		deniedConsoleDetail: false,
		invalidConsoleClassification: false,
		familyCatalog: false,
		discovery: "normal" as "normal" | "empty" | "denied" | "malformed" | "offline" | "paged" | "empty-first-page",
		inventory: "normal" as "normal" | "empty" | "builtins" | "partial" | "denied" | "malformed",
		inventoryGate: undefined as Promise<void> | undefined,
		overviewGate: undefined as { route: Route; wait: Promise<void> } | undefined,
		overviewMismatch: undefined as Route | undefined,
		sparseIdmPolicy: false,
		denyVirtualSite: false,
		denyVirtualSiteReferences: false,
		virtualSiteReferencesGate: undefined as Promise<void> | undefined,
		virtualSiteDescriptionGate: undefined as Promise<void> | undefined,
		detailGate: undefined as { name: string; wait: Promise<void> } | undefined,
		deniedNamespace: undefined as string | undefined,
		mismatchedRoute: undefined as Route | undefined,
		write: "normal" as "normal" | "denied" | "delayed" | "ambiguous",
	};
	let pending: { route: Route; name: string; apply: () => void; remaining: number } | undefined;
	const transport = {
		hostname: "127.0.0.1",
		port: 0,
		tls: { cert: Bun.file(cert), key: Bun.file(key) },
		async fetch(request: Request) {
			const url = new URL(request.url);
			if (url.pathname.startsWith("/v1/")) {
				const availableModels = options.startupTranscript || options.familyCatalog ? startupModelIds : modelIds;
				if (request.headers.get("authorization") !== `Bearer ${modelKey}`)
					return new Response(null, { status: 401 });
				if (request.method === "GET" && url.pathname === "/v1/models") {
					modelRequests.push({ method: request.method, path: url.pathname });
					return Response.json({ object: "list", data: availableModels.map(id => ({ id, object: "model" })) });
				}
				const responses = url.pathname === "/v1/responses";
				if (request.method === "POST" && (responses || url.pathname === "/v1/chat/completions")) {
					const {
						model,
						messages: chatMessages,
						input,
						instructions,
						tools,
					} = (await request.json()) as {
						model: string;
						messages?: { role: string; content?: unknown }[];
						input?: { role?: string; type?: string; content?: string | { text?: string }[] }[];
						instructions?: string;
						tools?: unknown[];
					};
					const messages = chatMessages ?? [
						...(instructions ? [{ role: "system", content: instructions }] : []),
						...(input ?? []).map(message => ({
							role: message.type === "function_call_output" ? "tool" : message.role,
							content: Array.isArray(message.content)
								? message.content.map(part => part.text ?? "").join("")
								: message.content,
						})),
					];
					const modelRequest: (typeof modelRequests)[number] = {
						method: request.method,
						path: url.pathname,
						model,
					};
					modelRequests.push(modelRequest);
					if (!availableModels.includes(model)) return new Response(null, { status: 400 });
					const prompt = messages.find(message => message.role === "system")?.content;
					if (typeof prompt === "string" && prompt.includes("Write exactly one plain sentence")) {
						const input = messages.find(message => message.role === "user")?.content;
						const facts = typeof input === "string" ? JSON.parse(input) : undefined;
						modelRequest.virtualSiteFacts = facts;
						if (tools?.length || messages.length !== 2)
							failures.push("Unexpected virtual-site description request");
						if (options.virtualSiteDescriptionGate) await options.virtualSiteDescriptionGate;
						return modelResponse(
							model,
							{ role: "assistant", content: "This virtual site selects F5 regional edge locations in Toronto." },
							"stop",
							responses,
						);
					}

					if (options.inventoryInteraction) {
						if (
							[
								"inventory-fixture-secret-marker",
								"private-inventory-account@example.test",
								"Private inventory support matter",
							].some(secret => JSON.stringify(messages).includes(secret))
						)
							failures.push("Inventory fixture secret reached a model request");
						const healthCheck = typeof prompt === "string" && prompt.includes("XC Health Check sidebar");
						if (healthCheck && process.env.XCSH_INVENTORY_UAT_INVALID_HEALTH_SUMMARY === "1")
							return modelResponse(
								model,
								{ role: "assistant", content: "Malformed fixture summary." },
								"stop",
								responses,
							);
						const content = healthCheck
							? JSON.stringify({
									summary: "No probe outcomes were reported for this fixture.",
									configuration: "The configured probe is HTTP.",
								})
							: typeof prompt === "string" && prompt.includes("XC Origin Pool sidebar")
								? '{"relationships":"","configuration":"Backend port 8443."}'
								: '{"order":["listener"]}';
						return modelResponse(model, { role: "assistant", content }, "stop", responses);
					}
					if (options.consoleRouting) {
						const turn = messages.findLast(message => message.role === "user");
						let candidates: unknown;
						try {
							if (typeof turn?.content === "string") {
								const payload = JSON.parse(turn.content);
								candidates = payload.candidates;
								modelRequest.question = typeof payload.question === "string" ? payload.question : undefined;
								modelRequest.context = typeof payload.xcContext === "string" ? payload.xcContext : undefined;
							}
						} catch {
							// The contract check below reports malformed classification input.
						}
						if (
							tools?.length ||
							!Array.isArray(candidates) ||
							candidates.length !== 1 ||
							candidates[0]?.id !== "http_loadbalancer"
						) {
							failures.push("Unexpected Console classifier payload");
							return new Response(null, { status: 400 });
						}
						if (options.consoleClassifierGate) await options.consoleClassifierGate;
					}
					if (options.startupTranscript && !messages.some(message => message.role === "tool")) {
						const toolCall = {
							index: 0,
							id: "call_startup_transcript",
							type: "function",
							function: {
								name: "xcsh_api",
								arguments: JSON.stringify({ method: "GET", path: startupTranscriptToolPath }),
							},
						};
						return modelResponse(model, { role: "assistant", tool_calls: [toolCall] }, "tool_calls", responses);
					}
					const content = options.startupTranscript
						? Array.from({ length: 80 }, (_, i) => `Reply row ${String(i + 1).padStart(3, "0")}`).join("\n\n")
						: options.consoleRouting
							? options.invalidConsoleClassification
								? '{"action":"list","namespace":"demo-app"}'
								: '{"action":"list"}'
							: "AUDIT_ROUTE_OK";
					return modelResponse(model, { role: "assistant", content }, "stop", responses);
				}
				return new Response(null, { status: 404 });
			}
			const [, routeName = "operating", path = url.pathname] =
				/^\/managed_tenant\/([^/]+)(\/api\/.*)$/.exec(url.pathname) ?? [];
			const credential =
				Object.entries(credentials).find(
					([, token]) => request.headers.get("authorization") === `APIToken ${token}`,
				)?.[0] ?? "unknown";
			const search = url.searchParams.get("search_keyword") ?? "";
			const cursor = url.searchParams.get("page_start") ?? "";
			requests.push({
				method: request.method,
				destination: url.origin,
				route: routeName,
				path,
				reportFields: url.searchParams.get("report_fields") ?? undefined,
				responseFormat: url.searchParams.get("response_format") ?? undefined,
				search,
				cursor,
				credential,
			});
			function unexpected() {
				failures.push(`${request.method} ${routeName} ${path} (${credential})`);
				return new Response(null, { status: 500 });
			}
			if (!Object.hasOwn(routes, routeName) || credential === "unknown") return unexpected();
			const route = routeName as Route;
			const { id } = routes[route];
			const interaction = options.inventoryInteraction?.({
				url,
				path,
				method: request.method,
				route,
				tenant: id,
				hasNamespace: namespace => objects.get(route)?.has(namespace) === true,
			});
			if (interaction) return interaction;

			if (path === DELEGATED_ACCESS_STANDARD_PATH && route === "operating" && request.method === "GET") {
				return Response.json({ state: credential === "plain" ? "AS_NONE" : "AS_SUBSCRIBED" });
			}
			if (path === MANAGED_TENANTS_PATH && route === "operating" && request.method === "GET") {
				if (options.discovery === "empty-first-page" && !search && !cursor)
					return Response.json({ access_config: [], next_page: "second" });
				if (credential === "plain" || options.discovery === "denied") return new Response(null, { status: 403 });
				if (options.discovery === "offline") return new Response(null, { status: 503 });
				if (options.discovery === "malformed") return Response.json({ access_config: "invalid" });
				const matches = (["alpha", "bravo"] as const).filter(
					name => options.discovery !== "empty" && (name.includes(search) || routes[name].id.includes(search)),
				);
				const paged = options.discovery === "paged" && matches.length > 1;
				return Response.json({
					access_config: (paged ? matches.slice(cursor ? 1 : 0, cursor ? 2 : 1) : matches).map(name => ({
						name: routes[name].id,
						link: { name },
					})),
					next_page: paged && !cursor ? "second" : undefined,
				});
			}
			const inventory = objects.get(route)!;
			const objectName = path.startsWith(`${NAMESPACE_PATH}/`) ? path.slice(NAMESPACE_PATH.length + 1) : undefined;
			if (options.startupTranscript && request.method === "HEAD" && path === "/api/web/namespaces") {
				return new Response(null, { status: 204 });
			}
			if (request.method === "GET") {
				const overviewTenant = options.overviewMismatch === route ? "different-tenant-id" : id;
				if (path === TENANT_SETTINGS_PATH) {
					if (options.overviewGate?.route === route) await options.overviewGate.wait;
					return Response.json({
						name: overviewTenant,
						display_name: route === "operating" ? "Older operating name" : undefined,
						company_name: `${route} demo company`,
						scim_enabled: false,
						sso_enabled: true,
						otp_enabled: false,
						max_credentials_expiry: {
							max_api_certificate_expiry_days: 90,
							max_api_token_expiry_days: 90,
							max_kube_config_expiry_days: 0,
							retention_policy:
								route === "operating" ? null : route === "bravo" ? { retention_days: 7 } : undefined,
						},
					});
				}
				if (path === `/api/config/tenants/${id}/summary`)
					return Response.json({
						vip: "192.0.2.1",
						vip_v6: route === "bravo" ? "" : "2001:db8::1",
						preferred_lma_region: "US",
					});
				if (path === TENANT_IDM_PATH) {
					if (route !== "operating") return new Response(null, { status: 403 });
					if (options.sparseIdmPolicy)
						return Response.json({
							tenant_details: { display_name: " " },
							basic_configuration: { display_name: "Legacy fixture name" },
							password_policy: { digits: 0, not_username: false },
						});
					return Response.json({
						tenant_details: { display_name: "Operating demo" },
						brute_force_detection_settings: {},
						brute_force_detection: { max_login_failures: 0 },
						user_session_expiration: {
							absolute_timeout: { hours: { duration: 24 } },
							idle_timeout: { hours: { duration: 2 } },
						},
						password_policy: {
							minimum_length: 10,
							expire_password: 90,
							digits: 1,
							lowercase_characters: 1,
							uppercase_characters: 1,
							special_characters: 1,
							not_recently_used: 4,
							not_username: true,
						},
					});
				}
				if (path === TENANT_SUPPORT_ACCESS_PATH) return Response.json({ access_config: { disable: true } });
				if (path === TENANT_FLOW_PATH)
					return Response.json({ result: "AS_SUBSCRIBED", flow_anomaly_detection_result: "AS_NONE" });
				if (path === TENANT_LOGO_PATH) return new Response(null, { status: 404 });
				if (path === publicIpPath) {
					if (url.searchParams.get("report_fields") !== "get_spec") return unexpected();
					return Response.json({
						items: [
							{
								name: "fixture-ip",
								namespace: "shared",
								tenant: overviewTenant,
								get_spec: {
									ip: "192.0.2.18",
									ipv6: route === "bravo" ? undefined : "2001:db8::18",
									virtual_sites: [
										{ name: "fixture-site", namespace: "shared", tenant: id, uid: "fixture-site-uid" },
									],
								},
								annotations: { password: "fixture-private-value", description: "Fixture IP JSON" },
							},
						],
					});
				}
				if (path === virtualSitePath || path === namedVirtualSitePath) {
					if (options.denyVirtualSite) return new Response(null, { status: 403 });
					if (url.searchParams.get("response_format") === VIRTUAL_SITE_REFERENCES_FORMAT) {
						if (options.virtualSiteReferencesGate) await options.virtualSiteReferencesGate;
						if (options.denyVirtualSiteReferences) return new Response(null, { status: 403 });
						return Response.json({
							metadata: null,
							system_metadata: null,
							next_page: path === namedVirtualSitePath ? "fixture-continuation" : undefined,
							referring_objects: [
								{
									kind: "ves.io.schema.views.http_loadbalancer.Object",
									namespace: "shared",
									name: "fixture-reader",
								},
								{ kind: "origin_pool", namespace: "shared", name: "fixture-pool" },
								{
									kind: "advertise_policy",
									namespace: "shared",
									name: "ves-io-http-loadbalancer-fixture-reader-internal-mirror-54bdd998cb1357901234",
								},
								{ kind: "endpoint", namespace: "shared", name: "ves-io-origin-pool-fixture-pool-68c9446679" },
								{ kind: "advertise_policy", namespace: "shared", name: "app-policy" },
								{ kind: "endpoint", namespace: "shared", name: "app-endpoint" },
								{ kind: "public_ip", namespace: "shared", name: "fixture-ip" },
								{
									kind: "http_loadbalancer",
									namespace: "shared",
									name: "wrong-route",
									tenant: routes.alpha.id,
								},
							],
						});
					}
					return Response.json({
						metadata:
							path === virtualSitePath
								? { name: "fixture-site", namespace: "shared" }
								: { name: "example-site", namespace: "demo-app" },
						system_metadata: { tenant: id, uid: "fixture-site-uid" },
						spec: {
							site_type: "REGIONAL_EDGE",
							description: "Fixture virtual site configuration",
							site_selector: { expressions: ["region in (demo | test)", "ves.io/region in (ves-io-toronto)"] },
							password: "fixture-private-value",
						},
						referring_objects: [],
					});
				}
				if (path === referencedLoadBalancerPath)
					return Response.json({
						metadata: { name: "fixture-reader", namespace: "shared" },
						system_metadata: { tenant: id },
						spec: { domains: ["fixture-reader.example.com"] },
					});
				if (path === WHOAMI_PATH) return Response.json({});
				if (options.startupTranscript) {
					if (path === startupTranscriptToolPath) {
						return Response.json({
							metadata: { name: "fixture-web", namespace: "default" },
							spec: {},
						});
					}
					// Namespace selection prefetches collection counts for the active scope.
					if (/^\/api\/config\/namespaces\/(default|app-common)\/[a-z_]+$/.test(path)) {
						return Response.json({ items: [] });
					}
				}
				if (options.consoleRouting) {
					const detail = /^\/api\/config\/namespaces\/([^/]+)\/http_loadbalancers\/([^/]+)$/.exec(path);
					if (detail?.[2] === `${route}-${options.consoleRowSuffix}`) {
						if (options.deniedConsoleDetail) return new Response(null, { status: 403 });
						return Response.json({
							metadata: { name: detail[2], namespace: detail[1] },
							system_metadata: { tenant: id },
							spec: {},
							status: [],
						});
					}
					const collection = /^\/api\/config\/namespaces\/([^/]+)\/http_loadbalancers$/.exec(path);
					if (collection)
						return Response.json({
							items: [
								{
									name: `${route}-${options.consoleRowSuffix}`,
									namespace: collection[1],
									tenant: id,
									get_spec: {},
									status_set: [],
								},
							],
						});
				}
				if (/^\/api\/config\/namespaces\/[^/]+\/(http|tcp)_loadbalancers$/.test(path)) {
					return Response.json({ items: [] });
				}
				if (path === NAMESPACE_PATH) {
					await options.inventoryGate;
					if (options.inventory === "denied") return new Response(null, { status: 403 });
					if (options.inventory === "malformed") return Response.json({ items: [{}] });
					const names = [...inventory.keys()].filter(
						name =>
							options.inventory !== "empty" &&
							(options.inventory !== "builtins" || ["default", "shared", "system"].includes(name)),
					);
					return Response.json({
						items: names.map(name => ({
							name,
							tenant: options.mismatchedRoute === route ? "reassigned-id" : id,
						})),
						next_page: options.inventory === "partial" ? "more" : undefined,
					});
				}
				if (objectName && !objectName.includes("/")) {
					if (options.detailGate?.name === objectName) await options.detailGate.wait;
					if (options.deniedNamespace === objectName) return new Response(null, { status: 403 });
					if (pending?.route === route && pending.name === objectName && --pending.remaining === 0) {
						pending.apply();
						pending = undefined;
					}
					const object = inventory.get(objectName);
					return object ? Response.json(object) : new Response(null, { status: 404 });
				}
				return unexpected();
			}
			const body = (await request.json()) as {
				metadata?: ReturnType<typeof namespace>["metadata"];
				resource_version?: string;
				name?: string;
			};
			const create = request.method === "POST" && path === NAMESPACE_PATH;
			const remove = request.method === "POST" && objectName?.endsWith("/cascade_delete");
			const update = request.method === "PUT" && objectName && !objectName.includes("/");
			if (!create && !remove && !update) return unexpected();
			const name = remove ? objectName!.split("/")[0] : body.metadata?.name;
			if (!name || !/^(?:uat-|alpha-only|bravo-only)/.test(name)) return unexpected();
			const previous = inventory.get(name);
			if (
				(create && previous) ||
				(!create && !previous) ||
				(remove && body.name !== name) ||
				(update &&
					(objectName !== name ||
						body.resource_version !== previous?.resource_version ||
						body.metadata?.labels?.source !== "fixture" ||
						body.metadata?.disable !== false ||
						body.metadata?.namespace !== "system"))
			)
				return unexpected();
			if (options.write === "denied") return new Response(null, { status: 403 });
			const apply = () => {
				if (remove) inventory.delete(name);
				else if (update && previous) {
					inventory.set(name, {
						...previous,
						metadata: { ...previous.metadata, ...body.metadata },
						resource_version: String(Number(previous.resource_version) + 1),
					});
				} else inventory.set(name, namespace(name, id, body.metadata?.description));
			};
			if (options.write === "delayed") pending = { route, name, apply, remaining: 2 };
			else apply();
			return Response.json({}, { status: options.write === "ambiguous" ? 500 : 200 });
		},
	};
	return {
		server: Bun.serve(transport),
		startEndpoint: () => Bun.serve(transport),
		options,
		requests,
		modelRequests,
		failures,
		objects,
		routes,
	};
}

function modelResponse(
	model: string,
	delta: {
		role: string;
		content?: string;
		tool_calls?: { id: string; function: { name: string; arguments: string } }[];
	},
	finish_reason: "stop" | "tool_calls",
	responses: boolean,
) {
	if (responses) {
		const item = delta.tool_calls?.[0];
		const output = item
			? {
					type: "function_call",
					id: item.id,
					call_id: item.id,
					name: item.function.name,
					arguments: item.function.arguments,
				}
			: {
					type: "message",
					id: "fixture-output",
					role: "assistant",
					content: [{ type: "output_text", text: delta.content }],
				};
		const events = [
			{
				type: "response.output_item.added",
				output_index: 0,
				item: item ? { ...output, arguments: "" } : { ...output, content: [] },
			},
			{ type: "response.output_item.done", output_index: 0, item: output },
			{ type: "response.completed", response: { id: "fixture-response", status: "completed" } },
		];
		return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "Content-Type": "text/event-stream" },
		});
	}
	const response = {
		id: "audit-completion",
		object: "chat.completion.chunk",
		model,
		choices: [{ index: 0, delta, finish_reason }],
	};
	return new Response(`data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n`, {
		headers: { "Content-Type": "text/event-stream" },
	});
}

export function savedProfile(kind: keyof typeof profileIds, origin: string) {
	return {
		id: profileIds[kind],
		kind: "connection",
		version: 5,
		apiUrl: origin,
		apiToken: credentials[kind],
		...(kind === "delegated" ? { delegatedAccess: true } : {}),
	};
}
