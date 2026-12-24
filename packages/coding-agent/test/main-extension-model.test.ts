import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateModelsYml } from "../src/config/auto-config";
import { liteLLMGateway } from "../src/config/litellm-audit";
import { seedLiteLLMQualifications } from "./helpers/litellm-qualification";

test.each([
	{ selection: ["--model", "cli-fixture/model"] },
	{ selection: ["--provider", "cli-fixture", "--model", "model"] },
	{ selection: ["--model-family", "cli-fixture/model"] },
])(
	"CLI rejects an extension model that has no registered family: %j",
	async ({ selection }) => {
		const dir = await mkdtemp(join(tmpdir(), "xcsh-extension-model-"));
		try {
			const extension = join(dir, "provider.ts");
			await Bun.write(
				extension,
				`
export default function (pi) {
 pi.registerProvider("cli-fixture", {
  baseUrl: "http://127.0.0.1/unused", apiKey: "fixture-key", api: "cli-fixture",
  models: [{ id: "model", name: "CLI fixture", reasoning: false, input: ["text"],
   cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1024 }],
  streamSimple(model) {
   const message = { role: "assistant", content: [{ type: "text", text: "EXTENSION-MODEL" }],
    api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
     cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
   return { async *[Symbol.asyncIterator]() { yield { type: "done", reason: "stop", message }; },
    result: () => Promise.resolve(message) };
  }
 });
}
`,
			);
			const child = Bun.spawn(
				[
					process.execPath,
					join(import.meta.dir, "../src/cli.ts"),
					"--no-extensions",
					"--extension",
					extension,
					"--no-tools",
					"--no-lsp",
					"--no-memories",
					"--no-skills",
					"--no-session",
					...selection,
					"--print",
					"Fixture response",
				],
				{
					cwd: dir,
					env: { ...process.env, PI_CODING_AGENT_DIR: join(dir, "agent"), XCSH_PROFILE_DISCOVERY: "0" },
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			const deadline = setTimeout(() => child.kill(), 15000);
			try {
				const [stdout, stderr, code] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				expect(code).not.toBe(0);
				expect(stderr).toContain("--model-family");
				expect(stdout).not.toContain("EXTENSION-MODEL");
			} finally {
				clearTimeout(deadline);
				if (child.exitCode === null) child.kill();
				await child.exited;
			}
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	},
	20000,
);

test("CLI gives recovery guidance when an explicitly requested LiteLLM family lacks qualified routes", async () => {
	const dir = await mkdtemp(join(tmpdir(), "xcsh-cli-family-"));
	const models = ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"];
	const requests: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			requests.push(`${request.method} ${new URL(request.url).pathname}`);
			return Response.json({ data: models.map(id => ({ id, mode: "chat" })) });
		},
	});
	try {
		const profile = join(dir, "agent");
		await mkdir(profile);
		const gateway = server.url.origin;
		const key = "synthetic-test-key";
		await Bun.write(
			join(profile, "models.yml"),
			generateModelsYml(gateway, { apiBasePath: "/api/v1", apiKeyLiteral: key }),
		);
		seedLiteLLMQualifications(profile, liteLLMGateway(`${gateway}/api/v1`, key), [models[0]]);
		const child = Bun.spawn(
			[
				process.execPath,
				join(import.meta.dir, "../src/cli.ts"),
				"--model-family",
				"litellm/anthropic",
				"--no-session",
				"--no-extensions",
				"--no-memories",
				"--no-skills",
				"--no-lsp",
				"--print",
				"Fixture response",
			],
			{
				cwd: dir,
				env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: profile, XCSH_PROFILE_DISCOVERY: "0" },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const deadline = setTimeout(() => child.kill(), 15000);
		try {
			const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
			expect(stderr).toContain("no live agent-qualified route for Sonnet, Opus");
			expect(stderr).toContain("xcsh models audit --provider litellm");
			expect(stderr).not.toContain("Uncaught Exception");
			expect(code).toBe(2);
			expect(requests.length).toBeGreaterThan(0);
			expect(requests.every(request => request.startsWith("GET ") && request.endsWith("/models"))).toBe(true);
		} finally {
			clearTimeout(deadline);
			if (child.exitCode === null) child.kill();
			await child.exited;
		}
	} finally {
		await server.stop(true);
		await rm(dir, { recursive: true, force: true });
	}
}, 20_000);

test("RPC replies to a rejected family selection with the caller's request ID", async () => {
	const dir = await mkdtemp(join(tmpdir(), "xcsh-rpc-family-"));
	try {
		const child = Bun.spawn(
			[
				process.execPath,
				join(import.meta.dir, "../src/cli.ts"),
				"--mode",
				"rpc",
				"--no-session",
				"--no-extensions",
				"--no-memories",
				"--no-lsp",
			],
			{
				cwd: dir,
				env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: join(dir, "agent") },
				stdin: new Blob(['{"type":"set_model_family","id":"rejected-family","family":"fixture/standalone"}\n']),
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const timeout = setTimeout(() => child.kill(), 15_000);
		try {
			const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
			expect(code).toBe(0);
			expect(
				stdout
					.trim()
					.split("\n")
					.map(line => JSON.parse(line)),
			).toContainEqual({
				type: "response",
				id: "rejected-family",
				command: "set_model_family",
				success: false,
				error: "Select a registered model family.",
			});
		} finally {
			clearTimeout(timeout);
			if (child.exitCode === null) child.kill();
			await child.exited;
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 20_000);
