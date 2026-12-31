import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseModelProviderCommand } from "../src/routing/model-provider-command";

describe("model provider commands", () => {
	it("lists by default and accepts only registered family IDs", () => {
		expect(parseModelProviderCommand([], "shell")).toEqual({ action: "list", json: false });
		expect(parseModelProviderCommand(["apply", "openai-codex/openai"], "slash")).toEqual({
			action: "apply",
			family: "openai-codex/openai",
		});
		expect(() => parseModelProviderCommand(["apply", "gpt-6.1-terra"], "shell")).toThrow("family");
	});

	it("checks options before opening a connection", () => {
		expect(parseModelProviderCommand(["login", "openai", "--device-auth"], "shell")).toEqual({
			action: "login",
			provider: "openai",
			options: { method: "device" },
		});
		expect(() => parseModelProviderCommand(["login", "litellm", "--project", "sample-project"], "shell")).toThrow();
		expect(() => parseModelProviderCommand(["login", "abliteration", "--api-key-stdin"], "slash")).toThrow();
		expect(() =>
			parseModelProviderCommand(["login", "openai", "--device-auth", "--browser-auth"], "shell"),
		).toThrow();
		expect(() => parseModelProviderCommand(["login", "abliteration", "--api-key-env", "--help"], "shell")).toThrow();
	});

	it("requires confirmation for shell removal and lets the TUI ask for it", () => {
		expect(() => parseModelProviderCommand(["remove", "google-vertex"], "shell")).toThrow("--confirm");
		expect(parseModelProviderCommand(["remove", "google-vertex"], "slash")).toEqual({
			action: "remove",
			provider: "google-vertex",
			confirmed: false,
		});
	});
});

it("uses the shell entry point for piped login, catalog refresh, persisted apply, and confirmed removal", async () => {
	const task = await mkdtemp(join(tmpdir(), "xcsh-model-cli-"));
	const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
	const preload = join(task, "catalog.ts");
	const key = "ak_fixture_provider_key";
	await Bun.write(
		preload,
		`
const catalog = ["abliterated-model-large-flash", "abliterated-model-large-flash-v2", "abliterated-model-large-v2", "arlen-1"].map(id => ({
	id,
	is_ready: true,
	input_modalities: ["text", "image"],
	access: { available: true, locked: false },
	context_length: 150000,
	max_output_length: 20000,
}));
globalThis.fetch = Object.assign(async (input, init) => {
	if (String(input) !== "https://api.abliteration.ai/v1/models") throw new Error("Unexpected fixture request");
	if (new Headers(init?.headers).get("authorization") !== "Bearer ${key}")
		return Response.json({ error: { message: "Fixture key rejected" } }, { status: 401 });
	return Response.json({ data: catalog });
}, { preconnect() {} });
`,
	);
	const run = async (args: string[], input?: string) => {
		const child = Bun.spawn([process.execPath, "--preload", preload, cli, "models", ...args], {
			cwd: task,
			env: {
				PATH: process.env.PATH,
				HOME: task,
				XDG_CONFIG_HOME: join(task, "config"),
				XDG_CACHE_HOME: join(task, "cache"),
				PI_CODING_AGENT_DIR: join(task, "profile"),
				FIXTURE_BAD_API_KEY: "ak_fixture_rejected_key",
			},
			stdin: input === undefined ? "ignore" : new Blob([input]),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [code, output, error] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(output + error).not.toContain(key);
		expect(output + error).not.toContain("ak_fixture_rejected_key");
		return { code, output, error };
	};
	try {
		const help = await run(["login", "--help"]);
		expect(help.output).toContain("--api-key-stdin");
		expect(help.output).toContain("--device-auth");
		const login = await run(["login", "abliteration", "--api-key-stdin"], `${key}\n`);
		expect(login).toMatchObject({ code: 0, output: expect.stringContaining("Saved the Abliteration") });
		const rejected = await run(["login", "abliteration", "--api-key-env", "FIXTURE_BAD_API_KEY"]);
		expect(rejected.code).toBe(1);
		expect((await run(["refresh", "abliteration"])).code).toBe(0);
		expect((await run(["apply", "abliteration/abliteration"])).code).toBe(0);
		expect(JSON.parse((await run(["list", "--json"])).output)).toMatchObject({
			savedFamily: "abliteration/abliteration",
			connections: expect.arrayContaining([expect.objectContaining({ id: "abliteration", saved: true })]),
		});
		expect((await run(["remove", "abliteration"])).code).toBe(2);
		expect((await run(["remove", "abliteration", "--confirm"])).code).toBe(0);
		expect(JSON.parse((await run(["list", "--json"])).output)).toMatchObject({
			savedFamily: "none",
			connections: expect.arrayContaining([expect.objectContaining({ id: "abliteration", saved: false })]),
		});
	} finally {
		await rm(task, { recursive: true, force: true });
	}
}, 60000);
