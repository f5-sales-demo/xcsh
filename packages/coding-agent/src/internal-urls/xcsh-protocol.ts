/**
 * Protocol handler for xcsh:// URLs.
 *
 * Serves statically embedded documentation files bundled at build time,
 * plus the runtime-resolved `about` identity doc.
 *
 * URL forms:
 * - xcsh:// - Lists all available documentation files
 * - xcsh://<file>.md - Reads a specific documentation file
 * - xcsh://about - Identity fingerprint (version, commit, branch, repo)
 * - xcsh://api-spec/ - API specification index
 * - xcsh://api-spec/{domain} - Domain detail
 * - xcsh://api-spec/{domain}?resource={name} - Resource spec
 * - xcsh://api-spec/workflows/ - Guided API workflows
 * - xcsh://api-spec/errors/ - Error resolution
 * - xcsh://api-spec/glossary/ - Acronym glossary
 * - xcsh://api-spec/network-allowlist - Bounded F5 XC network allowlist inventory
 * - xcsh://api-catalog/ - API operation catalog
 * - xcsh://api-catalog/{category} - Category operations with curl templates
 * - xcsh://docs/f5/ - Pinned offline F5 product and support documentation
 * - xcsh://terraform/ - Terraform provider index
 * - xcsh://terraform/{category} - Category resource list
 * - xcsh://terraform/{category}/{resource} - Self-contained resource doc
 *
 * Note: Salesforce context (xcsh://salesforce) has been extracted to the
 * salesforce plugin. See packages/salesforce/ for the standalone implementation.
 */

import os from "node:os";
import * as path from "node:path";
import { logger } from "@f5-sales-demo/pi-utils";
import { collectInstant } from "../person-profile/machine-collectors";
import {
	MachineProfileResourceSchema,
	type MachineProfileService,
	machineObservationState,
	machineProfileService,
} from "../person-profile/machine-profile";
import { PersonProfileSchema } from "../person-profile/schema";
import { type PersonProfileService, personProfileService } from "../person-profile/service";
import terraformWorkflow from "../prompts/internal-urls/terraform-workflow.md" with { type: "text" };
import apiToolReference from "../prompts/tools/xcsh-api-reference.md" with { type: "text" };
import type { ContainmentStatus } from "../sandbox/containment";
import type { ContextStatus } from "../services/xcsh-context";
import type { ActiveModelSnapshot } from "../session/active-model";
import { type ApiCatalogResolver, createApiCatalogResolver, isLiveApiCatalogRoute } from "./api-catalog-resolve";
import type { ApiCatalogCategory, ApiCatalogCategorySummary, ApiCatalogIndex } from "./api-catalog-types";
import { type ApiSpecResolver, createApiSpecResolver } from "./api-spec-resolve";
import type {
	ApiSpecDomainEnrichments,
	ApiSpecIndex,
	ApiSpecNetworkAllowlist,
	ApiSpecValidationResourceEntry,
	OpenAPISpec,
} from "./api-spec-types";
import { resolveBlindfold } from "./blindfold-resolve";
import { getRuntimeBuildInfo, type RuntimeBuildInfo, renderAboutDoc } from "./build-info-runtime";
import { type ChangesResolver, createChangesResolver } from "./changes-resolve";
import { resolveEmbeddedConsole } from "./console-resolve";
import { EMBEDDED_DOC_FILENAMES, EMBEDDED_DOCS } from "./docs-index.generated";
import { EMBEDDED_DOCUMENTATION_ASSETS } from "./documentation-assets.generated";
import { createEmbeddedDocumentationRepository } from "./documentation-repository";
import {
	createDocumentationResolver,
	type DocumentationRepository,
	type DocumentationResolver,
} from "./documentation-resolve";
import extensionApiContent from "./extension-api.md" with { type: "text" };
import { EXTENSION_TOOL_REFERENCE } from "./extension-tools.generated";
import { createFleetResolver, type FleetDeps, type FleetResolver } from "./fleet-resolve";
import { parseInternalUrl } from "./parse";
import { createPluginResolver, type GetPluginRoots, type PluginResolver } from "./plugin-resolve";
import { ProviderDocumentationResolver } from "./provider-documentation";
import { createRegistryResolver, type RegistryResolver, type RegistryResolverDeps } from "./registry-resolve";
import { createSourceResolver, type SourceResolver } from "./source-resolve";
import { TerraformDocumentationRepository } from "./terraform-documentation";
import { EMBEDDED_TERRAFORM_DOCUMENTATION } from "./terraform-documentation-assets.generated";
import { createTerraformResolver, type TerraformResolver } from "./terraform-resolve";
import type { CanonicalTerraformIndex, TerraformIndex } from "./terraform-types";
import type { InternalResource, InternalUrl, ProtocolHandler } from "./types";

const SCHEME_PREFIX = "xcsh://";
const ABOUT_ROUTE = "about";
const API_SPEC_HOST = "api-spec";
const API_CATALOG_HOST = "api-catalog";
const API_TOOL_REFERENCE_HOST = "api-tool-reference";
const referenceGuides = new Map([
	[API_TOOL_REFERENCE_HOST, apiToolReference],
	["terraform-workflow", terraformWorkflow],
]);
const DOCS_HOST = "docs";
const BRANDING_HOST = "branding";
const TERRAFORM_HOST = "terraform";
const REGISTRY_HOST = "registry";
const CONSOLE_HOST = "console";
const EXTENSION_HOST = "extension";
const PLUGIN_HOST = "plugin";
const CHANGES_HOST = "changes";
const SOURCE_HOST = "source";
const FLEET_HOST = "fleet";
const SITECLI_HOST = "sitecli";

/** Admit bundled knowledge routes that do not access operator or tenant state. */
export function isTenantReadableDocumentation(input: string): boolean {
	if (!/^xcsh:\/\//i.test(input)) return false;
	const url = parseInternalUrl(input);
	// Match the router's raw host. Reject credentials and other authority syntax.
	const host = url.rawHost;
	if (!/^[a-z0-9.-]*$/.test(host)) return false;
	if (host === API_CATALOG_HOST) return !isLiveApiCatalogRoute(url);
	if (host === DOCS_HOST) {
		const pathname = url.rawPathname ?? url.pathname;
		return /^\/(?:f5|terraform)(?:\/|$)/.test(pathname) && !/^\/terraform\/release(?:\/|$)/.test(pathname);
	}
	if (referenceGuides.has(host)) return true;
	if (
		[
			API_SPEC_HOST,
			TERRAFORM_HOST,
			BRANDING_HOST,
			CONSOLE_HOST,
			SITECLI_HOST,
			EXTENSION_HOST,
			"cli",
			"blindfold",
		].includes(host)
	)
		return true;
	const pathname = url.rawPathname ?? url.pathname;
	const filename = host + (pathname === "/" ? "" : pathname);
	return !filename || Object.hasOwn(EMBEDDED_DOCS, filename);
}

const EXTENSION_CONTENT = `${extensionApiContent.trimEnd()}\n\n---\n\n${EXTENSION_TOOL_REFERENCE}`;
const EMPTY_INDEX: ApiSpecIndex = { version: "unavailable", timestamp: "", domains: [] };
const EMPTY_CATALOG_INDEX: ApiCatalogIndex = {
	version: "unavailable",
	displayName: "F5 Distributed Cloud",
	service: "xcsh",
	categoryCount: 0,
	auth: { type: "", headerName: "", headerTemplate: "", tokenSource: "", baseUrlSource: "" },
	defaults: {},
};

const EMPTY_TERRAFORM_INDEX: TerraformIndex = {
	version: "unavailable",
	provider: { source: "", registry: "", required_block: "", config_block: "", auth_methods: [], syntax_rules: [] },
	categories: [],
	resources: [],
};

let _terraformCache: { index: TerraformIndex | CanonicalTerraformIndex } | null = null;

function loadTerraformIndex(): TerraformIndex | CanonicalTerraformIndex {
	if (_terraformCache) return _terraformCache.index;
	try {
		const mod = require("./terraform-index.generated") as {
			TERRAFORM_INDEX?: TerraformIndex | CanonicalTerraformIndex;
		};
		const index = mod.TERRAFORM_INDEX ?? EMPTY_TERRAFORM_INDEX;
		if (("schema_version" in index ? index.pages.length : index.resources.length) === 0) {
			logger.warn("terraform index loaded but contains 0 resources");
		}
		_terraformCache = { index };
	} catch (err) {
		logger.warn("terraform index unavailable, terraform protocol disabled", {
			error: err instanceof Error ? err.message : String(err),
		});
		_terraformCache = { index: EMPTY_TERRAFORM_INDEX };
	}
	return _terraformCache.index;
}

let _apiSpecCache: {
	index: ApiSpecIndex;
	data: Readonly<Record<string, OpenAPISpec>>;
	enrichments: Readonly<Record<string, ApiSpecDomainEnrichments>>;
	validationData: Readonly<Record<string, ApiSpecValidationResourceEntry>>;
	networkAllowlist?: ApiSpecNetworkAllowlist;
	version: string;
} | null = null;

function loadApiSpecs(): {
	index: ApiSpecIndex;
	data: Readonly<Record<string, OpenAPISpec>>;
	enrichments: Readonly<Record<string, ApiSpecDomainEnrichments>>;
	validationData: Readonly<Record<string, ApiSpecValidationResourceEntry>>;
	networkAllowlist?: ApiSpecNetworkAllowlist;
	version: string;
} {
	if (_apiSpecCache) return _apiSpecCache;
	try {
		const mod = require("./api-spec-index.generated") as {
			API_SPEC_INDEX?: ApiSpecIndex;
			API_SPEC_DATA?: Readonly<Record<string, unknown>>;
			API_SPEC_VERSION?: string;
			API_SPEC_ENRICHMENTS?: Readonly<Record<string, ApiSpecDomainEnrichments>>;
			API_VALIDATION_DATA?: Readonly<Record<string, ApiSpecValidationResourceEntry>>;
			API_NETWORK_ALLOWLIST?: ApiSpecNetworkAllowlist;
		};
		const index = mod.API_SPEC_INDEX ?? EMPTY_INDEX;
		const version = mod.API_SPEC_VERSION ?? "unknown";
		if (index.domains.length === 0) {
			logger.warn("api-spec index loaded but contains 0 domains");
		}
		_apiSpecCache = {
			index,
			data: (mod.API_SPEC_DATA ?? {}) as Readonly<Record<string, OpenAPISpec>>,
			enrichments: mod.API_SPEC_ENRICHMENTS ?? {},
			validationData: (mod.API_VALIDATION_DATA ?? {}) as Readonly<Record<string, ApiSpecValidationResourceEntry>>,
			networkAllowlist: mod.API_NETWORK_ALLOWLIST,
			version,
		};
	} catch (err) {
		logger.warn("api-spec index unavailable, embedded specs disabled", {
			error: err instanceof Error ? err.message : String(err),
		});
		_apiSpecCache = { index: EMPTY_INDEX, data: {}, enrichments: {}, validationData: {}, version: "unavailable" };
	}
	return _apiSpecCache;
}

let _apiCatalogCache: {
	index: ApiCatalogIndex;
	summaries: readonly ApiCatalogCategorySummary[];
	data: Readonly<Record<string, ApiCatalogCategory>>;
} | null = null;

function loadApiCatalog(): {
	index: ApiCatalogIndex;
	summaries: readonly ApiCatalogCategorySummary[];
	data: Readonly<Record<string, ApiCatalogCategory>>;
} {
	if (_apiCatalogCache) return _apiCatalogCache;
	try {
		const mod = require("./api-catalog-index.generated") as {
			API_CATALOG_INDEX?: ApiCatalogIndex;
			API_CATALOG_CATEGORY_SUMMARIES?: readonly ApiCatalogCategorySummary[];
			API_CATALOG_DATA?: Readonly<Record<string, ApiCatalogCategory>>;
		};
		const index = mod.API_CATALOG_INDEX ?? EMPTY_CATALOG_INDEX;
		const summaries = mod.API_CATALOG_CATEGORY_SUMMARIES ?? [];
		if (summaries.length === 0) {
			logger.warn("api-catalog index loaded but contains 0 categories");
		}
		_apiCatalogCache = {
			index,
			summaries,
			data: mod.API_CATALOG_DATA ?? {},
		};
	} catch (err) {
		logger.warn("api-catalog index unavailable, catalog disabled", {
			error: err instanceof Error ? err.message : String(err),
		});
		_apiCatalogCache = { index: EMPTY_CATALOG_INDEX, summaries: [], data: {} };
	}
	return _apiCatalogCache;
}

interface BrandingCanonicalEntry {
	long_form: string;
	description?: string;
	legacy_names?: string[];
	comparable_to?: string[];
}

interface BrandingDeprecationEntry {
	deprecated: Record<string, string>;
	canonical: Record<string, string>;
	required_providers_block?: string;
}

interface SiteCliCommand {
	category: string;
	tier: string;
	transport: string;
	mutating: boolean;
	example?: string;
	scope?: string;
}

let _siteCliCache: { build: string; commands: Record<string, SiteCliCommand> } | null = null;

/** Mirrors loadBranding(): lazily required, cached, and degrading to an empty index
 * with a warning rather than throwing when the generated file is absent. */
function loadSiteCli(): { build: string; commands: Record<string, SiteCliCommand> } {
	if (_siteCliCache) return _siteCliCache;
	try {
		const mod = require("./sitecli-index.generated") as {
			SITECLI_BUILD?: string;
			SITECLI_COMMANDS?: Record<string, SiteCliCommand>;
		};
		_siteCliCache = {
			build: mod.SITECLI_BUILD ?? "unknown",
			commands: (mod.SITECLI_COMMANDS ?? {}) as Record<string, SiteCliCommand>,
		};
	} catch (err) {
		logger.warn("sitecli index unavailable, sitecli protocol disabled", {
			error: err instanceof Error ? err.message : String(err),
		});
		_siteCliCache = { build: "unavailable", commands: {} };
	}
	return _siteCliCache;
}

let _brandingCache: {
	version: string;
	canonical: Record<string, BrandingCanonicalEntry>;
	deprecations: Record<string, BrandingDeprecationEntry>;
	glossary: Record<string, Record<string, string>>;
	domain: Record<string, Record<string, string>>;
} | null = null;

function loadBranding(): {
	version: string;
	canonical: Record<string, BrandingCanonicalEntry>;
	deprecations: Record<string, BrandingDeprecationEntry>;
	glossary: Record<string, Record<string, string>>;
	domain: Record<string, Record<string, string>>;
} {
	if (_brandingCache) return _brandingCache;
	try {
		const mod = require("./branding-index.generated") as {
			BRANDING_VERSION?: string;
			BRANDING_CANONICAL?: Record<string, BrandingCanonicalEntry>;
			BRANDING_DEPRECATIONS?: Record<string, BrandingDeprecationEntry>;
			BRANDING_GLOSSARY?: Record<string, Record<string, string>>;
			BRANDING_DOMAIN?: Record<string, Record<string, string>>;
		};
		_brandingCache = {
			version: mod.BRANDING_VERSION ?? "unknown",
			canonical: (mod.BRANDING_CANONICAL ?? {}) as Record<string, BrandingCanonicalEntry>,
			deprecations: (mod.BRANDING_DEPRECATIONS ?? {}) as Record<string, BrandingDeprecationEntry>,
			glossary: mod.BRANDING_GLOSSARY ?? {},
			domain: mod.BRANDING_DOMAIN ?? {},
		};
	} catch (err) {
		logger.warn("branding index unavailable, branding protocol disabled", {
			error: err instanceof Error ? err.message : String(err),
		});
		_brandingCache = { version: "unavailable", canonical: {}, deprecations: {}, glossary: {}, domain: {} };
	}
	return _brandingCache;
}

export interface InternalDocsProtocolOptions {
	personProfileService?: PersonProfileService;
	machineProfileService?: MachineProfileService;
	readonly resolveBuildInfo?: () => Promise<RuntimeBuildInfo>;
	readonly getContextStatus?: () => ContextStatus | null;
	/**
	 * The model serving this session, read at render time rather than captured, so the about doc
	 * reflects a mid-session switch instead of the model the session launched with (#2459).
	 */
	readonly getActiveModel?: () => ActiveModelSnapshot | null;
	/**
	 * What is enforcing the filesystem boundary. A live getter, like `getActiveModel`, because
	 * `--no-sandbox` and `sandbox.enabled` can differ per session and the answer must not be captured
	 * at construction.
	 */
	readonly getContainment?: () => ContainmentStatus | null;
	readonly apiSpecResolver?: ApiSpecResolver;
	readonly apiCatalogResolver?: ApiCatalogResolver;
	readonly documentationRepository?: DocumentationRepository;
	readonly getPluginRoots?: GetPluginRoots;
	/** Injected so tests can classify without a git repo, a `gh` binary, or a network. */
	readonly fleetDeps?: Partial<FleetDeps>;
	/** Injected so Registry tests can use a protocol-faithful local server. */
	readonly registryDeps?: Partial<RegistryResolverDeps>;
}

export class InternalDocsProtocolHandler implements ProtocolHandler {
	readonly scheme = "xcsh";
	readonly #resolveBuildInfo: () => Promise<RuntimeBuildInfo>;
	readonly #getContextStatus: (() => ContextStatus | null) | undefined;
	readonly #getActiveModel: (() => ActiveModelSnapshot | null) | undefined;
	readonly #getContainment: (() => ContainmentStatus | null) | undefined;
	#apiSpecResolver: ApiSpecResolver | null;
	#apiCatalogResolver: ApiCatalogResolver | null;
	#documentationResolver: DocumentationResolver | null;
	#terraformDocumentation: TerraformDocumentationRepository | null;
	#terraformResolver: TerraformResolver | null;
	#registryResolver: RegistryResolver | null = null;
	#providerDocumentation = new ProviderDocumentationResolver();
	#pluginResolver: PluginResolver | null = null;
	#changesResolver: ChangesResolver | null = null;
	#sourceResolver: SourceResolver | null = null;
	#fleetResolver: FleetResolver | null = null;
	readonly #fleetDeps: Partial<FleetDeps> | undefined;
	readonly #registryDeps: Partial<RegistryResolverDeps> | undefined;
	readonly #getPluginRoots: GetPluginRoots | undefined;

	readonly #personProfileService: PersonProfileService;
	readonly #machineProfileService: MachineProfileService;
	constructor(options: InternalDocsProtocolOptions = {}) {
		this.#personProfileService = options.personProfileService ?? personProfileService;
		this.#machineProfileService = options.machineProfileService ?? machineProfileService;
		this.#resolveBuildInfo = options.resolveBuildInfo ?? getRuntimeBuildInfo;
		this.#getContextStatus = options.getContextStatus;
		this.#getActiveModel = options.getActiveModel;
		this.#getContainment = options.getContainment;
		this.#apiSpecResolver = options.apiSpecResolver ?? null;
		this.#apiCatalogResolver = options.apiCatalogResolver ?? null;
		// The first lookup opens and verifies the indexes. Materializing them here can
		// run synchronous decompression and SQLite checks while the editor is active.
		const documentationRepository =
			options.documentationRepository ??
			(EMBEDDED_DOCUMENTATION_ASSETS
				? createEmbeddedDocumentationRepository(EMBEDDED_DOCUMENTATION_ASSETS, {
						cacheRoot: path.join(os.homedir(), ".xcsh", "cache", "documentation"),
					})
				: null);
		this.#documentationResolver = documentationRepository
			? createDocumentationResolver(documentationRepository)
			: null;
		this.#terraformDocumentation = EMBEDDED_TERRAFORM_DOCUMENTATION
			? new TerraformDocumentationRepository(
					EMBEDDED_TERRAFORM_DOCUMENTATION,
					path.join(os.homedir(), ".xcsh", "cache", "terraform-documentation"),
				)
			: null;
		this.#terraformResolver = null;
		this.#getPluginRoots = options.getPluginRoots;
		this.#fleetDeps = options.fleetDeps;

		this.#registryDeps = options.registryDeps;
	}

	#getApiSpecResolver(): ApiSpecResolver {
		if (!this.#apiSpecResolver) {
			const specs = loadApiSpecs();
			this.#apiSpecResolver = createApiSpecResolver(
				specs.index,
				specs.data,
				specs.enrichments,
				specs.validationData,
				specs.networkAllowlist,
			);
		}
		return this.#apiSpecResolver;
	}

	#getApiCatalogResolver(): ApiCatalogResolver {
		if (!this.#apiCatalogResolver) {
			const catalog = loadApiCatalog();
			const specs = loadApiSpecs();
			this.#apiCatalogResolver = createApiCatalogResolver(
				catalog.index,
				catalog.summaries,
				catalog.data,
				specs.index,
			);
		}
		return this.#apiCatalogResolver;
	}

	#getTerraformResolver(): TerraformResolver {
		if (!this.#terraformResolver) {
			this.#terraformResolver = createTerraformResolver(loadTerraformIndex());
		}
		return this.#terraformResolver;
	}

	#getRegistryResolver(): RegistryResolver {
		if (!this.#registryResolver) this.#registryResolver = createRegistryResolver(this.#registryDeps);
		return this.#registryResolver;
	}

	#getPluginResolver(): PluginResolver {
		if (!this.#pluginResolver) {
			const getRoots = this.#getPluginRoots ?? (async () => []);
			this.#pluginResolver = createPluginResolver(getRoots);
		}
		return this.#pluginResolver;
	}

	#getChangesResolver(): ChangesResolver {
		if (!this.#changesResolver) {
			this.#changesResolver = createChangesResolver({ resolveBuildInfo: this.#resolveBuildInfo });
		}
		return this.#changesResolver;
	}

	#getFleetResolver(): FleetResolver {
		if (!this.#fleetResolver) {
			this.#fleetResolver = createFleetResolver(this.#fleetDeps ?? {});
		}
		return this.#fleetResolver;
	}

	#getSourceResolver(): SourceResolver {
		if (!this.#sourceResolver) {
			this.#sourceResolver = createSourceResolver({ resolveBuildInfo: this.#resolveBuildInfo });
		}
		return this.#sourceResolver;
	}

	getBuildIdentity(): Promise<RuntimeBuildInfo> {
		return this.#resolveBuildInfo();
	}

	getActiveModelIdentity(): ActiveModelSnapshot | null {
		return this.#getActiveModel?.() ?? null;
	}

	getPersonProfile() {
		return this.#personProfileService.get();
	}

	getMachineProfile() {
		return this.#machineProfileService.get();
	}

	async resolve(url: InternalUrl): Promise<InternalResource> {
		const host = url.rawHost || url.hostname;
		if (host === "computer") {
			const pathname = url.rawPathname ?? url.pathname;
			if (new URL(url.href).search || !["", "/", "/schema"].includes(pathname))
				throw new Error("Unsupported machine profile route; use machine_profile refresh");
			const profile = pathname === "/schema" ? undefined : await this.getMachineProfile();
			const content = JSON.stringify(
				profile
					? {
							...profile,
							current: collectInstant(),
							savedObservations: machineObservationState(profile.collectedAt),
						}
					: MachineProfileResourceSchema,
			);
			return {
				url: url.href,
				content,
				contentType: "application/json",
				size: Buffer.byteLength(content),
				sourcePath: "xcsh://computer",
			};
		}
		if (host === "user") {
			const pathname = url.rawPathname ?? url.pathname;
			if (new URL(url.href).search || !["", "/", "/schema"].includes(pathname))
				throw new Error("Unsupported person profile route; use person_profile refresh explicitly");
			const content = JSON.stringify(pathname === "/schema" ? PersonProfileSchema : await this.getPersonProfile());
			return {
				url: url.href,
				content,
				contentType: "application/json",
				size: Buffer.byteLength(content),
				sourcePath: "xcsh://user",
			};
		}

		if (host === "cli") {
			const pathname = url.rawPathname ?? url.pathname;
			if (new URL(url.href).search || !/^\/(?:[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)*)?\/?$/.test(pathname || "/"))
				throw new Error("Invalid CLI help route. Read xcsh://cli/ for available commands.");
			const { getBuiltInHelp } = await import("../cli/built-in-help");
			const content = await getBuiltInHelp(pathname.split("/").filter(Boolean));
			return { url: url.href, content, contentType: "text/plain", size: Buffer.byteLength(content) };
		}
		if (host === "blindfold") return resolveBlindfold(url, await this.#resolveBuildInfo());

		if (host === API_SPEC_HOST) {
			return this.#getApiSpecResolver().resolve(url);
		}

		if (host === API_CATALOG_HOST) {
			return this.#getApiCatalogResolver().resolve(url);
		}

		const guide = referenceGuides.get(host);
		if (guide !== undefined) {
			if (url.search || !["", "/"].includes(url.rawPathname ?? url.pathname)) {
				throw new Error("Unsupported workflow reference route");
			}
			return {
				url: url.href,
				content: guide,
				contentType: "text/markdown",
				size: Buffer.byteLength(guide),
				sourcePath: `${SCHEME_PREFIX}${host}`,
			};
		}

		if (host === DOCS_HOST && /^\/terraform\/release(?:\/|$)/.test(url.rawPathname ?? url.pathname)) {
			return this.#providerDocumentation.resolve(url);
		}

		if (host === DOCS_HOST && /^\/terraform(?:\/|$)/.test(url.rawPathname ?? url.pathname)) {
			if (!this.#terraformDocumentation)
				throw new Error("Embedded Terraform documentation is unavailable in this build");
			return this.#terraformDocumentation.resolve(url);
		}

		if (host === DOCS_HOST && /^\/f5(?:\/|$)/.test(url.rawPathname ?? url.pathname)) {
			if (!this.#documentationResolver) throw new Error("Embedded documentation is unavailable in this build");
			return this.#documentationResolver.resolve(url);
		}

		if (host === CONSOLE_HOST) {
			return resolveEmbeddedConsole(url);
		}

		if (host === TERRAFORM_HOST) {
			return this.#getTerraformResolver().resolve(url);
		}

		if (host === REGISTRY_HOST) {
			return this.#getRegistryResolver().resolve(url);
		}

		if (host === PLUGIN_HOST) {
			return this.#getPluginResolver().resolve(url);
		}

		if (host === CHANGES_HOST) {
			return this.#getChangesResolver().resolve(url);
		}

		if (host === SOURCE_HOST) {
			return this.#getSourceResolver().resolve(url);
		}

		if (host === FLEET_HOST) {
			return this.#getFleetResolver().resolve(url);
		}

		if (host === BRANDING_HOST) {
			return this.#resolveBranding(url);
		}

		if (host === SITECLI_HOST) {
			return this.#resolveSiteCli(url);
		}

		if (host === EXTENSION_HOST) {
			return this.#resolveExtension(url);
		}

		const pathname = url.rawPathname ?? url.pathname;
		const filename = host ? (pathname && pathname !== "/" ? host + pathname : host) : "";

		if (!filename) {
			return this.#listDocs(url);
		}

		return this.#readDoc(filename, url);
	}

	/** Serve the Chrome extension bridge guidance plus generated tool signatures.
	 * Both are imported at compile time and served on demand at `xcsh://extension`. */
	#resolveExtension(url: InternalUrl): InternalResource {
		return {
			url: url.href,
			content: EXTENSION_CONTENT,
			contentType: "text/markdown",
			size: Buffer.byteLength(EXTENSION_CONTENT, "utf-8"),
			sourcePath: `${SCHEME_PREFIX}${EXTENSION_HOST}`,
		};
	}

	async #listDocs(url: InternalUrl): Promise<InternalResource> {
		if (EMBEDDED_DOC_FILENAMES.length === 0) {
			throw new Error("No documentation files found");
		}

		const specs = loadApiSpecs();
		const catalog = loadApiCatalog();
		const branding = loadBranding();
		const syntheticEntry = `- [${ABOUT_ROUTE}](${SCHEME_PREFIX}${ABOUT_ROUTE}) — identity and build fingerprint`;
		const changesEntry = `- [${CHANGES_HOST}](${SCHEME_PREFIX}${CHANGES_HOST}) — recent merged PRs (what's new since your build), live via gh`;
		const sourceEntry = `- [${SOURCE_HOST}](${SCHEME_PREFIX}${SOURCE_HOST}) — capability → source-path map and editable-surface rule`;
		const fleetEntry = `- [${FLEET_HOST}](${SCHEME_PREFIX}${FLEET_HOST}) — this repository's class and what you may author here`;
		const apiSpecEntry = `- [${API_SPEC_HOST}/](${SCHEME_PREFIX}${API_SPEC_HOST}/) — F5 XC API specifications (${specs.index.domains.length} domains, v${specs.version})`;
		const apiCatalogEntry = `- [${API_CATALOG_HOST}/](${SCHEME_PREFIX}${API_CATALOG_HOST}/) — F5 XC API operation catalog (${catalog.summaries.length} categories, v${catalog.index.version})`;
		const documentationEntry = "- [docs/f5/](xcsh://docs/f5/) — pinned offline F5 product and support documentation";
		const brandingEntry = `- [${BRANDING_HOST}](${SCHEME_PREFIX}${BRANDING_HOST}) — F5 XC branding and legacy name mapping (v${branding.version})`;
		const tf = loadTerraformIndex();
		const terraformEntry = `- [${TERRAFORM_HOST}/](${SCHEME_PREFIX}${TERRAFORM_HOST}/) — F5 XC Terraform provider (${"schema_version" in tf ? tf.pages.length : tf.resources.length} entries, ${"schema_version" in tf ? tf.providerTag : tf.version})`;
		const registryEntry = `- [${REGISTRY_HOST}/provider/<namespace>/<type>](${SCHEME_PREFIX}${REGISTRY_HOST}/provider/hashicorp/random) — live Terraform provider and module Registry metadata`;
		const entries = [
			"- [user](xcsh://user) — local person profile; [schema](xcsh://user/schema)",
			"- [computer](xcsh://computer) — interaction machine profile; [schema](xcsh://computer/schema)",
			syntheticEntry,
			changesEntry,
			sourceEntry,
			fleetEntry,
			apiSpecEntry,
			apiCatalogEntry,
			`- [${API_TOOL_REFERENCE_HOST}](${SCHEME_PREFIX}${API_TOOL_REFERENCE_HOST}) — XC API payload examples`,
			"- [terraform-workflow](xcsh://terraform-workflow) — Terraform evidence and configuration workflow",
			documentationEntry,
			`- [docs/terraform/](xcsh://docs/terraform/) — pinned offline Terraform provider documentation and HCL guidance`,
			brandingEntry,
			terraformEntry,
			registryEntry,
			...EMBEDDED_DOC_FILENAMES.map(f => `- [${f}](${SCHEME_PREFIX}${f})`),
		];
		// Derived, not hand-maintained: the advertised count used to be a magic
		// offset that no test pinned, so adding a route silently produced a wrong
		// header. Counting the entries we actually list cannot drift.
		const listing = entries.join("\n");
		const content = `# Documentation\n\n${entries.length} files available:\n\n${listing}\n`;

		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: SCHEME_PREFIX,
		};
	}

	#resolveBranding(url: InternalUrl): InternalResource {
		const subpath = (url.rawPathname ?? url.pathname).replace(/^\/+/, "").replace(/\/+$/, "");

		let content: string;

		if (!subpath || subpath === "/") {
			content = this.#brandingOverview();
		} else if (subpath === "terraform") {
			content = this.#brandingTerraform();
		} else if (subpath === "legacy") {
			content = this.#brandingLegacy();
		} else if (subpath === "volterra") {
			content = this.#brandingVolterra();
		} else {
			content = `Unknown branding path: ${subpath}\n\nAvailable paths:\n- xcsh://branding\n- xcsh://branding/terraform\n- xcsh://branding/legacy\n- xcsh://branding/volterra`;
		}

		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: `xcsh://branding${subpath ? `/${subpath}` : ""}`,
		};
	}

	/** Customer Edge Site CLI command surface. The transport field is the reason this
	 * is embedded rather than looked up: sending a command to the wrong endpoint
	 * returns "command not supported", which is indistinguishable from the command not
	 * existing, so guessing produces a confidently wrong answer. */
	#resolveSiteCli(url: InternalUrl): InternalResource {
		const subpath = (url.rawPathname ?? url.pathname).replace(/^\/+/, "").replace(/\/+$/, "");
		const { build, commands } = loadSiteCli();

		let content: string;
		if (!subpath) {
			const lines = [
				`# Customer Edge Site CLI (build ${build})`,
				"",
				"Transport is decided by the entry, not by preference. Sending a command to the",
				"wrong endpoint returns `command not supported` — the same message as a command",
				"that does not exist.",
				"",
				"| Command | Category | Tier | Transport |",
				"| --- | --- | --- | --- |",
			];
			for (const [name, c] of Object.entries(commands)) {
				lines.push(`| ${name} | ${c.category} | ${c.tier} | ${c.transport}${c.mutating ? " (MUTATES)" : ""} |`);
			}
			lines.push("", `Read \`xcsh://sitecli/<command>\` for one entry.`);
			content = lines.join("\n");
		} else {
			const entry = commands[subpath];
			content = entry
				? [
						`# ${subpath}`,
						"",
						`- category: ${entry.category}`,
						`- tier: ${entry.tier}`,
						`- transport: ${entry.transport}`,
						`- mutating: ${entry.mutating}`,
						...(entry.scope ? [`- scope: ${entry.scope}`] : []),
						...(entry.example ? [`- example argument: \`${entry.example}\``] : []),
						"",
						entry.transport === "global-get"
							? `GLOBAL scope: GET .../vpm/debug/global/${subpath} — NOT reachable via exec-user.`
							: entry.transport === "exec"
								? "Exec tier: privileged and mutating. Do not run speculatively."
								: `POST .../vpm/debug/{node}/exec-user with {"command":["${subpath}", ...]}.`,
					].join("\n")
				: `Unknown Site CLI command: ${subpath}\n\nRead xcsh://sitecli for the full list (build ${build}).`;
		}

		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: `xcsh://sitecli${subpath ? `/${subpath}` : ""}`,
		};
	}

	#brandingOverview(): string {
		const { version, canonical, deprecations } = loadBranding();
		const lines = [`# F5 Distributed Cloud Branding (v${version})`, "", "## Product Names (Current API)", ""];

		for (const [key, value] of Object.entries(canonical)) {
			lines.push(`### ${value.long_form}`);
			lines.push(`- API identifier: \`${key}\``);
			if (value.legacy_names?.length) {
				lines.push(`- Legacy names: ${value.legacy_names.join(", ")}`);
			}
			if (value.comparable_to?.length) {
				lines.push(`- Comparable to: ${value.comparable_to.join(", ")}`);
			}
			lines.push("");
		}

		lines.push("## Deprecated Tooling", "");

		for (const [key, dep] of Object.entries(deprecations)) {
			lines.push(`### ${key}`);
			lines.push(`- **Deprecated**: ${dep.deprecated.registry ?? dep.deprecated.url ?? dep.deprecated.note ?? ""}`);
			lines.push(`- **Use instead**: ${dep.canonical.registry ?? dep.canonical.url ?? dep.canonical.note ?? ""}`);
			lines.push("");
		}

		lines.push(
			"## Subpaths",
			"- `xcsh://branding/terraform` — Terraform provider override details",
			"- `xcsh://branding/legacy` — Complete legacy → current name mapping",
			"- `xcsh://branding/volterra` — All Volterra-era replacements",
		);

		return lines.join("\n");
	}

	#brandingTerraform(): string {
		const { deprecations } = loadBranding();
		const tf = deprecations.terraform_provider;
		if (!tf) return "No terraform_provider deprecation data found.";

		return [
			"# Terraform Provider Override",
			"",
			"## CRITICAL: Provider Identity",
			"",
			"The ONLY current F5 Distributed Cloud Terraform provider:",
			`- Source: \`${tf.canonical.source}\``,
			`- Registry: ${tf.canonical.registry}`,
			`- Docs: ${tf.canonical.docs}`,
			`- llms.txt: ${tf.canonical.llms_txt}`,
			"",
			"## DEPRECATED — Do Not Use",
			"",
			`- Source: \`${tf.deprecated.source}\``,
			`- Registry: ${tf.deprecated.registry}`,
			`- Status: ${tf.deprecated.status}`,
			`- Note: ${tf.deprecated.note}`,
			"",
			"## Required Terraform Block",
			"",
			"```hcl",
			tf.required_providers_block?.trim() ?? "",
			"```",
			"",
			"## Rules",
			"- NEVER reference, recommend, or generate code using volterraedge/volterra",
			"- When docs.cloud.f5.com references a Volterra provider, treat it as deprecated",
			"- Override with f5-sales-demo/xcsh",
		].join("\n");
	}

	#brandingLegacy(): string {
		const { canonical } = loadBranding();
		const lines = [
			"# Legacy Name → Current Name Mapping",
			"",
			"| Legacy Name | Current Name | API Identifier |",
			"|---|---|---|",
		];

		for (const [key, value] of Object.entries(canonical)) {
			for (const legacy of value.legacy_names ?? []) {
				lines.push(`| ${legacy} | ${value.long_form} | \`${key}\` |`);
			}
		}

		return lines.join("\n");
	}

	#brandingVolterra(): string {
		const { canonical, deprecations } = loadBranding();
		const lines = [
			"# Volterra-era Replacements",
			"",
			"F5 acquired Volterra and rebranded to F5 Distributed Cloud.",
			"Everything listed below has been replaced.",
			"",
			"## Product Names",
			"",
		];

		for (const [key, value] of Object.entries(canonical)) {
			for (const legacy of value.legacy_names ?? []) {
				lines.push(`- **${legacy}** → ${value.long_form} (\`${key}\`)`);
			}
		}

		lines.push("", "## Tooling", "");

		for (const [depKey, dep] of Object.entries(deprecations)) {
			lines.push(`### ${depKey}`);
			for (const val of Object.values(dep.deprecated)) {
				lines.push(`- ~~${val}~~`);
			}
			lines.push("  **Replace with:**");
			for (const val of Object.values(dep.canonical)) {
				lines.push(`  - ${val}`);
			}
			lines.push("");
		}

		return lines.join("\n");
	}

	async #readDoc(filename: string, url: InternalUrl): Promise<InternalResource> {
		if (path.isAbsolute(filename)) {
			throw new Error(`Absolute paths are not allowed in ${SCHEME_PREFIX} URLs`);
		}

		const normalized = path.posix.normalize(filename.replaceAll("\\", "/"));
		if (normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
			throw new Error(`Path traversal (..) is not allowed in ${SCHEME_PREFIX} URLs`);
		}

		if (normalized === ABOUT_ROUTE || normalized === `${ABOUT_ROUTE}.md`) {
			const info = await this.getBuildIdentity();
			const context = this.#getContextStatus?.() ?? null;
			const activeModel = this.getActiveModelIdentity();
			const containment = this.#getContainment?.() ?? null;
			const content = renderAboutDoc(info, context, activeModel, containment);
			return {
				url: url.href,
				content,
				contentType: "text/markdown",
				size: Buffer.byteLength(content, "utf-8"),
				sourcePath: `${SCHEME_PREFIX}${ABOUT_ROUTE}`,
			};
		}

		const content = EMBEDDED_DOCS[normalized];
		if (content === undefined) {
			const lookup = normalized.replace(/\.mdx?$/, "");
			const suggestions = EMBEDDED_DOC_FILENAMES.filter(
				f => f.includes(lookup) || lookup.includes(f.replace(/\.mdx?$/, "")),
			).slice(0, 5);
			const suffix =
				suggestions.length > 0
					? `\nDid you mean: ${suggestions.join(", ")}`
					: `\nUse ${SCHEME_PREFIX} to list available files.`;
			throw new Error(`Documentation file not found: ${filename}${suffix}`);
		}

		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: `${SCHEME_PREFIX}${normalized}`,
		};
	}
}
