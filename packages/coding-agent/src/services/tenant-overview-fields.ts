import { isIP } from "node:net";
import { apiFields } from "../tools/xcsh-api-presentation";

type Fields = Record<string, unknown>;
type Source = "identity" | "settings" | "idm" | "summary" | "support" | "flow" | "logo" | "publicIps";

export type OverviewDuration = { amount: number; unit: "seconds" | "minutes" | "hours" | "days" };
export type OverviewScalar = string | number | boolean | OverviewDuration;

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}
function number(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function flag(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}
function ip(value: unknown, version: 4 | 6): string | undefined {
	return typeof value === "string" && isIP(value) === version ? value : undefined;
}
function retention(object: Fields): OverviewScalar | undefined {
	const policy = apiFields(object.max_credentials_expiry)?.retention_policy;
	const fields = apiFields(policy);
	if (policy === null || (apiFields(fields?.retain_indefinitely) && fields?.retention_days == null)) return "Never";
	const days = number(fields?.retention_days);
	if (fields?.retain_indefinitely == null && Number.isInteger(days)) return { amount: days!, unit: "days" };
}
function duration(value: unknown): OverviewDuration | undefined {
	const object = apiFields(value);
	for (const unit of ["seconds", "minutes", "hours", "days"] as const) {
		const raw = apiFields(object?.[unit])?.duration;
		const amount = number(typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw);
		if (amount !== undefined) return { amount, unit };
	}
}
function supportAccess(object: Fields): string | undefined {
	const access = apiFields(object.access_config);
	if (access?.disable === true) return "Disabled";
	if (apiFields(access?.read_write_all)) return "Read/write";
	if (apiFields(access?.read_write_ns)) return "Read/write in selected namespaces";
	if (apiFields(access?.read_only)) return "Read only";
}
function flowStatus(value: unknown): string | undefined {
	if (value === "AS_NONE") return "Disabled";
	const label = text(value)?.replace(/^AS_/, "").toLowerCase().replaceAll("_", " ");
	if (label) return label[0]!.toUpperCase() + label.slice(1);
}

const credential = (key: string) => (object: Fields) => number(apiFields(object.max_credentials_expiry)?.[key]);
const session = (key: string) => (object: Fields) => duration(apiFields(object.user_session_expiration)?.[key]);
const password = (key: string) => (object: Fields) => number(apiFields(object.password_policy)?.[key]);
const booleanSetting = (key: string) => (object: Fields) => flag(object[key]);

interface Field {
	source: Source;
	group: string;
	label: string;
	select?: (object: Fields) => OverviewScalar | undefined;
}

const identity = "Tenant identity";
const network = "Network & storage";
const login = "Login Options";
const expiry = "Credentials Expiry Policy";
const sessions = "User Session Expiration";
const passwords = "Password Policy";
const flow = "Flow analysis";

// The sources use the same bound GETs as the interactive overview in direct and managed access.
export const tenantOverviewFields: Readonly<Record<TenantOverviewFieldId, Field>> = {
	tenantName: { source: "identity", group: identity, label: "Tenant name" },
	tenantId: { source: "identity", group: identity, label: "Tenant ID" },
	displayName: {
		source: "idm",
		group: identity,
		label: "Display name",
		select: o =>
			text(apiFields(o.tenant_details)?.display_name) ?? text(apiFields(o.basic_configuration)?.display_name),
	},
	company: { source: "settings", group: identity, label: "Company", select: o => text(o.company_name) },
	logo: { source: "logo", group: identity, label: "Tenant logo" },
	ipv4: { source: "summary", group: network, label: "Default public IPv4 VIP", select: o => ip(o.vip, 4) },
	ipv6: { source: "summary", group: network, label: "Default public IPv6 VIP", select: o => ip(o.vip_v6, 6) },
	logStorageRegion: {
		source: "summary",
		group: network,
		label: "Persistent log storage region",
		select: o => text(o.preferred_lma_region),
	},
	sso: { source: "settings", group: login, label: "SSO", select: booleanSetting("sso_enabled") },
	scim: { source: "settings", group: login, label: "SCIM", select: booleanSetting("scim_enabled") },
	otp: { source: "settings", group: login, label: "OTP", select: booleanSetting("otp_enabled") },
	apiCertificateExpiry: {
		source: "settings",
		group: expiry,
		label: "Max API certificate expiry (days)",
		select: credential("max_api_certificate_expiry_days"),
	},
	apiTokenExpiry: {
		source: "settings",
		group: expiry,
		label: "Max API token expiry (days)",
		select: credential("max_api_token_expiry_days"),
	},
	kubeconfigExpiry: {
		source: "settings",
		group: expiry,
		label: "Max kubeconfig expiry (days)",
		select: credential("max_kube_config_expiry_days"),
	},
	credentialRetention: {
		source: "settings",
		group: expiry,
		label: "Expired credentials auto-deletion period",
		select: retention,
	},
	absoluteTimeout: {
		source: "idm",
		group: sessions,
		label: "Absolute session timeout",
		select: session("absolute_timeout"),
	},
	idleTimeout: { source: "idm", group: sessions, label: "Idle session timeout", select: session("idle_timeout") },
	maxLoginFailures: {
		source: "idm",
		group: "Brute Force Detection",
		label: "Max login failures",
		select: o =>
			number(apiFields(o.brute_force_detection_settings)?.max_login_failures) ??
			number(apiFields(o.brute_force_detection)?.max_login_failures),
	},
	passwordLength: {
		source: "idm",
		group: passwords,
		label: "Password minimum length",
		select: password("minimum_length"),
	},
	passwordExpiry: {
		source: "idm",
		group: passwords,
		label: "Password expiry (days)",
		select: password("expire_password"),
	},
	passwordDigits: { source: "idm", group: passwords, label: "Minimum digits", select: password("digits") },
	passwordLowercase: {
		source: "idm",
		group: passwords,
		label: "Minimum lowercase",
		select: password("lowercase_characters"),
	},
	passwordUppercase: {
		source: "idm",
		group: passwords,
		label: "Minimum uppercase",
		select: password("uppercase_characters"),
	},
	passwordSpecial: {
		source: "idm",
		group: passwords,
		label: "Minimum special characters",
		select: password("special_characters"),
	},
	passwordHistory: {
		source: "idm",
		group: passwords,
		label: "Password history size",
		select: password("not_recently_used"),
	},
	passwordDisallowUsername: {
		source: "idm",
		group: passwords,
		label: "Disallow username as password",
		select: o => flag(apiFields(o.password_policy)?.not_username),
	},
	supportAccess: { source: "support", group: "Support access", label: "Support access", select: supportAccess },
	flowCollection: { source: "flow", group: flow, label: "Flow collection", select: o => flowStatus(o.result) },
	flowAnomalyDetection: {
		source: "flow",
		group: flow,
		label: "Flow anomaly detection",
		select: o => flowStatus(o.flow_anomaly_detection_result),
	},
	publicIps: { source: "publicIps", group: "Public IP Addresses", label: "Configured Public IP Addresses" },
};

export type TenantOverviewFieldId =
	| "tenantName"
	| "tenantId"
	| "displayName"
	| "company"
	| "logo"
	| "ipv4"
	| "ipv6"
	| "logStorageRegion"
	| "sso"
	| "scim"
	| "otp"
	| "apiCertificateExpiry"
	| "apiTokenExpiry"
	| "kubeconfigExpiry"
	| "credentialRetention"
	| "absoluteTimeout"
	| "idleTimeout"
	| "maxLoginFailures"
	| "passwordLength"
	| "passwordExpiry"
	| "passwordDigits"
	| "passwordLowercase"
	| "passwordUppercase"
	| "passwordSpecial"
	| "passwordHistory"
	| "passwordDisallowUsername"
	| "supportAccess"
	| "flowCollection"
	| "flowAnomalyDetection"
	| "publicIps";

export const tenantOverviewFieldIds = Object.keys(tenantOverviewFields) as TenantOverviewFieldId[];
export function isTenantOverviewFieldId(value: unknown): value is TenantOverviewFieldId {
	return typeof value === "string" && Object.hasOwn(tenantOverviewFields, value);
}

export function formatOverviewScalar(value: OverviewScalar): string {
	if (typeof value === "boolean") return value ? "Enabled" : "Disabled";
	if (typeof value === "object") {
		return value.amount + " " + (value.amount === 1 ? value.unit.slice(0, -1) : value.unit);
	}
	return String(value);
}
