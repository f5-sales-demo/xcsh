import { Settings } from "../config/settings";
import { createTools } from "../tools";
import type { PythonTool } from "../tools/python";
import { pythonBackend } from "./bundled-python";

export async function smokePackagedPython(): Promise<void> {
	const settings = Settings.isolated();
	const cwd = process.cwd();
	const backend = pythonBackend(settings.get("python.backend"));
	const [tool] = (await createTools(
		{ cwd, hasUI: false, settings, getSessionFile: () => null, getSessionSpawns: () => null },
		["python"],
	)) as PythonTool[];
	if (tool?.name !== "python") throw Error("The packaged Python tool did not register.");
	const run = async (cells: string[]) =>
		tool.execute("python-package-smoke", { cells: cells.map(code => ({ code })) });
	const text = (result: Awaited<ReturnType<typeof run>>) =>
		result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
	const first = await run([
		"import json, sqlite3; _xcsh_probe = sqlite3.connect(':memory:').execute('select 42').fetchone()[0]",
		"print(json.dumps({'sqlite': _xcsh_probe, 'utf8': 'é'}, ensure_ascii=False))",
	]);
	if (first.details?.isError || !text(first).includes('{"sqlite": 42, "utf8": "é"}'))
		throw Error("The packaged Python tool did not preserve SQLite and JSON state between cells.");
	const second = await run(["print('state=' + str(globals().get('_xcsh_probe', 'fresh')))"]);
	if (second.details?.isError || !text(second).includes(backend === "jupyter" ? "state=42" : "state=fresh"))
		throw Error("The packaged Python tool did not honor the configured state lifetime.");
	const controller = new AbortController();
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		const cancelled = await tool.execute(
			"python-package-cancel",
			{ cells: [{ code: "import time; time.sleep(15)" }] },
			controller.signal,
			update => {
				if (!timeout && update.details?.cells?.[0]?.status === "running") {
					timeout = setTimeout(() => controller.abort(), 250);
				}
			},
		);
		if (!cancelled.details?.isError || !/abort|cancel/i.test(text(cancelled)))
			throw Error("The packaged Python tool did not report cancellation.");
	} finally {
		clearTimeout(timeout);
	}

	process.stdout.write(`xcsh packaged Python smoke passed (${backend})\n`);
}
