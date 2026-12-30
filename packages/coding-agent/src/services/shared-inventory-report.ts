import { isIP } from "node:net";
import { apiFields } from "../tools/xcsh-api-presentation";
import { type InventorySubject, inventoryTenantMatches } from "./console-inventory";
import { isInventoryObjectName } from "./http-load-balancer-inventory";
import {
	type InventoryDocumentText,
	type InventoryValueRows,
	inventoryDocumentTable,
} from "./inventory-resource-document";
import { isNamespaceName } from "./xcsh-namespace";

type Fields = Record<string, unknown>;
type Value = string | number | undefined;
type Rows = readonly (readonly [string, Value])[];
type Scope = InventorySubject & { namespace: string };
const maxRows = 10;

const items = (value: unknown): readonly unknown[] | undefined => (Array.isArray(value) ? value : undefined);
const enumText = (value: unknown) =>
	typeof value === "string" && /^[A-Z][A-Z_0-9]{0,79}$/.test(value) ? value : undefined;
const flag = (value: unknown) => (typeof value === "boolean" ? (value ? "Enabled" : "Disabled") : undefined);
const capacity = (value: unknown) =>
	(typeof value === "number" && Number.isFinite(value) && value >= 0) ||
	(typeof value === "string" && /^\d{1,20}$/.test(value))
		? value
		: undefined;
const timestamp = (value: unknown) =>
	typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) ? value : undefined;

function directoryOrigin(value: unknown) {
	if (typeof value !== "string" || value.length > 2048 || !URL.canParse(value)) return;
	const url = new URL(value);
	if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
}

function registryHost(value: unknown) {
	if (typeof value !== "string" || !value.trim()) return;
	const origin = directoryOrigin(value.includes("://") ? value : `https://${value}`);
	return origin ? new URL(origin).host : undefined;
}

function choice(value: Fields | undefined, labels: Readonly<Record<string, string>>) {
	const selected = Object.entries(labels).filter(([key]) => apiFields(value?.[key]));
	return selected.length === 1 ? selected[0]![1] : undefined;
}

function reference(value: unknown, scope: Scope) {
	const ref = apiFields(value);
	if (!ref || !isInventoryObjectName(ref.name) || !inventoryTenantMatches(scope, ref.tenant)) return;
	const namespace = ref.namespace ?? scope.namespace;
	if (typeof namespace === "string" && isNamespaceName(namespace)) return `${namespace}/${ref.name}`;
}

function portRange(value: unknown) {
	if (typeof value !== "string" || !/^\d{1,5}(?:-\d{1,5})?$/.test(value)) return;
	const [first = Number.NaN, last = first] = value.split("-").map(Number);
	if (first <= last && last <= 65535) return value;
}

function boundedInteger(value: unknown, maximum: number) {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= maximum ? value : undefined;
}

function ipv4Prefix(value: unknown) {
	if (typeof value !== "string" || !/^\d{1,3}(?:\.\d{1,3}){3}\/(?:[0-9]|[12][0-9]|3[0-2])$/.test(value)) return;
	if (isIP(value.split("/", 1)[0]!) === 4) return value;
}

const sourceTypes = {
	client_asn: "Client ASN",
	client_city: "Client city",
	client_country: "Client country",
	client_ip: "Client IP",
	client_region: "Client region",
	cookie_name: "Cookie",
	http_header_name: "HTTP header",
	ip_and_http_header_name: "IP and HTTP header",
	ip_and_ja4_tls_fingerprint: "IP and JA4 TLS fingerprint",
	ip_and_tls_fingerprint: "IP and TLS fingerprint",
	ja4_tls_fingerprint: "JA4 TLS fingerprint",
	jwt_claim_name: "JWT claim",
	none: "None",
	query_param_key: "Query parameter",
	tls_fingerprint: "TLS fingerprint",
};

function identifierSource(value: unknown) {
	const rule = apiFields(value);
	const selected = Object.entries(sourceTypes).filter(([key]) =>
		typeof rule?.[key] === "string" ? Boolean(rule[key]) : Boolean(apiFields(rule?.[key])),
	);
	return selected.length === 1 ? selected[0]![1] : undefined;
}

export function sharedInventoryReport(kind: string, spec: Fields, scope: Scope, text: InventoryDocumentText) {
	let fields: Rows;
	const sections: string[] = [];
	const table = (
		title: string,
		headers: readonly string[],
		values: readonly unknown[],
		row: (value: unknown) => Value[],
	) => {
		if (!values.length) return;
		sections.push(
			`### ${title}`,
			inventoryDocumentTable(
				headers,
				values.slice(0, maxRows).map(value => row(value).map(text)),
			),
		);
		if (values.length > maxRows) sections.push(`Showing ${maxRows} of ${values.length} entries.`);
	};
	const references = (label: string, value: unknown) => {
		const entries = items(value);
		if (!entries) return;
		table(label, ["Configured reference"], entries, item => [reference(item, scope) ?? "Unavailable"]);
	};
	switch (kind) {
		case "certificate": {
			const certificates = items(spec.infos);
			const first = apiFields(certificates?.[0]);
			fields = [
				[
					"Certificate type",
					choice(spec, {
						auto_cert: "Automatic",
						manual: "Manual",
						virtual_host_auto_cert: "Virtual host automatic",
					}),
				],
				["Issuer", typeof first?.issuer === "string" ? first.issuer : undefined],
				["Key algorithm", enumText(first?.public_key_algorithm)],
				["Certificate chain", reference(spec.certificate_chain, scope)],
				["Reported certificates", certificates?.length],
			];
			references("Configured HTTP Load Balancers", spec.http_loadbalancers);
			references("Configured TCP Load Balancers", spec.tcp_loadbalancers);
			break;
		}
		case "acme_issuer":
			fields = [
				["Directory origin", directoryOrigin(spec.server)],
				["Account contacts", items(spec.email)?.length],
				["External account binding", apiFields(spec.external_account_binding) ? "Configured" : undefined],
				["Fallback issuers", items(spec.fallback_issuer_ref)?.length],
			];
			references("Configured fallback issuers", spec.fallback_issuer_ref);
			break;
		case "certificate_chain":
		case "trusted_ca_list": {
			const certificates = items(spec.infos);
			fields = [["Reported certificates", certificates?.length]];
			table(
				"Public certificate information",
				["Common name", "Issuer", "Expires", "Key algorithm"],
				certificates ?? [],
				value => {
					const entry = apiFields(value);
					return [
						typeof entry?.common_name === "string" ? entry.common_name : undefined,
						typeof entry?.issuer === "string" ? entry.issuer : undefined,
						timestamp(entry?.expiry),
						enumText(entry?.public_key_algorithm),
					];
				},
			);
			break;
		}
		case "public_ip":
			fields = [
				["IPv4 address", typeof spec.ip === "string" && isIP(spec.ip) === 4 ? spec.ip : undefined],
				["IPv6 address", typeof spec.ipv6 === "string" && isIP(spec.ipv6) === 6 ? spec.ipv6 : undefined],
				["Virtual Sites", items(spec.virtual_sites)?.length],
			];
			references("Configured Virtual Sites", spec.virtual_sites);
			break;
		case "container_registry":
			fields = [
				["Registry host", registryHost(spec.registry)],
				["Username", typeof spec.user_name === "string" && spec.user_name.trim() ? "Configured" : undefined],
				["Contact", typeof spec.email === "string" && spec.email.trim() ? "Configured" : undefined],
				[
					"Password",
					choice(apiFields(spec.password), {
						blindfold_secret_info: "Configured",
						clear_secret_info: "Configured",
						none: "None",
					}),
				],
			];
			break;
		case "global_log_receiver": {
			const streams = {
				audit_logs: "Audit",
				dns_logs: "DNS",
				request_logs: "Requests",
				security_events: "Security events",
			};
			const selected = Object.entries(streams).flatMap(([key, label]) => (apiFields(spec[key]) ? [label] : []));
			fields = [
				[
					"Receiver type",
					choice(spec, {
						aws_cloud_watch_receiver: "AWS CloudWatch",
						azure_event_hubs_receiver: "Azure Event Hubs",
						azure_receiver: "Azure",
						datadog_receiver: "Datadog",
						gcp_bucket_receiver: "Google Cloud Storage",
						http_receiver: "HTTP",
						kafka_receiver: "Kafka",
						new_relic_receiver: "New Relic",
						qradar_receiver: "QRadar",
						s3_receiver: "Amazon S3",
						splunk_receiver: "Splunk",
						sumo_logic_receiver: "Sumo Logic",
					}),
				],
				[
					"Namespace selection",
					choice(spec, {
						ns_all: "All namespaces",
						ns_current: "Current namespace",
						ns_list: "Selected namespaces",
					}),
				],
				["Configured streams", selected.length ? selected.join(", ") : undefined],
			];
			break;
		}
		case "route": {
			const routes = items(spec.routes);
			fields = [["Routes", routes?.length]];
			table("Ordered routes", ["Action", "Matches", "Backend destinations"], routes ?? [], value => {
				const entry = apiFields(value);
				return [
					choice(entry, {
						route_destination: "Forward",
						route_redirect: "Redirect",
						route_direct_response: "Direct response",
					}),
					items(entry?.match)?.length,
					items(apiFields(entry?.route_destination)?.destinations)?.length,
				];
			});
			const clusters = routes?.slice(0, maxRows).flatMap(value => {
				const destinations = items(apiFields(apiFields(value)?.route_destination)?.destinations);
				return destinations?.slice(0, maxRows).flatMap(item => items(apiFields(item)?.cluster) ?? []) ?? [];
			});
			references("Configured backend clusters from displayed routes", clusters);
			break;
		}
		case "virtual_site": {
			const expressions = items(apiFields(spec.site_selector)?.expressions);
			fields = [
				["Site Type", enumText(spec.site_type)],
				["Selector expressions", expressions?.length],
			];
			table("Site selector", ["Label expression"], expressions ?? [], value => [
				typeof value === "string" ? value : undefined,
			]);
			break;
		}
		case "workload_flavor":
			fields = [
				["vCPUs", capacity(spec.vcpus)],
				["Memory (MiB)", capacity(spec.memory)],
				["Ephemeral Storage (MiB)", capacity(spec.ephemeral_storage)],
			];
			break;
		case "app_type": {
			const features = items(spec.features);
			fields = [
				["Features", features?.length],
				[
					"API Discovery",
					choice(apiFields(spec.business_logic_markup_setting), { enable: "Enabled", disable: "Disabled" }),
				],
			];
			table("Configured features", ["Feature"], features ?? [], value => [enumText(apiFields(value)?.type)]);
			break;
		}
		case "secret_policy":
		case "service_policy": {
			const rules = items(apiFields(spec.rule_list)?.rules);
			fields =
				kind === "secret_policy"
					? [
							["Rules", rules?.length],
							["F5 XC decryption access", flag(spec.allow_f5xc)],
							[
								"Decrypt cache timeout",
								typeof spec.decrypt_cache_timeout === "string" &&
								/^\d+(?:\.\d+)?[smh]$/.test(spec.decrypt_cache_timeout)
									? spec.decrypt_cache_timeout
									: undefined,
							],
							["Scheduled deletion", flag(spec.marked_for_delete)],
							["Deletion time", timestamp(spec.deletion_time)],
						]
					: [
							["Rules", rules?.length],
							[
								"Policy action",
								choice(spec, {
									allow_all_requests: "Allow all requests",
									deny_all_requests: "Deny all requests",
									allow_list: "Allow list",
									deny_list: "Deny list",
									rule_list: "Ordered rules",
								}),
							],
							[
								"Server match",
								choice(spec, {
									any_server: "Any server",
									server_name_matcher: "Name matcher",
									server_selector: "Label selector",
								}),
							],
							["Server name", typeof spec.server_name === "string" ? spec.server_name : undefined],
						];
			table("Ordered rules", ["Rule", "Action"], rules ?? [], value => {
				const rule = apiFields(value);
				const name = apiFields(rule?.metadata)?.name;
				return [isInventoryObjectName(name) ? name : undefined, enumText(apiFields(rule?.spec)?.action)];
			});
			break;
		}
		case "network_policy": {
			const rules = apiFields(spec.rules);
			const ingress = items(rules?.ingress_rules);
			const egress = items(rules?.egress_rules);
			fields = [
				[
					"Endpoint selection",
					choice(apiFields(spec.endpoint), {
						any: "Any endpoint",
						inside_endpoints: "Inside endpoints",
						outside_endpoints: "Outside endpoints",
						label_selector: "Label selector",
						prefix_list: "Prefix list",
					}),
				],
				["Ingress rules", ingress?.length],
				["Egress rules", egress?.length],
			];
			const networkRule = (value: unknown) => {
				const rule = apiFields(value);
				const name = apiFields(rule?.metadata)?.name;
				return [
					isInventoryObjectName(name) ? name : undefined,
					enumText(rule?.action),
					choice(rule, {
						all_traffic: "All traffic",
						all_tcp_traffic: "TCP",
						all_udp_traffic: "UDP",
						protocol_port_range: "Protocol and port range",
					}),
				];
			};
			table("Ordered ingress rules", ["Rule", "Action", "Traffic"], ingress ?? [], networkRule);
			table("Ordered egress rules", ["Rule", "Action", "Traffic"], egress ?? [], networkRule);
			break;
		}
		case "kms_key": {
			const age = spec.max_cache_age;
			fields = [
				[
					"Sensitivity",
					["SENSITIVITY_MEDIUM", "SENSITIVITY_HIGH", "SENSITIVITY_LOW"].find(value => value === spec.sensitivity),
				],
				[
					"Maximum cache age",
					typeof age === "string" && /^\d{1,20}(?:\.\d{1,9})?(?:ns|us|ms|s|m|h|d)?$/.test(age) ? age : undefined,
				],
				["Policies", items(spec.policies)?.length],
			];
			references("Configured KMS policies", spec.policies);
			break;
		}
		case "kms_policy":
			fields = [["Policy rules", items(spec.rules)?.length]];
			references("Ordered KMS policy rules", spec.rules);
			break;
		case "kms_policy_rule": {
			const selected = items(apiFields(spec.operation)?.operation);
			const operations = [
				"OperEncrypt",
				"OperDecrypt",
				"OperHmac",
				"OperHmacVerify",
				"OperSign",
				"OperVerify",
				"OperGet",
			].filter(operation => selected?.includes(operation));
			const matcher = apiFields(spec.client_name_matcher);
			fields = [
				["Action", ["DENY", "ALLOW", "NEXT_POLICY"].find(value => value === spec.action)],
				["Operations", operations.join(", ")],
				[
					"Named client condition",
					typeof spec.client_name === "string" && spec.client_name.trim() ? "Configured" : undefined,
				],
				["Exact client matches", items(matcher?.exact_values)?.length],
				["Client regular expressions", items(matcher?.regex_values)?.length],
				["Selector expressions", items(apiFields(spec.client_selector)?.expressions)?.length],
				["Label match keys", items(apiFields(spec.label_matcher)?.keys)?.length],
			];
			break;
		}
		case "network_policy_rule": {
			const ports = items(spec.ports);
			const prefixSets = items(apiFields(spec.ip_prefix_set)?.ref);
			fields = [
				["Action", enumText(spec.action)],
				["Protocol", enumText(spec.protocol)],
				["Port entries", ports?.length],
				["IP Prefix Sets", prefixSets?.length],
			];
			table("Configured ports", ["Port or range"], ports ?? [], value => [portRange(value)]);
			references("Configured IP Prefix Sets", prefixSets);
			break;
		}
		case "secret_policy_rule":
			fields = [
				["Action", enumText(spec.action)],
				[
					"Client match",
					typeof spec.client_name === "string" && spec.client_name
						? "Explicit client name"
						: choice(spec, { client_name_matcher: "Name matcher", client_selector: "Label selector" }),
				],
				["Selector expressions", items(apiFields(spec.client_selector)?.expressions)?.length],
			];
			break;
		case "service_policy_rule": {
			const methods = items(apiFields(spec.http_method)?.methods);
			const ports = items(apiFields(spec.port_matcher)?.ports);
			fields = [
				["Action", enumText(spec.action)],
				["HTTP method entries", methods?.length],
				["Rule evaluation logging", flag(spec.log_rule_evaluation)],
				["Expiration", timestamp(spec.expiration_timestamp)],
				["Path matching", apiFields(spec.path) ? "Configured" : undefined],
			];
			table("Configured HTTP methods", ["Method"], methods ?? [], value => [enumText(value)]);
			table("Configured ports", ["Port or range"], ports ?? [], value => [portRange(value)]);
			break;
		}
		case "advertise_policy": {
			const where = apiFields(spec.where);
			const tls = apiFields(spec.tls_parameters);
			fields = [
				["Protocol", enumText(spec.protocol)],
				["Bind address", typeof spec.address === "string" && isIP(spec.address) ? spec.address : undefined],
				["Port", boundedInteger(spec.port, 65535)],
				[
					"Port ranges",
					typeof spec.port_ranges === "string" && spec.port_ranges.length <= 128
						? spec.port_ranges
								.split(",")
								.map(value => portRange(value.trim()))
								.filter(Boolean)
								.join(", ") || undefined
						: undefined,
				],
				["Address family", choice(spec, { ipv4: "IPv4", ipv6: "IPv6", dualstack: "Dual stack" })],
				["Sites", items(apiFields(where?.site)?.ref)?.length],
				["Virtual Sites", items(apiFields(where?.virtual_site)?.ref)?.length],
				["Virtual Networks", items(apiFields(where?.virtual_network)?.ref)?.length],
				[
					"Client certificates",
					choice(tls, {
						client_certificate_optional: "Optional",
						client_certificate_required: "Required",
						no_client_certificate: "Disabled",
					}),
				],
			];
			references("Configured Public IP Addresses", spec.public_ip);
			references("Configured sites", apiFields(where?.site)?.ref);
			references("Configured Virtual Sites", apiFields(where?.virtual_site)?.ref);
			references("Configured Virtual Networks", apiFields(where?.virtual_network)?.ref);
			break;
		}
		case "alert_policy": {
			const routes = items(spec.routes);
			fields = [
				["Receivers", items(spec.receivers)?.length],
				["Alert routes", routes?.length],
				[
					"Notification mode",
					choice(apiFields(spec.notification_parameters), {
						default: "Default",
						custom: "Custom schedule",
						individual: "Individual",
						ves_io_group: "Grouped",
					}),
				],
			];
			references("Configured alert receivers", spec.receivers);
			table("Ordered alert routes", ["Match", "Action"], routes ?? [], value => {
				const route = apiFields(value);
				return [
					enumText(route?.alertname) ??
						(typeof route?.alertname_regex === "string" && route.alertname_regex
							? "Alert name pattern"
							: choice(route, {
									any: "Any alert",
									custom: "Custom",
									group: "Alert group",
									severity: "Severity",
								})),
					choice(route, { send: "Send", dont_send: "Suppress" }),
				];
			});
			break;
		}
		case "alert_receiver":
			fields = [
				[
					"Delivery channel",
					choice(spec, {
						email: "Email",
						opsgenie: "Opsgenie",
						pagerduty: "PagerDuty",
						slack: "Slack",
						sms: "SMS",
						webhook: "Webhook",
					}),
				],
			];
			break;
		case "api_definition":
			fields = [
				["Schema coverage", choice(spec, { mixed_schema_origin: "Mixed", strict_schema_origin: "Strict" })],
				["OpenAPI specifications", items(spec.swagger_specs)?.length],
				["API groups", items(spec.api_groups)?.length],
				["Non-API endpoints", items(spec.non_api_endpoints)?.length],
				["Inventory inclusions", items(spec.api_inventory_inclusion_list)?.length],
				["Inventory exclusions", items(spec.api_inventory_exclusion_list)?.length],
			];
			table("Configured API groups", ["Group"], items(spec.api_groups) ?? [], value => {
				const name = apiFields(value)?.name;
				return [isInventoryObjectName(name) ? name : undefined];
			});
			break;
		case "cdn_cache_rule": {
			const rules = apiFields(spec.cache_rules);
			fields = [
				["Cache action", choice(rules, { cache_bypass: "Bypass", eligible_for_cache: "Eligible" })],
				["Rule expressions", items(rules?.rule_expression_list)?.length],
			];
			break;
		}
		case "report_config": {
			const waap = apiFields(spec.waap);
			const groups = apiFields(spec.report_recipients)?.user_groups;
			fields = [
				["Report type", waap ? "WAAP" : undefined],
				["Generation frequency", choice(waap, { daily: "Daily", weekly: "Weekly", monthly: "Monthly" })],
				[
					"Namespace selection",
					choice(waap, { current_namespace: "Current namespace", namespaces: "Selected namespaces" }),
				],
				["Selected namespaces", items(apiFields(waap?.namespaces)?.namespaces)?.length],
				["Recipient groups", items(groups)?.length],
			];
			references("Configured recipient groups", groups);
			break;
		}
		case "ticket_tracking_system": {
			const jira = apiFields(spec.jira_config);
			const api = apiFields(jira?.adhoc_rest_api);
			fields = [
				["Ticket system", jira ? "Jira" : undefined],
				["API mode", api ? "Ad hoc REST API" : undefined],
				["Organization host", registryHost(api?.organization_domain)],
				[
					"Account email",
					typeof api?.account_email === "string" && api.account_email.trim() ? "Configured" : undefined,
				],
			];
			break;
		}
		case "forward_proxy_policy": {
			const rules = items(apiFields(spec.rule_list)?.rules);
			const destinations = apiFields(spec.allow_list) ?? apiFields(spec.deny_list);
			fields = [
				[
					"Policy action",
					choice(spec, {
						allow_all: "Allow all",
						allow_list: "Allow list",
						deny_list: "Deny list",
						rule_list: "Ordered rules",
					}),
				],
				[
					"Proxy selection",
					choice(spec, {
						any_proxy: "Any proxy",
						drp_http_connect: "HTTP CONNECT",
						network_connector: "Network connector",
						proxy_label_selector: "Label selector",
					}),
				],
				["Network connector", reference(spec.network_connector, scope)],
				["Destination entries", items(destinations?.dest_list)?.length],
				["HTTP entries", items(destinations?.http_list)?.length],
				["TLS entries", items(destinations?.tls_list)?.length],
				["Policy rules", rules?.length],
			];
			table("Ordered proxy rules", ["Rule", "Action"], rules ?? [], value => {
				const rule = apiFields(value);
				const name = apiFields(rule?.metadata)?.name;
				return [isInventoryObjectName(name) ? name : undefined, enumText(rule?.action)];
			});
			break;
		}
		case "authorization_server":
			fields = [
				["Last JWKS fetch status", enumText(spec.last_fetch_status)],
				["Last successful JWKS fetch", timestamp(spec.last_successful_fetch)],
				["Issuer checking", apiFields(spec.issuer_disable) ? "Disabled" : undefined],
				["Issuer origin", directoryOrigin(spec.issuer)],
				["JWKS origin", directoryOrigin(spec.jwks_uri)],
			];
			break;
		case "bgp_asn_set": {
			const numbers = items(spec.as_numbers);
			fields = [["ASN entries", numbers?.length]];
			table("Configured autonomous system numbers", ["ASN"], numbers ?? [], value => [
				boundedInteger(value, 4294967295),
			]);
			break;
		}
		case "ip_prefix_set": {
			const prefixes = items(spec.ipv4_prefixes);
			fields = [["IPv4 prefix entries", prefixes?.length]];
			table("Configured IPv4 prefixes", ["CIDR"], prefixes ?? [], value => [
				ipv4Prefix(apiFields(value)?.ipv4_prefix),
			]);
			break;
		}
		case "rate_limiter": {
			const limits = items(spec.limits);
			fields = [
				["Configured limits", limits?.length],
				["User identification references", items(spec.user_identification)?.length],
			];
			references("Configured user identification", spec.user_identification);
			table(
				"Rate limits",
				["Requests", "Period multiplier", "Period unit", "Algorithm", "Blocking", "State"],
				limits ?? [],
				value => {
					const limit = apiFields(value);
					return [
						capacity(limit?.total_number),
						capacity(limit?.period_multiplier),
						enumText(limit?.unit),
						choice(limit, { leaky_bucket: "Leaky bucket", token_bucket: "Token bucket" }),
						flag(limit?.action_block),
						typeof limit?.disabled === "boolean" ? flag(!limit.disabled) : undefined,
					];
				},
			);
			break;
		}
		case "user_identification": {
			const rules = items(spec.rules);
			const sources = [...new Set(rules?.flatMap(rule => identifierSource(rule) ?? []) ?? [])];
			fields = [
				["Identification rules", rules?.length],
				["Identification sources", sources.length ? sources.slice(0, 4).join(", ") : undefined],
			];
			table("Ordered identification rules", ["Source"], rules ?? [], value => [identifierSource(value)]);
			break;
		}
		case "waf_exclusion_policy": {
			const rules = items(spec.waf_exclusion_rules);
			fields = [["Exclusion rules", rules?.length]];
			table(
				"Configured exclusion rules",
				["Rule", "HTTP method entries", "Expiry", "Processing"],
				rules ?? [],
				value => {
					const rule = apiFields(value);
					const name = apiFields(rule?.metadata)?.name;
					return [
						isInventoryObjectName(name) ? name : undefined,
						items(rule?.methods)?.length,
						timestamp(rule?.expiration_timestamp),
						choice(rule, {
							app_firewall_detection_control: "Detection exclusions",
							waf_skip_processing: "Skip processing",
						}),
					];
				},
			);
			break;
		}
		case "malicious_user_mitigation": {
			const rules = items(apiFields(spec.mitigation_type)?.rules);
			fields = [["Mitigation rules", rules?.length]];
			table("Configured threat actions", ["Threat level", "Action"], rules ?? [], value => {
				const rule = apiFields(value);
				return [
					choice(apiFields(rule?.threat_level), { low: "Low", medium: "Medium", high: "High" }),
					choice(apiFields(rule?.mitigation_action), {
						block_temporarily: "Block temporarily",
						captcha_challenge: "CAPTCHA challenge",
						javascript_challenge: "JavaScript challenge",
					}),
				];
			});
			break;
		}
		default:
			return;
	}
	const values: InventoryValueRows = fields.map(([label, value]) => [label, text(value)]);
	// Send only bounded scalar settings. Detailed references and free-form selectors stay in the report.
	const facts = Object.fromEntries(
		values
			.filter(
				([label, value]) =>
					value &&
					![
						"Issuer",
						"Server name",
						"Certificate chain",
						"IPv4 address",
						"IPv6 address",
						"Bind address",
						"Network connector",
					].includes(label),
			)
			.slice(0, 3)
			.map(([label, value], index) => [
				`setting${index + 1}`,
				["Directory origin", "Registry host", "Organization host", "Issuer origin", "JWKS origin"].includes(label)
					? `${label} is configured.`
					: `${label} · ${value}`,
			]),
	);
	const coverage =
		values.some(([, value]) => value) || sections.length
			? "The report shows configured values from this named object."
			: "XC returned no verified settings for this report.";
	return { values, sections, facts, coverage };
}
