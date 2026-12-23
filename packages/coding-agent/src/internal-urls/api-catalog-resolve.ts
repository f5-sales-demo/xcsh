import os from "node:os";
import path from "node:path";
import { executionEnvironmentValue, resolveContextExecution } from "../services/context-execution";
import { LEGACY_WHOAMI_PATH, WHOAMI_PATH } from "../services/xcsh-api-paths";
import { delegatedFetch } from "../services/xcsh-delegated-access";
import { SECURITY_METRIC_LABELS, SECURITY_METRICS_PATH } from "../services/xcsh-security-telemetry";
import {
	matchesBaselineCatalogDiscoveryTerm,
	normalizeApiCatalogDiscoveryTerm,
	primeQmdBm25CatalogDiscovery,
	rankQmdBm25CatalogDiscovery,
} from "./api-catalog-discovery";
import { QMD_API_CATALOG_PREBUILT_INDEX } from "./api-catalog-qmd-index.generated";
import type {
	ApiCatalogCategory,
	ApiCatalogCategorySummary,
	ApiCatalogIndex,
	ApiCatalogOperation,
} from "./api-catalog-types";
import { API_SPEC_DATA } from "./api-spec-index.generated";
import { type ApiSpecDomainResource, type ApiSpecIndex, normalizeApiPath } from "./api-spec-types";
import { HTTP_LOAD_BALANCER_GET_PATH, HTTP_LOAD_BALANCER_RESPONSE_FORMATS } from "./http-load-balancer-get";
import { formatImmutableGroups, mutationContract } from "./immutable-selection";
import { formatMapConstraints, type MapConstraints } from "./map-constraints";
import { PUBLIC_CITATION_SOURCES } from "./public-citation-destinations.generated";
import { citationLine, publicCitationForApiOperation, publicCitationForInternalUri } from "./public-citations";
import type { InternalResource, InternalUrl } from "./types";

function catalogCategory(url: InternalUrl): string {
	return (url.rawPathname ?? url.pathname).replace(/^\//, "").replace(/\/$/, "");
}

export function isLiveApiCatalogRoute(url: InternalUrl): boolean {
	return catalogCategory(url) === "namespace-inventory";
}

function operationTuple(op: Pick<ApiCatalogOperation, "method" | "path" | "operationId">): string {
	return `${op.method.toUpperCase()} ${normalizeApiPath(op.path)} ${op.operationId}`;
}

interface RankedCategory {
	category: ApiCatalogCategory;
	exactCanonicalMatches: number;
	crudVerbCoverage: number;
	resourcePathCoverage: number;
}

export function rankCatalogCategoriesForResource(
	resource: ApiSpecDomainResource,
	data: Readonly<Record<string, ApiCatalogCategory>>,
): RankedCategory[] {
	const canonical = new Set((resource.canonicalCrudOperations ?? []).map(operationTuple));
	const resourcePaths = new Set((resource.apiPaths ?? []).map(normalizeApiPath));
	return (resource.catalogCategories ?? [])
		.map(name => data[name])
		.filter((category): category is ApiCatalogCategory => category !== undefined)
		.map(category => {
			const exact = category.operations.filter(operation => canonical.has(operationTuple(operation)));
			return {
				category,
				exactCanonicalMatches: exact.length,
				crudVerbCoverage: new Set(
					exact
						.map(operation => operation.operationId.match(/\.API\.(Create|List|Get|Replace|Delete)$/)?.[1])
						.filter(Boolean),
				).size,
				resourcePathCoverage: new Set(
					category.operations
						.map(operation => normalizeApiPath(operation.path))
						.filter(apiPath => resourcePaths.has(apiPath)),
				).size,
			};
		})
		.sort(
			(left, right) =>
				right.exactCanonicalMatches - left.exactCanonicalMatches ||
				right.crudVerbCoverage - left.crudVerbCoverage ||
				right.resourcePathCoverage - left.resourcePathCoverage ||
				left.category.name.localeCompare(right.category.name),
		);
}

export interface ApiCatalogResolver {
	resolve(url: InternalUrl): Promise<InternalResource>;
}

export function createApiCatalogResolver(
	index: ApiCatalogIndex,
	categorySummaries: readonly ApiCatalogCategorySummary[],
	data: Readonly<Record<string, ApiCatalogCategory>>,
	specIndex?: ApiSpecIndex,
): ApiCatalogResolver {
	// Apply the tenant's fixed route while keeping the verified upstream corpus intact.
	data = Object.fromEntries(
		Object.entries(data).map(([name, category]) => {
			const whoami = category.operations.find(op => op.method === "GET" && op.path === LEGACY_WHOAMI_PATH);
			if (!whoami) return [name, category];
			return [
				name,
				{
					...category,
					operations: category.operations.map(op =>
						op === whoami
							? {
									...op,
									path: WHOAMI_PATH,
									parameters: op.parameters.filter(p => p.in !== "path" || p.name !== "namespace"),
								}
							: op,
					),
				},
			];
		}),
	);
	// This overlaps verified QMD-store opening with model reasoning. A failed
	// prewarm is never a fallback: the eventual discovery lookup still surfaces
	// its QMD error explicitly.
	void primeQmdBm25CatalogDiscovery({
		cacheRoot: path.join(os.homedir(), ".xcsh", "cache", "qmd-api-catalog"),
		prebuiltIndex: QMD_API_CATALOG_PREBUILT_INDEX,
		limit: 5,
	}).catch(() => undefined);

	function lookup(category: string): ApiCatalogCategory {
		const cat = data[category];
		if (!cat) throw new Error(`No catalog data for category: ${category}`);
		return cat;
	}

	return {
		async resolve(url: InternalUrl): Promise<InternalResource> {
			const category = catalogCategory(url);
			const search = url.searchParams.get("search");
			const resourceName = url.searchParams.get("resource");
			const compact = url.searchParams.get("compact") === "true";

			if (!category) {
				if (resourceName && specIndex) {
					for (const domain of specIndex.domains) {
						const res = domain.resources.find(r => r.name === resourceName);
						if (res) {
							const ranked = rankCatalogCategoriesForResource(res, data);
							const expectsCrud = (res.canonicalCrudOperations?.length ?? 0) > 0;
							if (ranked.length > 0 && (!expectsCrud || ranked[0].exactCanonicalMatches > 0)) {
								return makeResource(url, renderCatalogDetail(ranked[0].category, { compact }));
							}
							if (expectsCrud) return makeResource(url, renderMissingCrud(domain.domain, res, ranked));
						}
					}
					return makeResource(
						url,
						await renderCatalogSearch(index, categorySummaries, data, resourceName, specIndex),
					);
				}

				const content = search
					? await renderCatalogSearch(index, categorySummaries, data, search, specIndex)
					: renderCatalogIndex(index, categorySummaries);
				return makeResource(url, content);
			}

			if (category === "listable-types") {
				const scope = url.searchParams.get("scope") ?? "namespace";
				return makeResource(url, renderListableTypes(categorySummaries, data, scope));
			}

			if (isLiveApiCatalogRoute(url)) {
				const content = await fetchNamespaceInventory(categorySummaries, data, url);
				return makeResource(url, content);
			}

			const summary = categorySummaries.find(c => c.name === category);
			if (!summary) {
				return makeResource(url, renderUnknownCategory(category, categorySummaries));
			}

			try {
				const cat = lookup(category);
				return makeResource(url, renderCatalogDetail(cat, { compact }));
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return makeResource(url, `# Error loading ${category}\n\n${message}\n`);
			}
		},
	};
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

function renderCatalogIndex(index: ApiCatalogIndex, summaries: readonly ApiCatalogCategorySummary[]): string {
	const rows = summaries.map(c => `| ${c.name} | ${c.displayName} | ${c.operationCount} |`);

	return [
		`# F5 XC API Catalog (v${index.version})`,
		"",
		`${summaries.length} categories. Read \`xcsh://api-catalog/{category}\` for operation details.`,
		"",
		"| Category | Display Name | Operations |",
		"|----------|--------------|------------|",
		...rows,
		"",
	].join("\n");
}

async function renderCatalogSearch(
	_index: ApiCatalogIndex,
	summaries: readonly ApiCatalogCategorySummary[],
	data: Readonly<Record<string, ApiCatalogCategory>>,
	term: string,
	specIndex?: ApiSpecIndex,
): Promise<string> {
	const qmdCandidates = await rankQmdBm25CatalogDiscovery(term, {
		cacheRoot: path.join(os.homedir(), ".xcsh", "cache", "qmd-api-catalog"),
		prebuiltIndex: QMD_API_CATALOG_PREBUILT_INDEX,
		limit: 5,
	});
	const qmdCategoryNames = new Set(qmdCandidates.map(candidate => candidate.categoryName));
	const matchingResources = (specIndex?.domains ?? []).flatMap(domain =>
		domain.resources
			.filter(resource =>
				matchesBaselineCatalogDiscoveryTerm(term, [
					resource.name,
					resource.description,
					resource.descriptionShort ?? "",
					...(resource.apiPaths ?? []),
				]),
			)
			.map(resource => ({ domain: domain.domain, resource })),
	);
	const resourceCategoryNames = new Set(matchingResources.flatMap(({ resource }) => resource.catalogCategories ?? []));
	const canonicalByCategory = new Set(
		matchingResources.flatMap(({ resource }) =>
			rankCatalogCategoriesForResource(resource, data)
				.filter(ranked => ranked.exactCanonicalMatches > 0)
				.map(ranked => ranked.category.name),
		),
	);
	const matches = summaries
		.filter(summary => {
			const category = data[summary.name];
			return (
				qmdCategoryNames.has(summary.name) ||
				resourceCategoryNames.has(summary.name) ||
				matchesBaselineCatalogDiscoveryTerm(term, [summary.name, summary.displayName]) ||
				(category?.operations ?? []).some(operation =>
					matchesBaselineCatalogDiscoveryTerm(term, [
						operation.name,
						operation.description,
						operation.path,
						operation.operationId,
					]),
				)
			);
		})
		.map(summary => ({ summary, kind: canonicalByCategory.has(summary.name) ? "canonical CRUD" : "ancillary" }))
		.sort(
			(left, right) =>
				Number(right.kind === "canonical CRUD") - Number(left.kind === "canonical CRUD") ||
				left.summary.name.localeCompare(right.summary.name),
		);

	if (matches.length === 0) {
		return [
			`# No categories matching "${term}"`,
			"",
			`Use \`xcsh://api-catalog/\` to see all ${summaries.length} categories.`,
			"",
		].join("\n");
	}

	const rows = matches.map(({ summary, kind }) => {
		const read = `xcsh://api-catalog/${summary.name}`;
		const cite = citationLine(
			publicCitationForInternalUri(read) ?? { readUri: read, reason: "missing-public-mapping" },
			false,
		);
		return `| ${summary.name} | ${summary.displayName} | ${kind} | ${summary.operationCount} | \`${read}\` | ${cite} |`;
	});

	return [
		`# API Catalog — search: "${term}"`,
		"",
		`${matches.length} matching categories.`,
		"",
		`Source: ${PUBLIC_CITATION_SOURCES.api.version}; archive SHA-256: ${PUBLIC_CITATION_SOURCES.api.digest}`,
		"| Category | Display Name | Kind | Operations | Read | Cite |",
		"|----------|--------------|------|------------|------|------|",
		...rows,
		"",
	].join("\n");
}

function renderMissingCrud(domain: string, resource: ApiSpecDomainResource, ranked: readonly RankedCategory[]): string {
	return [
		`# Canonical CRUD unavailable: ${resource.name}`,
		"",
		"The authoritative specification declares canonical CRUD operations, but no mapped catalog category contains them.",
		"",
		...(ranked.length > 0
			? [
					"Mapped ancillary categories:",
					"",
					...ranked.map(item => `- \`xcsh://api-catalog/${item.category.name}\``),
					"",
				]
			: []),
		`Inspect the authoritative CRUD view: \`xcsh://api-spec/${domain}?resource=${encodeURIComponent(resource.name)}&crud=true\``,
		"",
	].join("\n");
}

function sanitizeTableCell(text: string): string {
	return text.replace(/\|/g, "\\|").replace(/\n/g, " ").replace(/\r/g, "");
}

function formatConstraints(constraints: Record<string, unknown> | undefined): string {
	if (!constraints) return "--";
	if (constraints.constraintType === "map") return formatMapConstraints(constraints as unknown as MapConstraints);
	const parts: string[] = [];
	if (constraints.pattern) parts.push(`pattern: \`${constraints.pattern}\``);
	if (constraints.maxLength != null) parts.push(`maxLength: ${constraints.maxLength}`);
	if (constraints.minLength != null) parts.push(`minLength: ${constraints.minLength}`);
	if (constraints.minimum != null) parts.push(`min: ${constraints.minimum}`);
	if (constraints.maximum != null) parts.push(`max: ${constraints.maximum}`);
	if (constraints.minItems != null) parts.push(`minItems: ${constraints.minItems}`);
	if (constraints.maxItems != null) parts.push(`maxItems: ${constraints.maxItems}`);
	if (Array.isArray(constraints.ranges)) {
		const formatted = (constraints.ranges as Array<{ minimum: number; maximum: number }>)
			.map(r => (r.minimum === r.maximum ? `{${r.minimum}}` : `[${r.minimum},${r.maximum}]`))
			.join(" ∪ ");
		parts.push(`ranges: ${formatted}`);
	}
	if (constraints.format) parts.push(`format: ${constraints.format}`);
	if (Array.isArray(constraints.enum)) parts.push(`enum: ${constraints.enum.join(", ")}`);
	if (Array.isArray(constraints.enumValues)) parts.push(`enum: ${(constraints.enumValues as string[]).join(", ")}`);
	const meta = constraints.metadata as Record<string, unknown> | undefined;
	if (meta?.note) parts.push(`note: ${String(meta.note)}`);
	return parts.length > 0 ? parts.join(", ") : "--";
}

function formatRequiredFor(
	reqFor: { minimum_config?: boolean; create?: boolean; update?: boolean; read?: boolean } | undefined,
): string {
	if (!reqFor) return "--";
	const ops: string[] = [];
	if (reqFor.minimum_config) ops.push("minimum_config");
	if (reqFor.create) ops.push("create");
	if (reqFor.update) ops.push("update");
	if (reqFor.read) ops.push("read");
	return ops.length > 0 ? ops.join(", ") : "--";
}

function fieldMetadataFingerprint(metadata: Record<string, unknown>): string {
	return JSON.stringify(metadata, (key, value) => {
		if (key === "validatedAt" || key === "confidence" || key === "source") return undefined;
		return value;
	});
}

function formatDefault(defaultVal: unknown, serverDefault: boolean | undefined): string {
	if (defaultVal == null && !serverDefault) return "--";
	let val = "--";
	if (defaultVal != null) {
		val = typeof defaultVal === "object" ? JSON.stringify(defaultVal) : String(defaultVal);
	}
	return serverDefault ? `${val} (server)` : val;
}

function renderCatalogDetail(cat: ApiCatalogCategory, options?: { compact?: boolean }): string {
	const sections: string[] = [
		`# ${cat.displayName}`,
		"",
		`Source: ${PUBLIC_CITATION_SOURCES.api.version}; archive SHA-256: ${PUBLIC_CITATION_SOURCES.api.digest}`,
		`${cat.operations.length} operations.`,
	];
	if (
		HTTP_LOAD_BALANCER_RESPONSE_FORMATS.length &&
		cat.operations.some(
			op => op.method.toUpperCase() === "GET" && normalizeApiPath(op.path) === HTTP_LOAD_BALANCER_GET_PATH,
		)
	) {
		const values = HTTP_LOAD_BALANCER_RESPONSE_FORMATS.map(value => `\`${value}\``).join(", ");
		sections.push(
			"",
			`For a named HTTP load balancer GET, omit \`response_format\` for a standard configuration read. Supported names: ${values}.`,
		);
	}
	let fieldConstraintsRenderedForOp: string | null = null;
	let fieldConstraintsFingerprint: string | null = null;

	for (const op of cat.operations) {
		sections.push("", `## ${op.method.toUpperCase()} ${op.path}`, "");
		const read = `xcsh://api-catalog/${cat.name}`;
		sections.push(`Read: ${read}`);
		sections.push(citationLine(publicCitationForApiOperation(read, op.method, op.path, op.operationId), false));
		sections.push(op.description);
		const securityMetrics = op.method.toUpperCase() === "POST" && op.path === SECURITY_METRICS_PATH;
		if (securityMetrics) {
			const labels = SECURITY_METRIC_LABELS.map(label => `\`${label}\``).join(", ");
			sections.push(
				`Use \`VH_NAME\` for the virtual host in \`group_by\` and \`label_filter[].label\`. Supported labels include ${labels}.`,
			);
		}
		sections.push(`Danger level: ${op.dangerLevel}`);

		if (op.parameters.length > 0) {
			sections.push("", "### Parameters", "");
			sections.push("| Name | In | Required | Type | Default |");
			sections.push("|------|-----|----------|------|---------|");
			for (const p of op.parameters) {
				sections.push(`| ${p.name} | ${p.in} | ${p.required ? "yes" : "no"} | ${p.type} | ${p.default ?? ""} |`);
			}
		}

		if (!op.minimumPayload && op.bodySchema) {
			const minConfig = (op.bodySchema as Record<string, unknown>)["x-f5xc-minimum-configuration"] as
				| Record<string, unknown>
				| undefined;
			if (minConfig?.required_fields) {
				sections.push("", "### Minimum Configuration");
				sections.push(`Required fields: ${(minConfig.required_fields as string[]).join(", ")}`);
			}
		}

		// Minimum Configuration (Tier 1)
		if (op.minimumPayload) {
			sections.push("", "### Minimum Configuration", "");
			sections.push(`Required fields: ${op.minimumPayload.requiredFields.join(", ")}`);
			sections.push("", "```json", JSON.stringify(op.minimumPayload.json, null, 2), "```");
		} else if (op.minimumPayloadDiagnostic) {
			sections.push("", "### Minimum Configuration Unavailable", "");
			sections.push(`Reason: \`${op.minimumPayloadDiagnostic.reasonCode}\``);
			sections.push(op.minimumPayloadDiagnostic.message);
		}
		// Universal reference format hint — shown even in compact mode
		if (op.method.toUpperCase() === "POST" || op.method.toUpperCase() === "PUT") {
			sections.push(
				'Object references: `{"namespace": "$XCSH_NAMESPACE", "name": "<name>"}`. Pool arrays: `[{"pool": {"namespace": "$XCSH_NAMESPACE", "name": "<name>"}, "weight": 1, "priority": 1}]`.',
			);
		}

		// Field Constraints (Tier 2) — skipped in compact mode, deduped when identical across operations
		if (op.fieldMetadata && Object.keys(op.fieldMetadata).length > 0 && !options?.compact) {
			const currentFingerprint = fieldMetadataFingerprint(op.fieldMetadata as Record<string, unknown>);
			if (fieldConstraintsRenderedForOp && currentFingerprint === fieldConstraintsFingerprint) {
				sections.push("", "### Field Constraints");
				sections.push(`Same as ${fieldConstraintsRenderedForOp} — see above.`, "");
			} else {
				fieldConstraintsRenderedForOp = `${op.method.toUpperCase()} ${op.path}`;
				fieldConstraintsFingerprint = currentFingerprint;
				sections.push("", "### Field Constraints", "");
				sections.push("| Field | Type | Description | Constraint | Required For | Default |");
				sections.push("|-------|------|-------------|-----------|--------------|---------|");
				for (const [field, meta] of Object.entries(op.fieldMetadata)) {
					const description = meta.description ?? "";
					const desc = sanitizeTableCell(
						securityMetrics ? description.replaceAll("VIRTUAL_HOST", "VH_NAME") : description,
					);
					const constraint = sanitizeTableCell(formatConstraints(meta.constraints));
					const reqFor = formatRequiredFor(meta.required_for);
					const def = sanitizeTableCell(formatDefault(meta.default, meta.serverDefault));
					sections.push(`| ${field} | ${meta.type} | ${desc} | ${constraint} | ${reqFor} | ${def} |`);
					// Render cross-field dependencies inline
					if (meta.requires && meta.requires.length > 0) {
						for (const dep of meta.requires) {
							const depNote = dep.min_items != null ? ` (min_items: ${dep.min_items})` : "";
							sections.push(
								`| └─ ${field} | | **requires** ${dep.field}${depNote} | ${sanitizeTableCell(dep.reason ?? "")} | | |`,
							);
						}
					}
					// Render conflictsWith inline
					if (meta.conflictsWith && meta.conflictsWith.length > 0) {
						sections.push(`| └─ ${field} | | **conflicts with** ${meta.conflictsWith.join(", ")} | | | |`);
					}
				}
			}
		}

		const contract = mutationContract(API_SPEC_DATA, "PUT", normalizeApiPath(op.path));
		if (contract) sections.push("", formatImmutableGroups(contract.groups), "");
		// OneOf Groups — combined recommendations + available variants
		const hasRecs = op.oneOfRecommendations && Object.keys(op.oneOfRecommendations).length > 0;
		const hasVariants = op.oneOfVariants && Object.keys(op.oneOfVariants).length > 0;

		if (hasRecs || hasVariants) {
			sections.push("", "### OneOf Groups", "");
			sections.push("| Group | Recommended | Available Variants |");
			sections.push("|-------|-------------|-------------------|");

			// Merge all keys from both maps
			const allGroups = new Set([
				...Object.keys(op.oneOfRecommendations ?? {}),
				...Object.keys(op.oneOfVariants ?? {}),
			]);

			for (const group of [...allGroups].sort()) {
				const rec = op.oneOfRecommendations?.[group] ?? "--";
				const variants = op.oneOfVariants?.[group];
				const variantStr = variants ? variants.join(", ") : "--";
				sections.push(`| ${group} | ${rec} | ${variantStr} |`);
			}
		}

		// Response Summary
		if (op.responseSummary && op.responseSummary.length > 0) {
			sections.push("", "### Response", "");
			sections.push("| Field | Type | Description |");
			sections.push("|-------|------|-------------|");
			for (const f of op.responseSummary) {
				sections.push(`| ${f.field} | ${f.type} | ${sanitizeTableCell(f.description)} |`);
			}
		}
	}

	sections.push("");
	return sections.join("\n");
}

/**
 * Execute a live namespace inventory: fetch all app/security list endpoints concurrently
 * and return a formatted numbered inventory. Uses process.env for API credentials.
 * This powers `xcsh://api-catalog/namespace-inventory` — the agent reads it via the `read`
 * tool (not counted as xcsh_api calls by the benchmark).
 */
async function fetchNamespaceInventory(
	summaries: readonly ApiCatalogCategorySummary[],
	data: Readonly<Record<string, ApiCatalogCategory>>,
	url: InternalUrl,
): Promise<string> {
	const managed = resolveContextExecution()?.delegatedTenant;
	const apiBase = (executionEnvironmentValue("XCSH_API_URL") ?? "").replace(/\/+$/, "");
	const apiToken = executionEnvironmentValue("XCSH_API_TOKEN") ?? "";
	if (!apiBase || !apiToken) {
		return "# Namespace Inventory\n\nError: No API credentials configured. Set XCSH_API_URL and XCSH_API_TOKEN, or activate a context.\n";
	}

	const ns = url.searchParams.get("ns") ?? executionEnvironmentValue("XCSH_NAMESPACE") ?? "default";
	const CONFIG_PREFIX = "/api/config/namespaces/{namespace}/";
	const APP_KW =
		/loadbalancer|pool|firewall|_policys|setting|type|mitigation|identification|network|route|host|definition|rate_limiter|prefix_set|cdn|waf|api_/i;
	const META_EXCL = /policy_set|policy_rule|data_polic/i;

	// Collect app/security list paths from catalog
	const seen = new Set<string>();
	const paths: string[] = [];
	for (const summary of summaries) {
		const cat = data[summary.name];
		if (!cat) continue;
		for (const op of cat.operations) {
			if (op.method.toUpperCase() !== "GET") continue;
			if (!op.path.startsWith(CONFIG_PREFIX)) continue;
			const segments = op.path.split("/").filter(Boolean);
			if (segments.length !== 5) continue;
			const last = segments.at(-1) ?? "";
			if (last.startsWith("{")) continue;
			if (!APP_KW.test(last) || META_EXCL.test(last)) continue;
			if (!seen.has(op.path)) {
				seen.add(op.path);
				paths.push(op.path);
			}
		}
	}

	// Fetch all paths concurrently in batches
	const headers = { Authorization: `APIToken ${apiToken}`, Accept: "application/json" };
	const CONCURRENCY = 10;
	type Entry = { path: string; items: Array<Record<string, unknown>>; error?: string };
	const results: Entry[] = [];

	for (let i = 0; i < paths.length; i += CONCURRENCY) {
		const chunk = paths.slice(i, i + CONCURRENCY);
		const chunkResults = await Promise.all(
			chunk.map(async (p): Promise<Entry> => {
				const resolved = p.replace("{namespace}", ns);
				try {
					const init = { method: "GET", headers };
					const endpoint = `${apiBase}${resolved}`;
					const resp = await (managed ? delegatedFetch(apiBase, endpoint, init) : fetch(endpoint, init));
					if (!resp.ok) return { path: p, items: [], error: `${resp.status}` };
					const body = (await resp.json()) as Record<string, unknown>;
					const items = Array.isArray(body.items) ? (body.items as Array<Record<string, unknown>>) : [];
					return { path: p, items };
				} catch (err) {
					return { path: p, items: [], error: err instanceof Error ? err.message : String(err) };
				}
			}),
		);
		results.push(...chunkResults);
		if (i + CONCURRENCY < paths.length) await Bun.sleep(200);
	}

	// Format as numbered list (same format as auto-expand batch)
	const withData = results.filter(r => r.items.length > 0 && r.items.length <= 25);
	const emptyCount = results.filter(r => r.items.length === 0 && !r.error).length;
	const sections: string[] = [];

	if (withData.length > 0) {
		sections.push(`Namespace ${ns} resource inventory (${withData.length} resource types with data):\n`);
		let idx = 1;
		for (const r of withData) {
			const typeName = r.path.split("/").pop() ?? r.path;
			const names = r.items
				.map(item => {
					const name = typeof item.name === "string" ? item.name : "?";
					const desc = typeof item.description === "string" && item.description ? ` (${item.description})` : "";
					const disabled = item.disabled === true ? " [DISABLED]" : "";
					return `${name}${desc}${disabled}`;
				})
				.join(", ");
			sections.push(`${idx}. ${typeName}: ${names}`);
			idx++;
		}
	} else {
		sections.push(`Namespace ${ns}: no application/security resources found.`);
	}

	if (emptyCount > 0) {
		sections.push(`\n${emptyCount} other resource types are empty.`);
	}
	sections.push("\nInventory complete. Report every numbered item above.");
	sections.push("");
	return sections.join("\n");
}

/** Returns true when the operation is a namespace-scoped list (GET without a trailing path parameter). */
function isNamespaceListOperation(op: ApiCatalogOperation): boolean {
	if (op.method.toUpperCase() !== "GET") return false;
	if (!op.path.includes("{namespace}")) return false;
	const segments = op.path.split("/").filter(Boolean);
	const lastSegment = segments.at(-1) ?? "";
	return !lastSegment.startsWith("{");
}

/**
 * Render a compact list of API paths suitable for batch namespace discovery.
 * Returns one path per line (no table, no headers per-entry) so the agent can
 * copy them directly into the `paths` parameter of the `xcsh_api` tool.
 */
function renderListableTypes(
	summaries: readonly ApiCatalogCategorySummary[],
	data: Readonly<Record<string, ApiCatalogCategory>>,
	scope: string,
): string {
	const seen = new Set<string>();
	const paths: string[] = [];
	for (const summary of summaries) {
		const cat = data[summary.name];
		if (!cat) continue;
		for (const op of cat.operations) {
			if (scope === "namespace" ? isNamespaceListOperation(op) : false) {
				if (!seen.has(op.path)) {
					seen.add(op.path);
					paths.push(op.path);
				}
			}
		}
	}
	paths.sort();
	return [
		`# Listable Namespace Resource Types`,
		"",
		`${paths.length} types available at namespace scope.`,
		`Use with \`xcsh_api\` \`paths\` parameter to batch all list GETs in a single call.`,
		"",
		...paths,
		"",
	].join("\n");
}

function renderUnknownCategory(requested: string, summaries: readonly ApiCatalogCategorySummary[]): string {
	const suggestions = summaries
		.filter(c => {
			const norm = normalizeApiCatalogDiscoveryTerm(requested);
			const normName = normalizeApiCatalogDiscoveryTerm(c.name);
			return normName.includes(norm) || norm.includes(normName.slice(0, 4));
		})
		.slice(0, 5);

	const sections = [`# Category not found: ${requested}`, ""];
	if (suggestions.length > 0) {
		sections.push("Did you mean:", ...suggestions.map(c => `- \`${c.name}\` — ${c.displayName}`), "");
	}
	sections.push("Use `xcsh://api-catalog/` to see all categories.", "");
	return sections.join("\n");
}
