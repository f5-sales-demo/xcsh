import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("../../scripts/bun-test-guarded.ts", import.meta.url));
const sessionResume = "test/cli/session-resume.test.ts";
const otherSerialTests = [
	"test/remote-control/command.test.ts",
	"test/update-cli.test.ts",
	"test/remote-control/supervisor-process.test.ts",
	"test/model-selector-registry-integration.test.ts",
	"test/interactive-mode-plan-review.test.ts",
];

describe("guarded TypeScript test runner", () => {
	it("serial-fences external-process and live-discovery test files", async () => {
		const source = await readFile(runner, "utf8");
		for (const file of [sessionResume, ...otherSerialTests]) expect(source).toContain(file);
	});

	it("runs the CLI session-resume fixture once after the parallel tests", async () => {
		const root = await mkdtemp(join(tmpdir(), "xcsh-guarded-test-runner-"));
		const writeTest = async (filename: string, testBody: string) => {
			const target = join(root, filename);
			await mkdir(dirname(target), { recursive: true });
			await Bun.write(target, `import { expect, test } from "bun:test";\n${testBody}`);
		};
		try {
			await writeTest(
				"test/parallel.test.ts",
				`test("initial parallel tranche", async () => {
					const deadline = Date.now() + 750;
					while (Date.now() < deadline && !(await Bun.file("resume.started").exists())) await Bun.sleep(15);
					await Bun.write("parallel.finished", "done");
				});`,
			);
			await writeTest(
				sessionResume,
				`import { appendFileSync } from "node:fs";
				test("resume follows the parallel tranche", async () => {
					const parallelFinished = await Bun.file("parallel.finished").exists();
					appendFileSync("resume.started", "one invocation\\n");
					expect(parallelFinished).toBe(true);
				});`,
			);
			for (const file of otherSerialTests)
				await writeTest(file, 'test("existing serial fixture", () => expect(true).toBe(true));');
			const result = Bun.spawnSync([process.execPath, runner, "--parallel=2", "--max-concurrency=2"], {
				cwd: root,
				stdout: "pipe",
				stderr: "pipe",
				timeout: 12_000,
			});
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			expect(await readFile(join(root, "resume.started"), "utf8")).toBe("one invocation\n");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}, 15_000);
});
