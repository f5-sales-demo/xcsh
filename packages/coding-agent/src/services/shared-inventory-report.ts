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
					value && !["Issuer", "Server name", "Certificate chain", "IPv4 address", "IPv6 address"].includes(label),
			)
			.slice(0, 3)
			.map(([label, value], index) => [
				`setting${index + 1}`,
				label === "Directory origin" || label === "Registry host"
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
