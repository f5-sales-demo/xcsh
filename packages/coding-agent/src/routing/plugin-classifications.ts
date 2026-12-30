import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isEnoent, logger } from "@f5-sales-demo/pi-utils";
import { listXcshPluginRoots, type XcshPluginRoot } from "../discovery/helpers";
import {
	type MarketplaceManager,
	type MarketplacePluginLifecycle,
	parsePluginId,
} from "../extensibility/plugins/marketplace";
import { createProjectMarketplaceManager } from "../extensibility/plugins/marketplace/project-manager";
import { assertRuntimeRequirement } from "../extensibility/plugins/marketplace/runtime";
import { isSupersededPlugin } from "../extensibility/plugins/superseded";
import {
	type CapabilityCandidate,
	type CapabilityLibraryEntry,
	type CapabilityReference,
	parseCapabilityLibrary,
} from "./capability-classification";

const maxLibraryBytes = 32 * 1024;

// Aliases here describe catalog subjects that commonly appear without the plugin name.
const aliases: Readonly<Record<string, readonly string[]>> = {
	ansible: ["playbook syntax", "Ansible module", "sample playbook"],
	"asm-migration": ["BIG-IP ASM", "ASM policy"],
	aws: ["EC2 instances", "AWS VPCs", "Amazon Web Services"],
	azure: ["resource groups", "Azure subscriptions"],
	brand: ["F5 branding", "F5 brand", "visual identity", "brand guidelines", "brand standards"],
	"docs-pipeline": [
		"docs site",
		"documentation preview",
		"local preview",
		"Starlight preview",
		"preview of our Starlight docs",
	],
	"docs-tools": ["review MDX", "MDX page", "MDX links", "MDX file", "broken internal links"],
	firecrawl: ["public page as Markdown", "clean Markdown", "web scraping"],
	gcloud: ["Google Cloud", "Google Cloud projects", "GCP"],
	ghostty: ["Ghostty terminal"],
	github: ["pull requests", "GitHub PRs", "GitHub issues", "GitHub checks"],
	gitlab: ["GitLab issues", "merge requests"],
	herdr: ["terminal multiplexer", "workspaces and panes"],
	kvm: ["host on KVM", "libvirt", "QEMU"],
	meddpicc: ["economic buyer", "mutual action plan", "deal qualification", "sales qualification"],
	"osint-framework": ["OSINT catalog", "OSINT Framework", "public web-archive documentation"],
	platform: ["provider-neutral platform integration", "platform integration", "provider-neutral Secure Mesh Site"],
	"sales-engineer": ["F5 demo", "demo presentation", "customer demo", "demo speaker notes"],
	salesforce: ["Salesforce opportunities", "CRM", "SOQL", "customer relationship management"],
	terraform: ["Terraform plan", "HCL", "infrastructure plan"],
	xorg: ["Xorg display", "X11 displays"],
	zoom: ["Zoom Workplace", "Zoom meeting"],
};

const genericKeywords = new Set([
	"api",
	"automation",
	"browser",
	"cloud",
	"content",
	"git",
	"issues",
	"presentation",
	"meeting",
	"markdown",
	"workflow",
	"secure-mesh-site",
	"customer-edge",
	"reconnaissance",
	"terraform",
	"xorg",
	"herdr",
	"cli",
	"configuration",
	"demo",
	"development",
	"documentation",
	"f5xc",
	"f5 xc",
	"integration",
	"local",
	"management",
	"monitoring",
	"pipeline",
	"platform",
	"security",
	"setup",
	"status",
	"terminal",
	"testing",
	"validation",
	"web",
	"xcsh",
	"xcsh-extension",
]);

export function ownsPluginCapability(root: XcshPluginRoot, file: string): boolean {
	return path.resolve(file).startsWith(path.resolve(root.path) + path.sep);
}

export async function readCapabilityLibrary(root: XcshPluginRoot): Promise<CapabilityLibraryEntry[] | undefined> {
	const file = path.join(root.path, ".xcsh-plugin", "classifications.json");
	try {
		const canonical = await fs.realpath(file);
		const pluginRoot = await fs.realpath(root.path);
		if (!canonical.startsWith(pluginRoot + path.sep)) throw new Error("library is outside the plugin root");
		if (!(await fs.stat(canonical)).isFile()) throw new Error("library must be a regular file");
		const handle = await fs.open(canonical, "r");
		try {
			const buffer = Buffer.alloc(maxLibraryBytes + 1);
			const { bytesRead } = await handle.read(buffer);
			if (bytesRead > maxLibraryBytes) throw new Error("classification library exceeds its byte limit");
			const entries = parseCapabilityLibrary(JSON.parse(buffer.toString("utf8", 0, bytesRead)));
			if (!entries) throw new Error("invalid classification library");
			return entries;
		} finally {
			await handle.close();
		}
	} catch (error) {
		if (!isEnoent(error))
			logger.warn("Skipping plugin classification library", {
				plugin: root.id,
				reason: error instanceof SyntaxError ? "invalid JSON" : (error as Error).message,
			});
	}
}

export interface PluginClassificationCatalog {
	manager: MarketplaceManager;
	candidates: CapabilityCandidate[];
	roots: Map<string, XcshPluginRoot>;
	lifecycles: Map<string, MarketplacePluginLifecycle>;
}

export async function loadPluginClassifications(
	cwd: string,
	references: (root: XcshPluginRoot) => readonly CapabilityReference[],
	signal?: AbortSignal,
	managerOverride?: MarketplaceManager,
	home = os.homedir(),
): Promise<PluginClassificationCatalog> {
	const manager = managerOverride ?? (await createProjectMarketplaceManager(cwd));
	const [marketplaces, installed, { roots }] = await Promise.all([
		manager.listMarketplaces({ readOnly: true }),
		manager.listInstalledPlugins({ readOnly: true }),
		listXcshPluginRoots(home, cwd, signal),
	]);
	const usableRoots = new Map<string, XcshPluginRoot>();
	for (const root of roots) {
		if (isSupersededPlugin(root.id) || usableRoots.has(root.id)) continue;
		// The discovery cache can lag registry changes made by another process.
		if (
			root.scope !== "local" &&
			!installed.some(
				summary =>
					summary.id === root.id &&
					summary.scope === root.scope &&
					!summary.shadowedBy &&
					summary.effectiveEnabled &&
					summary.entries.some(entry => entry.installPath === root.path && entry.version === root.version),
			)
		)
			continue;
		// The extension loader records canonical paths, even when an install lives under a symlink.
		const canonical = await fs.realpath(root.path).catch(() => root.path);
		usableRoots.set(root.id, { ...root, path: canonical });
	}
	const candidates = new Map<string, CapabilityCandidate>();
	const lifecycles = new Map<string, MarketplacePluginLifecycle>();
	for (const marketplace of marketplaces) {
		if (!marketplace.enabled) continue;
		const entries = await manager
			.readMarketplaceCatalog(marketplace, { allowEmbeddedFallback: true })
			.then(catalog => catalog.plugins)
			.catch(() => []);
		for (const entry of entries) {
			const id = `${entry.name}@${marketplace.name}`;
			if (isSupersededPlugin(id)) continue;
			lifecycles.set(id, entry.lifecycle);
			const root = usableRoots.get(id);
			const existing = installed.find(summary => summary.id === id && !summary.shadowedBy);
			let state: NonNullable<CapabilityCandidate["plugin"]>["state"] = root
				? "ready"
				: existing
					? "disabled"
					: "absent";
			if (!root) {
				try {
					assertRuntimeRequirement(entry);
					if (entry.lifecycle.platforms && !entry.lifecycle.platforms.includes(process.platform))
						state = "unsupported-platform";
				} catch {
					state = "incompatible";
				}
			}
			candidates.set(id, {
				id: `plugin:${id}`,
				intent: (entry.description || entry.name).slice(0, 240),
				anchors: [
					entry.name,
					...(aliases[entry.name] ?? []),
					...(entry.keywords ?? []).filter(keyword => !genericKeywords.has(keyword.toLowerCase())),
				].slice(0, 16),
				plugin: {
					name: entry.name,
					marketplace: marketplace.name,
					state,
					revision: JSON.stringify(entry),
					scope: root?.scope ?? existing?.scope,
				},
			});
		}
	}
	for (const summary of installed) {
		if (
			isSupersededPlugin(summary.id) ||
			summary.shadowedBy ||
			candidates.has(summary.id) ||
			usableRoots.has(summary.id)
		)
			continue;
		const id = parsePluginId(summary.id);
		if (!id || !summary.entries[0]) continue;
		candidates.set(summary.id, {
			id: `plugin:${summary.id}`,
			intent: id.name,
			anchors: [id.name, ...(aliases[id.name] ?? [])],
			plugin: { ...id, state: "disabled", scope: summary.scope, revision: summary.entries[0].version },
		});
	}
	for (const root of usableRoots.values()) {
		signal?.throwIfAborted();
		const current = candidates.get(root.id) ?? {
			id: `plugin:${root.id}`,
			intent: root.plugin,
			anchors: [root.plugin, ...(aliases[root.plugin] ?? [])],
			plugin: {
				name: root.plugin,
				marketplace: root.marketplace,
				state: "ready" as const,
				scope: root.scope,
				revision: root.version,
			},
		};
		current.plugin = {
			...current.plugin!,
			revision: JSON.stringify([current.plugin?.revision, root.path, root.version]),
		};
		candidates.set(root.id, current);
		// Read readiness from the selected install. The catalog may already advertise a newer release.
		const manifest = await Bun.file(path.join(root.path, ".xcsh-plugin", "plugin.json"))
			.json()
			.catch(() => undefined);
		if (manifest?.name === root.plugin && manifest.version === root.version) {
			if (manifest.lifecycle) lifecycles.set(root.id, manifest.lifecycle);
			try {
				assertRuntimeRequirement(manifest);
				if (
					Array.isArray(manifest.lifecycle?.platforms) &&
					!manifest.lifecycle.platforms.includes(process.platform)
				)
					current.plugin = { ...current.plugin!, state: "unsupported-platform" };
			} catch {
				current.plugin = { ...current.plugin!, state: "incompatible" };
			}
		}
		if (current.plugin?.state !== "ready" || root.plugin === "artex") continue;
		const registered = references(root);
		const library = await readCapabilityLibrary(root);
		for (const entry of library ?? []) {
			if (!("capability" in entry)) continue;
			const reference = entry.capability;
			const resolved = registered.find(
				item =>
					item.kind === reference.kind &&
					(item.name === reference.name || item.name === `${root.plugin}:${reference.name}`),
			);
			if (!resolved) {
				logger.debug("Plugin classification capability is unavailable", { plugin: root.id, reference });
				continue;
			}
			candidates.set(`${root.id}:${entry.id}`, {
				...current,
				id: `${current.id}:${entry.id}`,
				intent: entry.intent,
				examples: entry.examples,
				anchors: [...current.anchors, entry.capability.name, reference.name],
				capability: resolved,
			});
		}
		if (!library) {
			for (const reference of registered) {
				candidates.set(`${root.id}:${reference.kind}:${reference.name}`, {
					...current,
					id: `${current.id}:${reference.kind}:${reference.name}`,
					intent: reference.name,
					anchors: [...current.anchors, reference.name],
					capability: reference,
				});
			}
		}
	}
	return {
		manager,
		roots: usableRoots,
		lifecycles,
		candidates: [...candidates.values()].filter(candidate => candidate.plugin?.name !== "artex"),
	};
}
