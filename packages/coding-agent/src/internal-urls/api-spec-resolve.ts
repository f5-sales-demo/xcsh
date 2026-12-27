import { isDisallowedCliCommand, XCSH_NATIVE_API_GUIDANCE } from "../deprecations";
import { LEGACY_WHOAMI_PATH, WHOAMI_PATH } from "../services/xcsh-api-paths";
import type {
	ApiSpecDomainEnrichments,
	ApiSpecDomainEntry,
	ApiSpecIndex,
	ApiSpecMinimumConfiguration,
	ApiSpecNetworkAllowlist,
	ApiSpecValidationResourceEntry,
	OpenAPIPathOperation,
	OpenAPISpec,
} from "./api-spec-types";
import { formatImmutableGroups, immutableGroups } from "./immutable-selection";
import { formatMapConstraints, type MapConstraints } from "./map-constraints";
import { PUBLIC_CITATION_SOURCES } from "./public-citation-destinations.generated";
import { citationLine, publicCitationForInternalUri } from "./public-citations";
import type { InternalResource, InternalUrl } from "./types";

const SCHEMA_RENDER_MAX_DEPTH = 3;
const ALLOWLIST_MAX_LEAVES = 40;
const ALLOWLIST_MAX_VALUES = 8;
const CRUD_OPERATION_SUFFIXES = [".API.Create", ".API.Replace", ".API.Get", ".API.List", ".API.Delete"];

const DEDUP_SUFFIX_RE = /_(get|post|put|delete|patch)(_\d+)?$/;

function normalizeOperationId(opId: string): string {
	return opId.replace(DEDUP_SUFFIX_RE, "");
}

const groupsCache = new WeakMap<OpenAPISpec, Map<string, Record<string, Record<string, OpenAPIPathOperation>>>>();

function getCachedGroups(spec: OpenAPISpec): Map<string, Record<string, Record<string, OpenAPIPathOperation>>> {
	const cached = groupsCache.get(spec);
	if (cached) return cached;
	const groups = groupPathsBySchema(spec);
	groupsCache.set(spec, groups);
	return groups;
}

export interface ApiSpecResolver {
	resolve(url: InternalUrl): Promise<InternalResource>;
}

export function createApiSpecResolver(
	index: ApiSpecIndex,
	data: Readonly<Record<string, OpenAPISpec>>,
	enrichments?: Readonly<Record<string, ApiSpecDomainEnrichments>>,
	validationData?: Readonly<Record<string, ApiSpecValidationResourceEntry>>,
	networkAllowlist?: ApiSpecNetworkAllowlist,
): ApiSpecResolver {
	const correctedSpecs = new Map<string, OpenAPISpec>();
	function lookup(domain: string): OpenAPISpec {
		const corrected = correctedSpecs.get(domain);
		if (corrected) return corrected;
		const spec = data[domain];
		if (!spec) throw new Error(`No spec data for domain: ${domain}`);
		const whoami = spec.paths[LEGACY_WHOAMI_PATH];
		if (!whoami?.get || spec.paths[WHOAMI_PATH]) return spec;
		const paths = { ...spec.paths };
		delete paths[LEGACY_WHOAMI_PATH];
		const correctedSpec = {
			...spec,
			paths: {
				...paths,
				[WHOAMI_PATH]: {
					...whoami,
					get: {
						...whoami.get,
						parameters: whoami.get.parameters?.filter(p => p.in !== "path" || p.name !== "namespace"),
					},
				},
			},
		};
		correctedSpecs.set(domain, correctedSpec);
		return correctedSpec;
	}

	return {
		async resolve(url: InternalUrl): Promise<InternalResource> {
			const pathname = url.rawPathname ?? url.pathname;
			const requestedDomain = pathname.replace(/^\//, "").replace(/\/$/, "");

			if (requestedDomain === "network-allowlist") {
				return makeResource(url, renderNetworkAllowlist(url, index, networkAllowlist));
			}

			// Reserved sub-paths — checked before domain lookup
			if (requestedDomain === "workflows" || requestedDomain.startsWith("workflows/")) {
				const workflowId = requestedDomain.replace(/^workflows\/?/, "");
				return makeResource(url, workflowId ? renderWorkflowDetail(workflowId, index) : renderWorkflowIndex(index));
			}

			if (requestedDomain === "errors" || requestedDomain.startsWith("errors/")) {
				const errorKey = requestedDomain.replace(/^errors\/?/, "");
				return makeResource(url, errorKey ? renderErrorDetail(errorKey, index) : renderErrorIndex(index));
			}

			if (requestedDomain === "glossary" || requestedDomain.startsWith("glossary/")) {
				return makeResource(url, renderGlossary(index));
			}

			if (requestedDomain === "validation" || requestedDomain.startsWith("validation/")) {
				const resourceKey = requestedDomain.replace(/^validation\/?/, "");
				return makeResource(
					url,
					resourceKey
						? renderValidationDetail(resourceKey, validationData)
						: renderValidationIndex(validationData),
				);
			}

			const resourceName = url.searchParams.get("resource");
			const field = url.searchParams.get("field");

			// Resolve the domain entry. When a resource is named against a wrong or
			// omitted domain (e.g. `config?resource=http_loadbalancer`), fall back to
			// the domain that actually owns that resource instead of erroring out.
			let entry = requestedDomain ? index.domains.find(d => d.domain === requestedDomain) : undefined;
			let resolutionNote: string | undefined;
			if (!entry && resourceName) {
				const owner = findDomainForResource(index, resourceName);
				if (owner) {
					entry = owner;
					resolutionNote = requestedDomain
						? `> Note: domain \`${requestedDomain}\` not found; resolved resource \`${resourceName}\` in domain \`${owner.domain}\`.`
						: `> Note: no domain specified; resolved resource \`${resourceName}\` in domain \`${owner.domain}\`.`;
				}
			}

			if (!entry) {
				return makeResource(
					url,
					requestedDomain ? renderUnknownDomain(requestedDomain, index) : renderDomainIndex(index),
				);
			}

			const domain = entry.domain;
			const cite = citationLine(
				publicCitationForInternalUri(`xcsh://api-spec/${domain}`) ?? {
					readUri: `xcsh://api-spec/${domain}`,
					reason: "missing-public-mapping",
				},
			);
			const withNote = (content: string): string =>
				`${resolutionNote ? `${resolutionNote}\n\n` : ""}${cite}\n\n${content}`;

			try {
				const pathFilter = url.searchParams.get("path");

				if (resourceName) {
					const crud = url.searchParams.get("crud") === "true";
					const spec = lookup(domain);
					const matchingPaths = filterPathsByResource(spec, resourceName, entry);
					if (Object.keys(matchingPaths).length === 0) {
						return makeResource(url, withNote(renderUnknownResource(resourceName, entry, spec)));
					}
					if (field) {
						return makeResource(
							url,
							withNote(renderResourceFieldProjection(domain, resourceName, field, matchingPaths, spec)),
						);
					}
					return makeResource(
						url,
						withNote(
							renderResourceSpec(
								domain,
								resourceName,
								spec,
								entry,
								{ crudOnly: crud },
								enrichments?.[domain],
								validationData,
							),
						),
					);
				}

				if (pathFilter) {
					const spec = lookup(domain);
					return makeResource(url, withNote(renderPathSpec(domain, pathFilter, spec)));
				}

				const spec = lookup(domain);
				return makeResource(url, withNote(renderDomainDetail(domain, entry, spec)));
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return makeResource(url, `# Error loading ${domain}\n\n${message}\n`);
			}
		},
	};
}

interface AllowlistPathValue {
	path: string;
	value: unknown;
}

function collectAllowlistPaths(value: unknown, prefix = "", output: AllowlistPathValue[] = []): AllowlistPathValue[] {
	if (prefix) output.push({ path: prefix, value });
	if (value && typeof value === "object" && !Array.isArray(value)) {
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			collectAllowlistPaths((value as Record<string, unknown>)[key], prefix ? `${prefix}.${key}` : key, output);
		}
	}
	return output;
}

function allowlistValueCount(value: unknown): number {
	if (Array.isArray(value)) return value.length;
	if (value && typeof value === "object") {
		return Object.values(value as Record<string, unknown>).reduce<number>(
			(count, child) => count + allowlistValueCount(child),
			0,
		);
	}
	return 1;
}

function renderAllowlistValue(value: unknown): string {
	if (Array.isArray(value)) {
		const shown = value.slice(0, ALLOWLIST_MAX_VALUES).map(item => `\`${String(item).replaceAll("|", "\\|")}\``);
		return `${shown.join(", ")}${value.length > shown.length ? ` ... (${shown.length} of ${value.length} shown)` : ""}`;
	}
	return `\`${String(value).replaceAll("|", "\\|")}\``;
}

function allowlistLeaves(value: unknown, prefix = ""): AllowlistPathValue[] {
	return collectAllowlistPaths(value, prefix).filter(
		entry => Array.isArray(entry.value) || !entry.value || typeof entry.value !== "object",
	);
}

function renderAllowlistSelection(canonicalPath: string, value: unknown): string[] {
	const leaves = allowlistLeaves(value, canonicalPath).slice(0, ALLOWLIST_MAX_LEAVES);
	return [
		`Canonical field: \`${canonicalPath}\``,
		"",
		`Value count: ${allowlistValueCount(value)}`,
		"",
		"| Canonical path | Count | Bounded values |",
		"|---|---:|---|",
		...leaves.map(
			entry =>
				`| ${entry.path} | ${allowlistValueCount(entry.value)} values | ${renderAllowlistValue(entry.value)} |`,
		),
	];
}

function renderNetworkAllowlist(
	url: InternalUrl,
	index: ApiSpecIndex,
	allowlist: ApiSpecNetworkAllowlist | undefined,
): string {
	if (!allowlist) return "# F5 XC Network Allowlist\n\nAllowlist data is unavailable in this build.\n";
	if (allowlist.releaseVersion !== index.version) {
		return `# F5 XC Network Allowlist\n\nVersion mismatch: allowlist ${allowlist.releaseVersion}, API spec ${index.version}.\n`;
	}
	const header = [
		"# F5 XC Network Allowlist",
		"",
		`Release version: \`${allowlist.releaseVersion}\``,
		`Source URL: ${allowlist.sourceUrl}`,
		`Source SHA-256: \`${allowlist.sha256}\``,
		"",
	];
	const field = url.searchParams.get("field")?.trim();
	if (!field) {
		const leaves = allowlistLeaves(allowlist.manifest).slice(0, ALLOWLIST_MAX_LEAVES);
		return [
			...header,
			`Leaf paths: ${allowlistLeaves(allowlist.manifest).length} | Total values: ${allowlistValueCount(allowlist.manifest)}`,
			"",
			"| Canonical path | Count | Bounded values |",
			"|---|---:|---|",
			...leaves.map(
				entry =>
					`| ${entry.path} | ${allowlistValueCount(entry.value)} values | ${renderAllowlistValue(entry.value)} |`,
			),
			"",
		].join("\n");
	}

	const paths = collectAllowlistPaths(allowlist.manifest);
	const exact = paths.find(entry => entry.path === field);
	if (exact) return [...header, ...renderAllowlistSelection(exact.path, exact.value), ""].join("\n");
	const matches = paths.filter(entry => entry.path.split(".").at(-1) === field);
	if (matches.length === 1) {
		return [...header, ...renderAllowlistSelection(matches[0].path, matches[0].value), ""].join("\n");
	}
	if (matches.length > 1) {
		return [
			...header,
			`Ambiguous field: \`${field}\``,
			"",
			"Use one exact canonical path:",
			...matches.map(
				entry => `- \`${entry.path}\` — xcsh://api-spec/network-allowlist?field=${encodeURIComponent(entry.path)}`,
			),
			"",
		].join("\n");
	}
	return [...header, `Unknown field: \`${field}\``, ""].join("\n");
}

/** Find the domain entry that owns a resource by name (for cross-domain resolution). */
function findDomainForResource(index: ApiSpecIndex, resourceName: string): ApiSpecDomainEntry | undefined {
	return index.domains.find(d => d.resources.some(r => r.name === resourceName));
}

function makeResource(url: InternalUrl, content: string): InternalResource {
	return {
		url: url.href,
		content,
		contentType: "text/markdown",
		size: Buffer.byteLength(content, "utf-8"),
		sourcePath: `xcsh://${url.rawHost}${url.rawPathname ?? "/"}`,
	};
}

function renderDomainIndex(index: ApiSpecIndex): string {
	const criticalSet = new Set(index.criticalResources ?? []);
	const rows = index.domains.map(d => {
		const icon = d.icon ?? "";
		const tier = d.requiresTier ?? "";
		const hasCritical = d.resources.some(r => criticalSet.has(r.name));
		const desc = hasCritical ? `${d.descriptionShort} *` : d.descriptionShort;
		const read = `xcsh://api-spec/${d.domain}`;
		const cite = citationLine(
			publicCitationForInternalUri(read) ?? { readUri: read, reason: "missing-public-mapping" },
			false,
		);
		return `| ${icon} | ${d.domain} | ${d.category} | ${d.resources.length} | ${d.pathCount} | ${tier} | ${desc} | \`${read}\` | ${cite} |`;
	});

	const lines = [
		`# F5 XC API Specifications (v${index.version})`,
		"",
		`Source archive SHA-256: ${PUBLIC_CITATION_SOURCES.api.digest}`,
		`${index.domains.length} domains. Read \`xcsh://api-spec/{domain}\` for resource details.`,
		"",
		"| Icon | Domain | Category | Resources | Paths | Tier | Description | Read | Cite |",
		"|------|--------|----------|-----------|-------|------|-------------|------|------|",
		...rows,
		"",
	];

	if (criticalSet.size > 0) {
		lines.push("\\* = contains critical resources", "");
	}

	return lines.join("\n");
}

function renderDomainDetail(domain: string, entry: ApiSpecDomainEntry, spec: OpenAPISpec): string {
	const sections: string[] = [
		`# ${entry.title} — F5 XC API`,
		"",
		`Category: ${entry.category} | Paths: ${entry.pathCount} | Complexity: ${entry.complexity}`,
	];

	if (entry.isPreview || entry.requiresTier === "Advanced") {
		const tags: string[] = [];
		if (entry.isPreview) tags.push("Preview API");
		if (entry.requiresTier === "Advanced") tags.push("Requires Advanced tier");
		sections.push("", `> ${tags.join(" | ")}`);
	}

	const desc = entry.descriptionLong ?? entry.descriptionMedium;
	if (desc) {
		sections.push("", desc);
	}

	sections.push("", "## Resources", "");
	sections.push("| Resource | Description | Tier | Observability | Requires |");
	sections.push("|----------|-------------|------|---------------|----------|");
	for (const r of entry.resources) {
		const tier = r.tier ?? "";
		const obs: string[] = [];
		if (r.supportsLogs) obs.push("logs");
		if (r.supportsMetrics) obs.push("metrics");
		const requires = r.dependencies?.required.join(", ") ?? "";
		sections.push(`| ${r.name} | ${r.description} | ${tier} | ${obs.join(", ")} | ${requires} |`);
	}

	const hints = entry.resources.flatMap(r => r.relationshipHints ?? []);
	if (hints.length > 0) {
		sections.push("", "## Relationships", ...hints.map(h => `- ${h}`));
	}

	const operationRows: string[] = [];
	for (const [pathKey, methods] of Object.entries(spec.paths)) {
		for (const [method, op] of Object.entries(methods)) {
			if (typeof op !== "object" || !op) continue;
			const summary = op.summary ?? "";
			operationRows.push(`| ${method.toUpperCase()} | ${pathKey} | ${summary} |`);
		}
	}

	sections.push("", "## Operations", "");
	sections.push("| Method | Path | Summary |");
	sections.push("|--------|------|---------|");
	sections.push(...operationRows);

	if (entry.useCases?.length) {
		sections.push("", "## Use Cases", ...entry.useCases.map(u => `- ${u}`));
	}

	if (entry.relatedDomains?.length) {
		sections.push("", "## Related Domains", `- ${entry.relatedDomains.join(", ")}`);
	}

	if (entry.bestPractices) {
		const bp = entry.bestPractices;
		sections.push("", "## Best Practices");
		if (bp.commonErrors.length > 0) {
			sections.push("", "### Common Errors", "");
			sections.push("| Code | Message | Resolution | Prevention |");
			sections.push("|------|---------|------------|------------|");
			for (const e of bp.commonErrors) {
				sections.push(`| ${e.code} | ${e.message} | ${e.resolution} | ${e.prevention} |`);
			}
		}
		if (bp.securityNotes.length > 0) {
			sections.push("", "### Security Notes", ...bp.securityNotes.map(n => `- ${n}`));
		}
		if (bp.performanceTips.length > 0) {
			sections.push("", "### Performance Tips", ...bp.performanceTips.map(t => `- ${t}`));
		}
	}

	if (entry.cliMetadata?.quickStart?.command) {
		const cli = entry.cliMetadata;
		sections.push("", "## CLI Quick Start", "");
		// Filter deprecated CLIs (e.g. vesctl) while preserving supported curl examples.
		// Substitute xcsh-native guidance for deprecated commands only.
		if (isDisallowedCliCommand(cli.quickStart.command)) {
			sections.push(`${cli.quickStart.description} — ${XCSH_NATIVE_API_GUIDANCE}`);
		} else {
			sections.push(`\`${cli.quickStart.command}\` — ${cli.quickStart.description}`);
		}
		const validWorkflows = cli.commonWorkflows?.filter(wf => wf.name) ?? [];
		if (validWorkflows.length > 0) {
			sections.push("", "### Common Workflows");
			for (const wf of validWorkflows) {
				const allowedCommands = (wf.commands ?? []).filter(cmd => !isDisallowedCliCommand(cmd));
				if (allowedCommands.length > 0) {
					sections.push("", `**${wf.name}:**`);
					for (const cmd of allowedCommands) {
						sections.push(`- \`${cmd}\``);
					}
				} else if (wf.commands?.length) {
					// Every command in this workflow was deprecated/disallowed.
					sections.push("", `**${wf.name}:** ${XCSH_NATIVE_API_GUIDANCE}`);
				} else {
					sections.push(`- ${wf.name}`);
				}
			}
		}
		const validTroubleshooting = cli.troubleshooting?.filter(ts => ts.symptom) ?? [];
		if (validTroubleshooting.length > 0) {
			sections.push("", "### Troubleshooting");
			for (const ts of validTroubleshooting) {
				sections.push(`- **${ts.symptom}:** ${ts.fix}`);
			}
		}
	}

	sections.push("", `Read \`xcsh://api-spec/${domain}?resource={name}\` for full endpoint specification.`, "");

	return sections.join("\n");
}

function extractSchemaComponent(operationId: string): string | null {
	const match = normalizeOperationId(operationId).match(/^ves\.io\.schema\.(.+?)\.(?:API|CustomAPI)\./);
	return match ? match[1] : null;
}

function groupPathsBySchema(spec: OpenAPISpec): Map<string, Record<string, Record<string, OpenAPIPathOperation>>> {
	const groups = new Map<string, Record<string, Record<string, OpenAPIPathOperation>>>();

	for (const [pathKey, methods] of Object.entries(spec.paths)) {
		for (const [method, op] of Object.entries(methods)) {
			if (typeof op !== "object" || !op) continue;
			const opId = op.operationId;
			if (!opId) continue;
			const schema = extractSchemaComponent(opId);
			if (!schema) continue;
			if (!groups.has(schema)) {
				groups.set(schema, {});
			}
			const group = groups.get(schema)!;
			if (!group[pathKey]) group[pathKey] = {};
			group[pathKey][method] = op;
		}
	}

	return groups;
}

function filterPathsByResource(
	spec: OpenAPISpec,
	resource: string,
	entry?: ApiSpecDomainEntry,
): Record<string, Record<string, OpenAPIPathOperation>> {
	// Primary: use pre-computed api_paths from enriched index
	if (entry) {
		const indexedResource = entry.resources.find(r => r.name === resource);
		if (indexedResource?.apiPaths?.length) {
			const result: Record<string, Record<string, OpenAPIPathOperation>> = {};
			for (const ap of indexedResource.apiPaths) {
				const methods = spec.paths[ap];
				if (methods) result[ap] = methods;
			}
			if (Object.keys(result).length > 0) return result;
		}
	}

	// Fallback 1: index-guided schemaComponents lookup
	if (entry) {
		const indexedResource = entry.resources.find(r => r.name === resource);
		if (indexedResource?.schemaComponents?.length) {
			const groups = getCachedGroups(spec);
			const result: Record<string, Record<string, OpenAPIPathOperation>> = {};
			for (const comp of indexedResource.schemaComponents) {
				const paths = groups.get(comp);
				if (paths) {
					for (const [pathKey, pathMethods] of Object.entries(paths)) {
						if (!result[pathKey]) result[pathKey] = {};
						Object.assign(result[pathKey], pathMethods);
					}
				}
			}
			if (Object.keys(result).length > 0) return result;
		}
	}

	// Fallback 2: operationId-based heuristic matching
	const groups = getCachedGroups(spec);

	const exactKey = resource.replace(/-/g, "_");
	if (groups.has(exactKey)) {
		return groups.get(exactKey)!;
	}

	const partial = new Map<string, Record<string, Record<string, OpenAPIPathOperation>>>();
	for (const [schema, paths] of groups) {
		const schemaEnd = schema.split(".").at(-1) ?? schema;
		if (
			schemaEnd === exactKey ||
			schemaEnd.includes(exactKey) ||
			exactKey.includes(schemaEnd) ||
			schema === exactKey ||
			schema.endsWith(`.${exactKey}`)
		) {
			for (const [p, methods] of Object.entries(paths)) {
				if (!partial.has("merged")) partial.set("merged", {});
				const merged = partial.get("merged")!;
				if (!merged[p]) merged[p] = {};
				Object.assign(merged[p], methods);
			}
		}
	}
	if (partial.size > 0) {
		return partial.get("merged") ?? {};
	}

	const pluralized = exactKey.endsWith("s") ? exactKey : `${exactKey}s`;
	const result: Record<string, Record<string, OpenAPIPathOperation>> = {};
	for (const [pathKey, methods] of Object.entries(spec.paths)) {
		const segments = pathKey.split("/");
		if (segments.some(s => s === pluralized || s === exactKey)) {
			result[pathKey] = methods;
		}
	}
	return result;
}

function lookupMinConfig(
	schemaKey: string,
	enrichments: ApiSpecDomainEnrichments,
): ApiSpecMinimumConfiguration | undefined {
	const direct = enrichments.schemaEnrichments[schemaKey]?.minimumConfiguration;
	if (direct) return direct as ApiSpecMinimumConfiguration;
	const createReq = enrichments.schemaEnrichments[`${schemaKey}CreateRequest`]?.minimumConfiguration;
	if (createReq) return createReq as ApiSpecMinimumConfiguration;
	const leaf = schemaKey.includes(".") ? schemaKey.split(".").at(-1) : undefined;
	if (leaf) {
		const leafDirect = enrichments.schemaEnrichments[leaf]?.minimumConfiguration;
		if (leafDirect) return leafDirect as ApiSpecMinimumConfiguration;
		const leafCreateReq = enrichments.schemaEnrichments[`${leaf}CreateRequest`]?.minimumConfiguration;
		if (leafCreateReq) return leafCreateReq as ApiSpecMinimumConfiguration;
	}
	return undefined;
}

function findResourceMinConfig(
	resource: string,
	entry: ApiSpecDomainEntry | undefined,
	matchingPaths: Record<string, Record<string, OpenAPIPathOperation>>,
	domainEnrichments?: ApiSpecDomainEnrichments,
): ApiSpecMinimumConfiguration | undefined {
	if (!domainEnrichments) return undefined;

	if (entry) {
		const indexedResource = entry.resources.find(r => r.name === resource);
		if (indexedResource?.schemaComponents?.length) {
			const mc = lookupMinConfig(indexedResource.schemaComponents[0], domainEnrichments);
			if (mc) return mc;
		}
	}

	for (const methods of Object.values(matchingPaths)) {
		for (const op of Object.values(methods)) {
			if (typeof op !== "object" || !op) continue;
			const opId = op.operationId;
			if (!opId) continue;
			const schema = extractSchemaComponent(opId);
			if (schema) {
				const mc = lookupMinConfig(schema, domainEnrichments);
				if (mc) return mc;
			}
		}
	}

	return undefined;
}

function renderMinimumConfigSection(mc: ApiSpecMinimumConfiguration): string {
	const sections: string[] = ["## Quick Start — Minimum Configuration", ""];

	if (mc.required_fields.length > 0) {
		sections.push(`**Required fields:** ${mc.required_fields.join(", ")}`, "");
	}

	if (mc.example_json) {
		sections.push("### JSON Example", "", "```json", mc.example_json, "```", "");
	}

	if (mc.example_yaml) {
		sections.push("### YAML Example", "", "```yaml", mc.example_yaml, "```", "");
	}

	// Deliberately no curl example — the agent uses the xcsh_api tool for F5 XC API
	// calls and can synthesize a curl from method/path/payload on explicit human request.

	return sections.join("\n");
}

function renderResourceSpec(
	_domain: string,
	resource: string,
	spec: OpenAPISpec,
	entry?: ApiSpecDomainEntry,
	options?: { crudOnly?: boolean },
	domainEnrichments?: ApiSpecDomainEnrichments,
	validationData?: Readonly<Record<string, ApiSpecValidationResourceEntry>>,
): string {
	const matchingPaths = filterPathsByResource(spec, resource, entry);
	const label = options?.crudOnly ? "CRUD Operations" : "Full API Specification";
	const sections = [`# ${resource} — ${label}`, ""];

	for (const [pathKey, methods] of Object.entries(matchingPaths)) {
		for (const [method, op] of Object.entries(methods)) {
			if (typeof op !== "object" || !op) continue;
			if (options?.crudOnly) {
				const opId = op.operationId ?? "";
				if (!CRUD_OPERATION_SUFFIXES.some(s => normalizeOperationId(opId).endsWith(s))) continue;
			}
			const operation = op;
			sections.push(`## ${method.toUpperCase()} ${pathKey}`, "");
			if (operation.summary) sections.push(String(operation.summary), "");

			const rawOpId = operation.operationId ?? "";
			const opEnrichment =
				domainEnrichments?.operationMeta[rawOpId] ??
				domainEnrichments?.operationMeta[normalizeOperationId(rawOpId)];
			if (opEnrichment) {
				const badges: string[] = [];
				if (opEnrichment.dangerLevel) badges.push(`Danger: **${opEnrichment.dangerLevel}**`);
				if (opEnrichment.confirmationRequired) badges.push("**Confirmation required**");
				if (badges.length > 0) sections.push(badges.join(" | "), "");

				if (opEnrichment.sideEffects) {
					const fx = opEnrichment.sideEffects;
					const parts: string[] = [];
					if (fx.creates?.length) parts.push(`Creates: ${fx.creates.join(", ")}`);
					if (fx.deletes?.length) parts.push(`Deletes: ${fx.deletes.join(", ")}`);
					if (fx.modifies?.length) parts.push(`Modifies: ${fx.modifies.join(", ")}`);
					if (parts.length > 0) sections.push(`Side effects: ${parts.join("; ")}`, "");
				}

				if (opEnrichment.discoveredResponseTime) {
					const rt = opEnrichment.discoveredResponseTime;
					sections.push(`Response time: p50=${rt.p50Ms}ms, p95=${rt.p95Ms}ms, p99=${rt.p99Ms}ms`, "");
				}

				if (opEnrichment.requiredFields?.length) {
					sections.push(`Required fields: ${opEnrichment.requiredFields.join(", ")}`, "");
				}

				if (opEnrichment.operationMetadata) {
					const meta = opEnrichment.operationMetadata;
					if (meta.prerequisites?.length) {
						sections.push("**Prerequisites:**", ...meta.prerequisites.map(p => `- ${p}`), "");
					}
					if (meta.commonErrors?.length) {
						sections.push("**Common Errors:**");
						for (const err of meta.commonErrors) {
							sections.push(`- ${err.code}: ${err.message} — ${err.resolution}`);
						}
						sections.push("");
					}
					if (meta.performanceImpact) {
						sections.push(
							`Performance: ${meta.performanceImpact.latency}, ${meta.performanceImpact.resourceUsage}`,
							"",
						);
					}
				}
			}

			const params = operation.parameters;
			if (params?.length) {
				sections.push("### Parameters", "");
				sections.push("| Name | In | Required | Type | Description |");
				sections.push("|------|-----|----------|------|-------------|");
				for (const p of params) {
					const schema = (p.schema as Record<string, unknown>) ?? {};
					sections.push(
						`| ${p.name} | ${p.in} | ${p.required ? "yes" : "no"} | ${schema.type ?? "unknown"} | ${p.description ?? ""} |`,
					);
				}
				sections.push("");
			}

			const reqBody = operation.requestBody;
			if (reqBody) {
				sections.push("### Request Body", "");
				const content = reqBody.content as Record<string, Record<string, unknown>> | undefined;
				const jsonContent = content?.["application/json"];
				if (jsonContent?.schema) {
					const rawSchema = jsonContent.schema as Record<string, unknown>;
					const schema = resolveSchemaRef(rawSchema, spec);
					const schemaName = extractSchemaName(rawSchema);
					const schemaRec = schemaName
						? domainEnrichments?.schemaEnrichments[schemaName]?.recommendedOneofVariant
						: undefined;
					sections.push(renderSchemaAsTable(schema, spec, 0, "", schemaRec));
				}
			}

			const responses = operation.responses;
			if (responses) {
				for (const [status, resp] of Object.entries(responses)) {
					if (typeof resp !== "object" || !resp) continue;
					const respContent = (resp as Record<string, unknown>).content as
						| Record<string, Record<string, unknown>>
						| undefined;
					const jsonResp = respContent?.["application/json"];
					if (jsonResp?.schema) {
						sections.push(`### Response ${status}`, "");
						const rawRespSchema = jsonResp.schema as Record<string, unknown>;
						const schema = resolveSchemaRef(rawRespSchema, spec);
						sections.push(renderSchemaAsTable(schema, spec));
					}
				}
			}

			sections.push("---", "");
		}
	}

	const minConfig = findResourceMinConfig(resource, entry, matchingPaths, domainEnrichments);
	if (minConfig) {
		sections.push(renderMinimumConfigSection(minConfig));
	}

	const validationEntry = validationData?.[resource];
	if (validationEntry) {
		sections.push("## Field Requirements", "");
		if (validationEntry.create?.length) {
			sections.push(`**Create:** ${validationEntry.create.join(", ")}`, "");
		}
		if (validationEntry.update?.length) {
			sections.push(`**Update:** ${validationEntry.update.join(", ")}`, "");
		}
		if (validationEntry.minimum_config?.length) {
			sections.push(`**Minimum config:** ${validationEntry.minimum_config.join(", ")}`, "");
		}
	}

	return sections.join("\n");
}

interface ProjectedField {
	path: string;
	descriptions: Set<string>;
	type: string;
	required: Set<string>;
	constraints: Set<string>;
	operations: Set<string>;
}

function exactFieldConstraints(prop: Record<string, unknown>): string {
	const extension = (prop["x-f5xc-constraints"] as Record<string, unknown> | undefined) ?? {};
	if (extension.constraintType === "map") return formatMapConstraints(extension as unknown as MapConstraints);
	return formatFieldConstraints({
		"x-f5xc-constraints": {
			pattern: prop.pattern ?? extension.pattern,
			minLength: prop.minLength ?? extension.minLength,
			maxLength: prop.maxLength ?? extension.maxLength,
			minimum: prop.minimum ?? extension.minimum,
			maximum: prop.maximum ?? extension.maximum,
			minItems: prop.minItems ?? extension.minItems,
			maxItems: prop.maxItems ?? extension.maxItems,
			format: prop.format ?? extension.format,
			enum: prop.enum ?? extension.enum,
			ranges: extension.ranges,
			metadata: extension.metadata,
		},
	});
}

function collectProjectedFields(
	schema: Record<string, unknown>,
	spec: OpenAPISpec,
	operation: string,
	result: Map<string, ProjectedField>,
	prefix = "",
	depth = 0,
	visited = new Set<string>(),
): void {
	if (depth > 16) return;
	const schemaName = extractSchemaName(schema);
	if (schemaName && visited.has(schemaName)) return;
	const nextVisited = new Set(visited);
	if (schemaName) nextVisited.add(schemaName);
	const resolved = resolveSchemaRef(schema, spec);
	const properties = resolved.properties as Record<string, Record<string, unknown>> | undefined;
	if (!properties) return;
	const required = new Set((resolved.required as string[] | undefined) ?? []);
	for (const [name, rawProperty] of Object.entries(properties)) {
		const property = resolveSchemaRef(rawProperty, spec);
		const fieldPath = prefix ? `${prefix}.${name}` : name;
		const type = (property.type as string | undefined) ?? (Array.isArray(property.oneOf) ? "oneOf" : "object");
		const requiredFor = property["x-f5xc-required-for"] as Record<string, boolean> | undefined;
		const requiredLabels = required.has(name)
			? ["yes"]
			: Object.entries(requiredFor ?? {})
					.filter(([, enabled]) => enabled)
					.map(([label]) => label);
		const constraints = exactFieldConstraints(property);
		const current = result.get(fieldPath) ?? {
			path: fieldPath,
			descriptions: new Set<string>(),
			type,
			required: new Set<string>(),
			constraints: new Set<string>(),
			operations: new Set<string>(),
		};
		for (const label of requiredLabels.length > 0 ? requiredLabels : ["no"]) current.required.add(label);
		if (typeof property.description === "string" && property.description.trim())
			current.descriptions.add(property.description.trim());
		if (constraints) current.constraints.add(constraints);
		current.operations.add(operation);
		result.set(fieldPath, current);

		if (type === "array" && property.items && typeof property.items === "object") {
			collectProjectedFields(
				property.items as Record<string, unknown>,
				spec,
				operation,
				result,
				`${fieldPath}[]`,
				depth + 1,
				nextVisited,
			);
		} else if (type === "object") {
			collectProjectedFields(rawProperty, spec, operation, result, fieldPath, depth + 1, nextVisited);
		} else if (Array.isArray(property.oneOf)) {
			for (const variant of property.oneOf) {
				if (variant && typeof variant === "object") {
					collectProjectedFields(
						variant as Record<string, unknown>,
						spec,
						operation,
						result,
						fieldPath,
						depth + 1,
						nextVisited,
					);
				}
			}
		}
	}
}

function renderResourceFieldProjection(
	domain: string,
	resource: string,
	requestedField: string,
	matchingPaths: Record<string, Record<string, OpenAPIPathOperation>>,
	spec: OpenAPISpec,
): string {
	const fields = new Map<string, ProjectedField>();
	for (const [pathKey, methods] of Object.entries(matchingPaths)) {
		for (const [method, operation] of Object.entries(methods)) {
			if (!operation || typeof operation !== "object") continue;
			const content = operation.requestBody?.content as Record<string, Record<string, unknown>> | undefined;
			const schema = content?.["application/json"]?.schema;
			if (!schema || typeof schema !== "object") continue;
			collectProjectedFields(schema as Record<string, unknown>, spec, `${method.toUpperCase()} ${pathKey}`, fields);
		}
	}

	const normalized = requestedField.trim().replace(/^\.+|\.+$/g, "");
	const all = [...fields.values()].sort((left, right) => left.path.localeCompare(right.path));
	const exact = all.filter(field => field.path === normalized);
	const candidates = exact.length > 0 ? exact : all.filter(field => field.path.split(".").at(-1) === normalized);
	if (candidates.length !== 1) {
		const bounded = (candidates.length > 0 ? candidates : all.filter(field => field.path.includes(normalized))).slice(
			0,
			20,
		);
		return [
			`# ${candidates.length > 1 ? "Ambiguous field" : "Field not found"}: ${requestedField}`,
			"",
			bounded.length > 0 ? "Candidate paths:" : "No matching field paths were found.",
			"",
			...bounded.map(
				field =>
					`- \`${field.path}\` — \`xcsh://api-spec/${domain}?resource=${encodeURIComponent(resource)}&field=${encodeURIComponent(field.path)}\``,
			),
			"",
		].join("\n");
	}

	const field = candidates[0];
	return [
		`# ${resource} — Field projection`,
		"",
		"| Field | Type | Required | Constraints | Relevant operations |",
		"|-------|------|----------|-------------|---------------------|",
		`| ${field.path} | ${field.type} | ${[...field.required].join(", ")} | ${[...field.constraints].join("; ") || "--"} | ${[...field.operations].join("; ")} |`,
		"",
		...field.descriptions,
		"",
	].join("\n");
}

function renderPathSpec(_domain: string, pathKey: string, spec: OpenAPISpec): string {
	const methods = spec.paths[pathKey];
	if (!methods) {
		const available = Object.keys(spec.paths).slice(0, 10);
		return [`# Path not found: ${pathKey}`, "", "Available paths:", ...available.map(p => `- \`${p}\``), ""].join(
			"\n",
		);
	}

	const sections = [`# ${pathKey}`, ""];

	for (const [method, op] of Object.entries(methods)) {
		if (typeof op !== "object" || !op) continue;
		const operation = op;
		sections.push(`## ${method.toUpperCase()}`, "");
		if (operation.summary) sections.push(String(operation.summary), "");
	}

	return sections.join("\n");
}

export function resolveSchemaRef(schema: Record<string, unknown>, spec: OpenAPISpec): Record<string, unknown> {
	let ref = schema.$ref as string | undefined;

	if (!ref && Array.isArray(schema.allOf)) {
		for (const item of schema.allOf as Record<string, unknown>[]) {
			if (typeof item === "object" && item !== null && typeof item.$ref === "string") {
				ref = item.$ref as string;
				break;
			}
		}
	}

	if (!ref) return schema;

	const match = ref.match(/^#\/components\/schemas\/(.+)$/);
	if (!match) return schema;

	const schemaName = match[1];
	const resolved = spec.components?.schemas?.[schemaName];
	if (!resolved) return schema;

	const siblings: Record<string, unknown> = {};
	for (const [key, val] of Object.entries(schema)) {
		if (key !== "$ref" && key !== "allOf") {
			siblings[key] = val;
		}
	}

	if (Object.keys(siblings).length > 0) {
		return { ...(resolved as Record<string, unknown>), ...siblings };
	}

	return resolved as Record<string, unknown>;
}

function extractSchemaName(schema: Record<string, unknown>): string | null {
	let ref = schema.$ref as string | undefined;
	if (!ref && Array.isArray(schema.allOf)) {
		for (const item of schema.allOf as Record<string, unknown>[]) {
			if (typeof item === "object" && item !== null && typeof item.$ref === "string") {
				ref = item.$ref as string;
				break;
			}
		}
	}
	if (!ref) return null;
	const match = ref.match(/^#\/components\/schemas\/(.+)$/);
	return match ? match[1] : null;
}

function formatFieldConstraints(prop: Record<string, unknown>): string {
	const c = prop["x-f5xc-constraints"] as Record<string, unknown> | undefined;
	if (!c) return "";
	if (c.constraintType === "map") return formatMapConstraints(c as unknown as MapConstraints);
	const parts: string[] = [];
	if (c.pattern) {
		const p = String(c.pattern);
		parts.push(p.length > 30 ? `pattern: \`${p.slice(0, 30)}…\`` : `pattern: \`${p}\``);
	}
	if (c.maxLength != null) parts.push(`maxLength: ${c.maxLength}`);
	if (c.minLength != null) parts.push(`minLength: ${c.minLength}`);
	if (c.minimum != null) parts.push(`min: ${c.minimum}`);
	if (c.maximum != null) parts.push(`max: ${c.maximum}`);
	if (c.minItems != null) parts.push(`minItems: ${c.minItems}`);
	if (c.maxItems != null) parts.push(`maxItems: ${c.maxItems}`);
	if (Array.isArray(c.ranges)) {
		const formatted = (c.ranges as Array<{ minimum: number; maximum: number }>)
			.map(r => (r.minimum === r.maximum ? `{${r.minimum}}` : `[${r.minimum},${r.maximum}]`))
			.join(" ∪ ");
		parts.push(`ranges: ${formatted}`);
	}
	if (c.format) parts.push(`format: ${c.format}`);
	if (Array.isArray(c.enum)) parts.push(`enum: ${(c.enum as string[]).join(", ")}`);
	const meta = c.metadata as Record<string, unknown> | undefined;
	if (meta?.note) parts.push(`note: ${String(meta.note)}`);
	return parts.join(", ");
}

function parseOneOfOptions(val: unknown): string[] {
	if (Array.isArray(val)) return val as string[];
	if (typeof val === "string") {
		try {
			const parsed = JSON.parse(val);
			if (Array.isArray(parsed)) return parsed as string[];
		} catch {}
	}
	return [String(val)];
}

function renderOneOfGroups(schema: Record<string, unknown>, recommended?: Readonly<Record<string, string>>): string {
	const groups: string[] = [];
	for (const [key, val] of Object.entries(schema)) {
		if (!key.startsWith("x-ves-oneof-field-")) continue;
		const groupName = key.slice("x-ves-oneof-field-".length);
		const options = parseOneOfOptions(val).join(" | ");
		const rec = recommended?.[groupName];
		const recStr = rec ? ` (recommended: **${rec}**)` : "";
		groups.push(`- **${groupName}**: ${options}${recStr}`);
	}
	if (groups.length === 0) return "";
	return ["**Mutually exclusive — choose one per group:**", ...groups, ""].join("\n");
}

function renderSchemaAsTable(
	schema: Record<string, unknown>,
	spec: OpenAPISpec,
	depth = 0,
	prefix = "",
	schemaRecommended?: Readonly<Record<string, string>>,
	visited = new Set<string>(),
): string {
	if (depth > SCHEMA_RENDER_MAX_DEPTH) return "";

	const schemaName = extractSchemaName(schema);
	if (schemaName && visited.has(schemaName)) return "";
	const nextVisited = new Set(visited);
	if (schemaName) nextVisited.add(schemaName);
	const resolved = resolveSchemaRef(schema, spec);
	const properties = resolved.properties as Record<string, Record<string, unknown>> | undefined;
	if (!properties) {
		const type = (resolved.type as string) ?? "object";
		const items = resolved.items;
		if (type === "array" && items && typeof items === "object" && depth < SCHEMA_RENDER_MAX_DEPTH) {
			return renderSchemaAsTable(
				items as Record<string, unknown>,
				spec,
				depth + 1,
				`${prefix}[]`,
				schemaRecommended,
				nextVisited,
			);
		}
		const variants = Array.isArray(resolved.oneOf)
			? (resolved.oneOf as unknown[]).filter(
					(variant): variant is Record<string, unknown> => typeof variant === "object" && variant !== null,
				)
			: [];
		if (variants.length > 0 && depth < SCHEMA_RENDER_MAX_DEPTH) {
			return variants
				.map((variant, index) =>
					renderSchemaAsTable(
						variant,
						spec,
						depth + 1,
						`${prefix}.oneOf[${index}]`,
						schemaRecommended,
						nextVisited,
					),
				)
				.join("");
		}
		return `Type: ${type}\n`;
	}

	const required = (resolved.required as string[]) ?? [];
	const rows: string[] = [];

	const oneOfStr = [
		renderOneOfGroups(resolved, schemaRecommended),
		formatImmutableGroups(immutableGroups(resolved, spec, prefix ? prefix.split(".") : [])),
	]
		.filter(Boolean)
		.join("\n");
	if (depth === 0) {
		if (oneOfStr) rows.push(oneOfStr);
		rows.push("| Field | Type | Required | Default | Constraints | Example | Description |");
		rows.push("|-------|------|----------|---------|-------------|---------|-------------|");
	}

	for (const [name, prop] of Object.entries(properties)) {
		const fieldProp = resolveSchemaRef(prop, spec);
		const fieldName = prefix ? `${prefix}.${name}` : name;
		const type = (fieldProp.type as string) ?? (Array.isArray(fieldProp.oneOf) ? "oneOf" : "object");
		const desc = (fieldProp.description as string) ?? "";
		const isRequired = required.includes(name) ? "yes" : "no";
		const constraints = formatFieldConstraints(fieldProp);
		const rawExample = (fieldProp["x-ves-example"] as string) ?? (fieldProp["x-f5xc-example"] as string) ?? "";
		const example = rawExample.length > 40 ? `${rawExample.slice(0, 37)}…` : rawExample;

		const serverDefault = fieldProp["x-f5xc-server-default"];
		const recommendedValue = fieldProp["x-f5xc-recommended-value"];
		let defaultCol = "";
		if (serverDefault != null) defaultCol = `${serverDefault} (server)`;
		else if (recommendedValue != null) defaultCol = `${recommendedValue} (rec)`;

		const reqFor = fieldProp["x-f5xc-required-for"] as Record<string, boolean> | undefined;
		let reqStr = isRequired;
		if (reqFor) {
			const ops = Object.entries(reqFor)
				.filter(([, v]) => v)
				.map(([k]) => k);
			if (ops.length > 0) reqStr = ops.join(", ");
		}

		rows.push(`| ${fieldName} | ${type} | ${reqStr} | ${defaultCol} | ${constraints} | ${example} | ${desc} |`);

		const conflictsWith = fieldProp["x-f5xc-conflicts-with"] as string[] | undefined;
		if (conflictsWith?.length) {
			rows.push(`| └─ ${fieldName} | | **conflicts with** ${conflictsWith.join(", ")} | | | | |`);
		}

		const requires = fieldProp["x-f5xc-requires"] as
			| Array<{ field: string; required?: boolean; reason?: string; min_items?: number }>
			| undefined;
		if (requires?.length) {
			for (const dep of requires) {
				const note = dep.min_items != null ? ` (min: ${dep.min_items})` : "";
				rows.push(`| └─ ${fieldName} | | **requires** ${dep.field}${note} | | ${dep.reason ?? ""} | | |`);
			}
		}

		const nestedSources: Array<{ source: Record<string, unknown>; prefix: string }> = [];
		if (type === "array" && fieldProp.items && typeof fieldProp.items === "object") {
			nestedSources.push({ source: fieldProp.items as Record<string, unknown>, prefix: `${fieldName}[]` });
		} else if (Array.isArray(fieldProp.oneOf)) {
			for (const [index, variant] of fieldProp.oneOf.entries()) {
				if (typeof variant === "object" && variant !== null) {
					nestedSources.push({
						source: variant as Record<string, unknown>,
						prefix: `${fieldName}.oneOf[${index}]`,
					});
				}
			}
		} else if (type === "object") {
			nestedSources.push({ source: prop, prefix: fieldName });
		}

		for (const { source, prefix: nestedPrefix } of nestedSources) {
			const nestedResolved = resolveSchemaRef(source, spec);
			if (
				depth >= SCHEMA_RENDER_MAX_DEPTH ||
				(!nestedResolved.properties && nestedResolved.type !== "array" && !Array.isArray(nestedResolved.oneOf))
			) {
				continue;
			}
			const nestedOneOf = renderOneOfGroups(nestedResolved, schemaRecommended);
			if (nestedOneOf) rows.push("", nestedOneOf);
			const nested = renderSchemaAsTable(source, spec, depth + 1, nestedPrefix, schemaRecommended, nextVisited);
			const nestedLines = nested.split("\n").filter(line => line.startsWith("|") && !line.startsWith("| Field"));
			rows.push(...nestedLines);
		}
	}

	rows.push("");
	return rows.join("\n");
}

function renderWorkflowIndex(index: ApiSpecIndex): string {
	const workflows = index.guidedWorkflows?.workflows ?? [];
	if (workflows.length === 0) {
		return "# Guided Workflows\n\nNo workflows available.\n";
	}

	const rows = workflows.map(w => `| ${w.id} | ${w.name} | ${w.domain} | ${w.complexity} | ${w.steps.length} |`);

	return [
		"# Guided API Workflows",
		"",
		`${workflows.length} step-by-step workflows. Read \`xcsh://api-spec/workflows/{id}\` for details.`,
		"",
		"| ID | Name | Domain | Complexity | Steps |",
		"|----|------|--------|------------|-------|",
		...rows,
		"",
	].join("\n");
}

function renderWorkflowDetail(id: string, index: ApiSpecIndex): string {
	const workflow = index.guidedWorkflows?.workflows.find(w => w.id === id);
	if (!workflow) {
		const available = index.guidedWorkflows?.workflows.map(w => `- \`${w.id}\` — ${w.name}`) ?? [];
		return [`# Workflow not found: ${id}`, "", "Available workflows:", ...available, ""].join("\n");
	}

	const sections: string[] = [
		`# ${workflow.name}`,
		"",
		`Complexity: ${workflow.complexity} | Domain: ${workflow.domain} | Steps: ${workflow.steps.length}`,
	];

	if (workflow.prerequisites.length > 0) {
		sections.push("", "**Prerequisites:**", ...workflow.prerequisites.map(p => `- ${p}`));
	}

	for (const step of workflow.steps) {
		sections.push("", `## Step ${step.order}: ${step.name}`, "");
		sections.push(step.description);
		if (step.resource) sections.push(`Resource: \`${step.resource}\``);
		if (step.required_fields?.length) sections.push(`Required fields: ${step.required_fields.join(", ")}`);
		if (step.depends_on?.length) sections.push(`Depends on: step ${step.depends_on.join(", step ")}`);
		if (step.tips?.length) sections.push("", "**Tips:**", ...step.tips.map(t => `- ${t}`));
		if (step.verification?.length) sections.push("", "**Verify:**", ...step.verification.map(v => `- ${v}`));
	}

	sections.push("");
	return sections.join("\n");
}

function renderErrorIndex(index: ApiSpecIndex): string {
	const er = index.errorResolution;
	if (!er) {
		return "# Error Resolution\n\nNo error resolution data available.\n";
	}

	const httpRows = Object.entries(er.http_errors).map(([code, e]) => `| HTTP | ${code} | ${e.name} |`);
	const resourceRows = Object.keys(er.resource_errors).map(r => `| Resource | ${r} | ${r} errors |`);

	return [
		"# API Error Resolution",
		"",
		"Read `xcsh://api-spec/errors/{code}` for HTTP errors or `xcsh://api-spec/errors/{resource}` for resource-specific errors.",
		"",
		"| Type | Code/Resource | Name |",
		"|------|---------------|------|",
		...httpRows,
		...resourceRows,
		"",
	].join("\n");
}

function renderErrorDetail(key: string, index: ApiSpecIndex): string {
	const er = index.errorResolution;
	if (!er) return `# Error: ${key}\n\nNo error resolution data available.\n`;

	const httpError = er.http_errors[key];
	if (httpError) {
		const sections: string[] = [
			`# HTTP ${httpError.code} — ${httpError.name}`,
			"",
			httpError.description,
			"",
			"## Common Causes",
			...httpError.common_causes.map(c => `- ${c}`),
			"",
			"## Diagnostic Steps",
		];
		for (const ds of httpError.diagnostic_steps) {
			sections.push(`${ds.step}. **${ds.action}** — ${ds.description}`);
			if (ds.command) sections.push(`   \`${ds.command.replace(LEGACY_WHOAMI_PATH, WHOAMI_PATH)}\``);
		}
		sections.push("", "## Prevention", ...httpError.prevention.map(p => `- ${p}`));
		if (httpError.related_errors?.length) {
			sections.push("", `Related errors: ${httpError.related_errors.join(", ")}`);
		}
		sections.push("");
		return sections.join("\n");
	}

	const resourceErrors = er.resource_errors[key];
	if (resourceErrors) {
		const rows = resourceErrors.map(e => `| ${e.error_code} | ${e.pattern} | ${e.resolution} |`);
		return [
			`# ${key} — Common Errors`,
			"",
			"| Error Code | Pattern | Resolution |",
			"|------------|---------|------------|",
			...rows,
			"",
		].join("\n");
	}

	return [
		`# Error not found: ${key}`,
		"",
		"Use `xcsh://api-spec/errors/` to see available error codes and resources.",
		"",
	].join("\n");
}

function renderGlossary(index: ApiSpecIndex): string {
	const ac = index.acronyms;
	if (!ac) return "# API Glossary\n\nNo glossary data available.\n";

	const sections = ["# API Glossary", ""];
	for (const cat of ac.categories) {
		const items = ac.acronyms.filter(a => a.category === cat);
		if (items.length === 0) continue;
		sections.push(`## ${cat}`, "");
		sections.push("| Acronym | Expansion |");
		sections.push("|---------|-----------|");
		for (const a of items) {
			sections.push(`| ${a.acronym} | ${a.expansion} |`);
		}
		sections.push("");
	}

	return sections.join("\n");
}

function renderValidationIndex(validationData?: Readonly<Record<string, ApiSpecValidationResourceEntry>>): string {
	if (!validationData || Object.keys(validationData).length === 0) {
		return "# API Field Requirements\n\nNo validation data available.\n";
	}

	const rows = Object.entries(validationData)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, entry]) => {
			const createFields = entry.create?.join(", ") ?? "—";
			const updateFields = entry.update?.join(", ") ?? "—";
			const minFields = entry.minimum_config?.join(", ") ?? "—";
			return `| ${name} | ${createFields} | ${updateFields} | ${minFields} |`;
		});

	return [
		"# API Field Requirements",
		"",
		`${Object.keys(validationData).length} resources. Read \`xcsh://api-spec/validation/{resource}\` for details.`,
		"",
		"| Resource | Create Fields | Update Fields | Minimum Config Fields |",
		"|----------|--------------|---------------|----------------------|",
		...rows,
		"",
	].join("\n");
}

function renderValidationDetail(
	resource: string,
	validationData?: Readonly<Record<string, ApiSpecValidationResourceEntry>>,
): string {
	if (!validationData || Object.keys(validationData).length === 0) {
		return `# ${resource} — Field Requirements\n\nNo validation data available.\n`;
	}

	const entry = validationData[resource];
	if (!entry) {
		const available = Object.keys(validationData).sort().slice(0, 20);
		return [
			`# Resource not found: ${resource}`,
			"",
			"Available resources:",
			...available.map(r => `- \`${r}\``),
			"",
			"Use `xcsh://api-spec/validation/{resource}` with one of the above.",
			"",
		].join("\n");
	}

	const sections = [`# ${resource} — Field Requirements`, ""];

	if (entry.create?.length) {
		sections.push("## Create (full)", "", ...entry.create.map(f => `- ${f}`), "");
	}

	if (entry.update?.length) {
		sections.push("## Update", "", ...entry.update.map(f => `- ${f}`), "");
	}

	if (entry.minimum_config?.length) {
		sections.push("## Minimum Configuration", "", ...entry.minimum_config.map(f => `- ${f}`), "");
	}

	return sections.join("\n");
}

function renderUnknownDomain(requested: string, index: ApiSpecIndex): string {
	const suggestions = index.domains
		.filter(d => d.domain.includes(requested) || requested.includes(d.domain.slice(0, 3)))
		.slice(0, 5);

	const sections = [`# Domain not found: ${requested}`, ""];

	if (suggestions.length > 0) {
		sections.push("Did you mean:", ...suggestions.map(d => `- \`${d.domain}\` — ${d.descriptionShort}`), "");
	}

	sections.push("Available domains:", ...index.domains.map(d => `- \`${d.domain}\` — ${d.descriptionShort}`), "");

	return sections.join("\n");
}

function renderUnknownResource(requested: string, entry: ApiSpecDomainEntry, spec: OpenAPISpec): string {
	const groups = getCachedGroups(spec);
	const schemaNames = [...groups.keys()].sort();

	return [
		`# Resource not found: ${requested}`,
		"",
		`Available resources in ${entry.domain} (from API operations):`,
		...schemaNames.map(s => `- \`${s}\``),
		"",
		`Use \`xcsh://api-spec/${entry.domain}?resource={name}\` with one of the above.`,
		"",
	].join("\n");
}
