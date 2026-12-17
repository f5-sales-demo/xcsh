import { isDeepStrictEqual } from "node:util";
import { parseManifests, resolveSchema, validateBody, validateManifest } from "@f5-sales-demo/pi-resource-management";
import { kindResolver } from "@f5-sales-demo/xcsh-f5-core";
import {
	backupCoverage,
	backupWriteContract,
	type Coverage,
	type JsonObject,
	record,
	type WriteContract,
} from "./coverage";

export interface ObjectIdentity {
	kind: string;
	namespace?: string;
	name: string;
}

export interface Dependency {
	field: string;
	kind?: string;
	namespace?: string;
	name?: string;
	external?: boolean;
}

export const safeSegment = (value: unknown): value is string =>
	typeof value === "string" && /^[a-z0-9][a-z0-9_.-]{0,252}$/i.test(value) && !value.endsWith("..");

const secretField =
	/(?:^|[-_. /])(?:password|passphrase|private[-_]?key|client[-_]?secret|shared[-_]?secret|pre[-_]?shared[-_]?key|secret[-_]?key|api[-_]?key|authorization|access[-_]?token|refresh[-_]?token|auth[-_]?token|ciphertext|encrypted[-_]?value|blindfold|credentials|credential[-_]?data)(?:$|[-_. /])/i;
const policyFields = new Set(["password_policy", "max_credentials_expiry"]);
const secretOnlyNames = new Set([
	"token",
	"secret",
	"secret_value",
	"access_key",
	"access_key_id",
	"clear_secret",
	"cleartext",
	"secret_encoding",
	"secret_data",
	"secret_bytes",
	"secret_info",
	"cookie",
	"set-cookie",
	"webhook_url",
]);
const secretValue =
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|(?:blindfold|vault|secret|encrypted):\/\/|(?:^|\s)(?:APIToken|Bearer|Basic)\s+\S+|https?:\/\/[^\s/]+:[^\s/]+@/i;
const generated = new Set(["__proto__", "prototype", "constructor"]);
const alias: Record<string, string> = {
	pool: "origin_pool",
	origin_pools: "origin_pool",
	healthchecks: "healthcheck",
	trusted_ca: "trusted_ca_list",
	ca_list: "trusted_ca_list",
	web_app_firewall: "app_firewall",
};

function targetKind(field: string): string | undefined {
	for (const name of [field, field.replace(/_ref$/, ""), field.replace(/s$/, ""), field.replace(/ies$/, "y")]) {
		const target = alias[name] ?? name;
		if (backupCoverage.has(target)) return target;
	}
	return undefined;
}

export function projectConfiguration(
	body: JsonObject,
	contract: WriteContract,
	source: { namespace?: string; knownTenants: ReadonlySet<string>; apiToken?: string },
) {
	const omitted: string[] = [];
	const dependencies: Dependency[] = [];
	const unknown: string[] = [];

	function visit(value: unknown, schema: JsonObject, path: string, field: string, depth: number): unknown {
		if (depth > 100) throw new Error("Configuration nesting limit reached.");
		const shape = resolveSchema(schema, contract.spec);
		if (
			(value === null && shape.nullable !== true) ||
			shape.readOnly === true ||
			shape["x-field-mutability"] === "read-only"
		)
			return undefined;
		const ref = String(shape.$ref ?? "");
		if (
			(secretField.test(field) &&
				!policyFields.has(field) &&
				!(path.startsWith("password_policy.") && typeof value !== "string")) ||
			secretOnlyNames.has(field.toLowerCase()) ||
			shape.writeOnly === true ||
			shape.format === "password" ||
			shape["x-f5xc-sensitive"] === true ||
			/(?:SecretType|Blindfold|PrivateKey|CredentialsType)$/.test(ref) ||
			(typeof value === "string" &&
				(secretValue.test(value) || (source.apiToken && value.includes(source.apiToken))))
		) {
			omitted.push(path);
			return undefined;
		}
		if (Array.isArray(value)) {
			const items = record(shape.items) ?? {};
			return value.flatMap((item, index) => {
				const result = visit(item, items, `${path}[${index}]`, field, depth + 1);
				return result === undefined ? [] : [result];
			});
		}
		const object = record(value);
		if (!object) return value;
		const isReference = /(?:ObjectRefType|ObjectRef|SiteRefSelector)$/.test(ref);
		if (isReference && typeof object.name === "string" && object.name) {
			const target = targetKind(field);
			const namespace =
				typeof object.namespace === "string" && object.namespace ? object.namespace : source.namespace;
			const external =
				typeof object.tenant === "string" && Boolean(object.tenant) && !source.knownTenants.has(object.tenant);
			dependencies.push({
				field: path,
				kind: target,
				namespace: safeSegment(namespace) ? namespace : undefined,
				name: safeSegment(object.name) ? object.name : undefined,
				...(external ? { external: true } : {}),
			});
		} else if (isReference && Object.keys(object).length) {
			dependencies.push({ field: path, kind: targetKind(field) });
		}

		const props = record(shape.properties);
		const additional = record(shape.additionalProperties);
		const freeMap = props === undefined && shape.type === "object" && shape.additionalProperties !== false;
		const result: JsonObject = {};
		for (const [key, child] of Object.entries(object)) {
			// The create form fills optional metadata strings with empty placeholders.
			if (path === "metadata" && child === "" && (key === "description" || key === "namespace")) continue;
			if (source.apiToken && key.includes(source.apiToken)) {
				omitted.push(path);
				continue;
			}
			const childPath = path ? `${path}.${key}` : key;
			if (generated.has(key)) throw new Error("Unsafe configuration field.");
			const childSchema = record(props?.[key]) ?? additional ?? (freeMap ? {} : undefined);
			if (!childSchema) {
				if (child === null) continue;
				if (
					![
						"tenant",
						"uid",
						"status",
						"system_metadata",
						"resource_version",
						"creation_timestamp",
						"modification_timestamp",
						"generation",
					].includes(key)
				)
					unknown.push(childPath);
				continue;
			}
			const projected = visit(child, childSchema, childPath, key, depth + 1);
			if (projected !== undefined) result[key] = projected;
		}
		return result;
	}

	return { body: record(visit(body, contract.schema, "", "", 0)) ?? {}, omitted, dependencies, unknown };
}

export function validateBackupManifest(object: JsonObject, identity: ObjectIdentity, coverage: Coverage): boolean {
	const contract = backupWriteContract(coverage);
	const metadata = record(object.metadata);
	const expectedNamespace = identity.namespace ?? "";
	if (
		!contract ||
		object.kind !== identity.kind ||
		!metadata ||
		metadata.name !== identity.name ||
		(metadata.namespace ?? "") !== expectedNamespace ||
		!record(object.spec) ||
		Object.keys(object).some(key => !["kind", "metadata", "spec"].includes(key))
	)
		return false;
	try {
		const manifests = parseManifests([object], "backup");
		if (
			!validateManifest(manifests[0]!, kindResolver, expectedNamespace || "system", { operation: "create" }).result
				.valid
		)
			return false;
		if (metadata.labels !== undefined && manifests[0]!.metadata.labels === undefined) return false;
		if (metadata.annotations !== undefined && manifests[0]!.metadata.annotations === undefined) return false;
		const errors = validateBody({ metadata, spec: object.spec }, contract.schema, contract.spec);
		// The enriched generic name pattern excludes dots. The DNS zone write
		// contract uses the zone's DNS name, as accepted by the upstream API.
		const dnsName =
			coverage.kind === "dns_zone" &&
			/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.?$/i.test(
				identity.name,
			);
		return errors.every(error => dnsName && error === "body.metadata.name: pattern mismatch");
	} catch {
		return false;
	}
}

export function verifyConfiguration(
	body: JsonObject,
	identity: ObjectIdentity,
	coverage: Coverage,
	type: "manifest" | "settings" | "fragment",
): boolean {
	const contract = backupWriteContract(coverage);
	if (!contract || Boolean(coverage.setting) !== (type === "settings")) return false;
	const config = type === "settings" ? body : { metadata: body.metadata, spec: body.spec };
	const projected = projectConfiguration(config, contract, { namespace: identity.namespace, knownTenants: new Set() });
	if (projected.omitted.length || !isDeepStrictEqual(config, projected.body)) return false;
	if (type === "settings") return validateBody(body, contract.schema, contract.spec).length === 0;
	if (type === "manifest") return validateBackupManifest(body, identity, coverage);
	const metadata = record(body.metadata);
	return (
		Object.keys(body).length === 3 &&
		body.kind === identity.kind &&
		metadata?.name === identity.name &&
		(metadata.namespace ?? "") === (identity.namespace ?? "") &&
		Boolean(record(body.spec))
	);
}
