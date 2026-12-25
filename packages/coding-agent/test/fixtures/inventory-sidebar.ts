import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { consoleInventoryRoutes, newConsoleInventoryQuery } from "../../src/services/console-inventory";
import { INVENTORY_TRANSCRIPT, type InventoryCard } from "../../src/services/http-load-balancer-inventory";

export const INVENTORY_HEADING = "Console inventory fixture";
export const SHARED_POOL = "qa-pool";
export const RESOURCE_PLACEHOLDER = "Resource details will appear here.";

export async function writeInventorySidebarFixture(root: string, includeOverflow = false) {
	const agent = join(root, "agent");
	const session = join(root, "session.jsonl");
	const timestamp = new Date().toISOString();
	const origin = consoleInventoryRoutes().find(route => route.label === "Origin Pools")!;
	const card: InventoryCard = {
		version: 1,
		id: "inventory-fixture",
		scope: "fixture-context",
		tenant: "example-corp",
		title: INVENTORY_HEADING,
		breadcrumbs: [],
		query: {
			...newConsoleInventoryQuery(origin),
			namespaceScope: "all",
			columns: ["name", "description"],
			customColumns: true,
		},
		rows: [
			[SHARED_POOL, "Primary fixture"],
			[SHARED_POOL, "Secondary fixture"],
		],
		rowNamespaces: ["demo-a", "demo-b"],
		rowConfigurations: [{ spec: { port: 8443 } }, { spec: { port: 9443 } }],
		matched: 2,
		examined: 2,
		unclassified: 0,
		incomplete: false,
	};
	if (includeOverflow) {
		for (const label of ["cedar", "maple", "birch"]) {
			card.rows.push([label, "Extra fixture"]);
			card.rowNamespaces!.push("demo-b");
			card.rowConfigurations!.push(null);
		}
		card.matched = card.examined = card.rows.length;
	}
	await mkdir(agent);
	await Promise.all([
		Bun.write(
			join(agent, "config.yml"),
			'marketplace:\n  autoUpdate: "off"\nstartup:\n  checkUpdate: false\n  quiet: true\ntui:\n  hyperlinks: "off"\n',
		),
		Bun.write(
			session,
			[
				{ type: "session", version: 3, id: crypto.randomUUID(), cwd: root, timestamp },
				{
					type: "custom_message",
					id: "00000001",
					parentId: null,
					timestamp,
					customType: INVENTORY_TRANSCRIPT,
					content: "",
					display: true,
					details: card,
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n") + "\n",
		),
	]);
	return {
		args: ["--session", session, "--no-extensions", "--no-skills", "--no-lsp", "--no-tools", "--no-memories"],
		env: {
			PATH: process.env.PATH,
			HOME: root,
			USERPROFILE: root,
			TERM: process.env.TERM ?? "xterm-256color",
			XDG_CONFIG_HOME: join(root, "config"),
			XDG_CACHE_HOME: join(root, "cache"),
			XDG_DATA_HOME: join(root, "data"),
			XDG_STATE_HOME: join(root, "state"),
			XDG_RUNTIME_DIR: root,
			PI_CODING_AGENT_DIR: agent,
			XCSH_PROFILE_DISCOVERY: "0",
		},
	};
}

if (import.meta.main) {
	const root = process.argv[2]!;
	const fixture = await writeInventorySidebarFixture(root, true);
	const cli = join(import.meta.dir, "../../src/cli.ts");
	process.exit(
		await Bun.spawn([process.execPath, cli, ...fixture.args], {
			cwd: root,
			env: fixture.env,
			stdout: "inherit",
			stdin: "inherit",
			stderr: "inherit",
		}).exited,
	);
}
