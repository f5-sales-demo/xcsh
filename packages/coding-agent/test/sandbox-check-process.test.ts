import { expect, test } from "bun:test";
import { sandboxCheckTimeouts, waitForSandboxCheckProcess } from "./helpers/sandbox-check-process";

test("only the first packaged Intel JSON check on Apple silicon gets the longer deadlines", () => {
	const binary = "/release/xcsh-darwin-x64";
	const ordinary = { processMs: 30_000, testMs: 40_000 };
	expect(sandboxCheckTimeouts(true, binary, "darwin", "arm64")).toEqual({ processMs: 60_000, testMs: 75_000 });
	expect(sandboxCheckTimeouts(false, binary, "darwin", "arm64")).toEqual(ordinary);
	expect(sandboxCheckTimeouts(true, binary, "darwin", "x64")).toEqual(ordinary);
	expect(sandboxCheckTimeouts(true, binary, "linux", "arm64")).toEqual(ordinary);
	expect(sandboxCheckTimeouts(true, "/release/xcsh-darwin-arm64", "darwin", "arm64")).toEqual(ordinary);
	expect(sandboxCheckTimeouts(true, undefined, "darwin", "arm64")).toEqual(ordinary);
});

async function withSignalFixture(
	graceful: boolean,
	check: (child: Bun.Subprocess<"ignore", "pipe", "pipe">) => Promise<void>,
) {
	const ready = Promise.withResolvers<void>();
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
			const { writeSync } = require("node:fs");
			const prefix = "xcsh sandbox check progress\\t";
			process.on("SIGTERM", () => {
				writeSync(2, prefix + "10 ms\\tfixture cleanup\\n");
				if (${graceful}) {
					writeSync(2, prefix + "11 ms\\tfixture cleanup complete\\n");
					writeSync(2, prefix + "12 ms\\tunknown-private-label\\n");
					process.exit(0);
				}
			});
			writeSync(2, prefix + "1 ms\\tsetup\\n");
			setInterval(() => {}, 1000);
			process.send("ready");
			`,
		],
		{ stdin: "ignore", stdout: "pipe", stderr: "pipe", ipc: () => ready.resolve() },
	);
	const timer = setTimeout(() => ready.reject(new Error("Signal fixture did not start")), 3000);
	try {
		await Promise.race([
			ready.promise,
			child.exited.then(code => {
				throw new Error(`Signal fixture exited before readiness with code ${code}`);
			}),
		]);
		clearTimeout(timer);
		await check(child);
	} finally {
		clearTimeout(timer);
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await child.exited;
	}
}

test.skipIf(process.platform === "win32")(
	"a child that cleans up and exits zero still fails its deadline",
	async () => {
		await withSignalFixture(true, async child => {
			await expect(waitForSandboxCheckProcess(child, "fixture", 25, 2000)).rejects.toThrow(
				/timed out.*Last phase: fixture cleanup complete \(11 ms\).*exit 0/,
			);
			expect(child.exitCode).toBe(0);
		});
	},
	6000,
);

test.skipIf(process.platform === "win32")(
	"force-kills and reaps a child that stays alive after SIGTERM",
	async () => {
		await withSignalFixture(false, async child => {
			await expect(waitForSandboxCheckProcess(child, "fixture", 25, 500)).rejects.toThrow(
				/timed out.*Last phase: fixture cleanup \(10 ms\).*SIGKILL/,
			);
			expect(child.signalCode).toBe("SIGKILL");
		});
	},
	6000,
);
