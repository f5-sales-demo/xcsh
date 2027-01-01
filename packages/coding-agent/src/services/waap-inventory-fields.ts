import type { ConsoleInventoryRoute } from "../internal-urls/console-inventory-types";
import { apiFields } from "../tools/xcsh-api-presentation";

export const APP_FIREWALL_PATH = "/api/config/namespaces/{namespace}/app_firewalls";
export const RATE_LIMITER_POLICY_PATH = "/api/config/namespaces/{namespace}/rate_limiter_policys";
export const OPENAPI_FILES_PATH = "/api/object_store/namespaces/{namespace}/stored_objects/swagger";

export const WAAP_INVENTORY_ROUTES = {
	appFirewall: "route-40ceb6850abc1ef99cce",
	rateLimiterPolicy: "route-7ff4c7e9e72e61b87e44",
	files: "route-5f4ef209291f581a64d8",
	sharedAppFirewall: "route-037bd9895bfae913c88e",
	sharedFiles: "route-2e8594439a5a24fd992e",
} as const;

export function isWaapProfilePath(path: string | undefined) {
	return path === APP_FIREWALL_PATH || path === RATE_LIMITER_POLICY_PATH;
}

export function waapInventoryColumns(route: ConsoleInventoryRoute | undefined) {
	const reader = route?.reader;
	if (reader?.kind === "openapi-files") return ["name", "namespace", "versionCount", "lastUpdated", "description"];
	if (reader?.kind !== "collection" || !isWaapProfilePath(reader.path)) return;
	return reader.path === APP_FIREWALL_PATH
		? ["name", "namespace", "enforcementMode", "description"]
		: ["name", "namespace", "serverMatch", "ruleCount", "description"];
}

type Fields = Record<string, unknown>;

export function enforcementMode(spec: Fields) {
	const blocking = !!apiFields(spec.blocking);
	const monitoring = !!apiFields(spec.monitoring);
	return blocking === monitoring ? undefined : blocking ? "Blocking" : "Monitoring";
}

export function policyServerMatch(spec: Fields): readonly [string, unknown] | undefined {
	const choices = [
		["Any server", apiFields(spec.any_server) ? "Any server" : undefined],
		["Exact server name", typeof spec.server_name === "string" && spec.server_name ? spec.server_name : undefined],
		["Server name matcher", apiFields(spec.server_name_matcher)],
		["Server selector", apiFields(spec.server_selector)],
	] as const;
	const configured = choices.filter(([, value]) => value !== undefined);
	return configured.length === 1 ? configured[0] : undefined;
}
