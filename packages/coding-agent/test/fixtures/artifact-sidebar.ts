import { mkdir } from "node:fs/promises";
import { join } from "node:path";

export const DOCUMENT_MARKER = "SIDEBAR DOCUMENT ONLY";
export const FULL_OUTPUT_MARKER = "SIDEBAR FINAL REDACTED EVENT";
export const FIXTURE_REPLY = "Read [📄 Artifact notes](notes.md), then [source range](sample.ts#L5-L7).";
export const FIXTURE_PATH = "/api/data/namespaces/fixture/app_security/events";

export async function writeArtifactSidebarFixture(root: string) {
	const agent = join(root, "agent");
	const extension = join(root, "provider.ts");
	const session = join(root, "session.jsonl");
	const id = crypto.randomUUID();
	const timestamp = new Date().toISOString();
	const rows = Array.from({ length: 10 }, (_, i) => ["2026-01-01", "WAF", "Observed", "Low", `fixture-${i}`, "—"]);
	const payload = Array.from({ length: 260 }, (_, i) => `Event ${i + 1} · Request ID fixture-${i} · Redacted`);
	const usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	await mkdir(agent);
	await mkdir(join(root, "session"));
	await Promise.all([
		Bun.write(
			join(agent, "config.yml"),
			'marketplace:\n  autoUpdate: "off"\nstartup:\n  checkUpdate: false\n  quiet: true\nsymbolPreset: unicode\ntui:\n  hyperlinks: "off"\n',
		),
		Bun.write(
			join(root, "notes.md"),
			`# Artifact notes\n\n${DOCUMENT_MARKER}\n\nOpen the [nested source](sample.ts:5:2).\n`,
		),
		Bun.write(
			join(root, "sample.ts"),
			Array.from({ length: 40 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join("\n"),
		),
		Bun.write(join(root, "session", "0.xcsh-security-events.log"), [...payload, FULL_OUTPUT_MARKER].join("\n")),
		Bun.write(
			extension,
			`export default function (pi) {
			pi.on("session_start", (_event, ctx) => ctx.ui.setEditorText("/DRAFT-PRESERVE"));
		}`,
		),
		Bun.write(
			session,
			`${[
				{ type: "session", version: 3, id, cwd: root, timestamp },
				...[
					{ role: "user", content: [{ type: "text", text: "Open the fixture." }] },
					{
						role: "assistant",
						api: "sidebar-fixture",
						provider: "sidebar-fixture",
						model: "model",
						usage,
						stopReason: "toolUse",
						content: [
							{
								type: "toolCall",
								id: "fixture-events",
								name: "xcsh_api",
								arguments: { method: "GET", path: FIXTURE_PATH },
							},
						],
					},
					{
						role: "toolResult",
						toolCallId: "fixture-events",
						toolName: "xcsh_api",
						isError: false,
						content: [{ type: "text", text: "260 redacted test events returned" }],
						details: {
							status: 200,
							resolvedPath: FIXTURE_PATH,
							securityEvents: {
								rows,
								returned: 260,
								matching: 260,
								undecodable: 0,
								more: false,
								artifactUrl: `artifact://0?session=${id}`,
							},
						},
					},
					{
						role: "assistant",
						api: "sidebar-fixture",
						provider: "sidebar-fixture",
						model: "model",
						usage,
						stopReason: "stop",
						content: [{ type: "text", text: FIXTURE_REPLY }],
					},
				].map((message, index) => ({
					type: "message",
					id: String(index + 1).padStart(8, "0"),
					parentId: index ? String(index).padStart(8, "0") : null,
					timestamp,
					message: { ...message, timestamp: Date.now() + index },
				})),
			]
				.map(entry => JSON.stringify(entry))
				.join("\n")}\n`,
		),
	]);
	return {
		session,
		args: [
			"--session",
			session,
			"--no-extensions",
			"--extension",
			extension,
			"--no-skills",
			"--no-lsp",
			"--no-tools",
			"--no-memories",
		],
		env: {
			PATH: process.env.PATH,
			HOME: root,
			USERPROFILE: root,
			TERM: "xterm-256color",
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
	const fixture = await writeArtifactSidebarFixture(process.argv[2]!);
	console.log(JSON.stringify(fixture));
}
