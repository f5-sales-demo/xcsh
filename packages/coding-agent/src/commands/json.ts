import { readFile } from "node:fs/promises";
import { Args, CliUsageError, Command, Flags } from "@f5-sales-demo/pi-utils/cli";

function pointer(value: string): string[] {
	if (value === "") return [];
	if (!value.startsWith("/") || /~(?![01])/.test(value)) throw new CliUsageError("Invalid JSON Pointer.");
	return value
		.slice(1)
		.split("/")
		.map(token => token.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function resolve(value: unknown, tokens: string[]): unknown {
	for (const token of tokens) {
		if (value === null || typeof value !== "object" || !Object.hasOwn(value, token)) return undefined;
		if (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(token)) return undefined;
		value = (value as Record<string, unknown>)[token];
	}
	return value;
}

function equalJson(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	const entries = Object.entries(a);
	return (
		entries.length === Object.keys(b).length &&
		entries.every(([key, value]) => Object.hasOwn(b, key) && equalJson(value, (b as Record<string, unknown>)[key]))
	);
}

export function filterJson(input: unknown, where: string, expected: unknown, array = ""): unknown[] {
	const field = pointer(where);
	const entries = resolve(input, pointer(array));
	if (!Array.isArray(entries)) throw new CliUsageError("The selected JSON value must be an array.");
	return entries.filter(entry => equalJson(resolve(entry, field), expected));
}

function parseJson(value: string, source: string): unknown {
	try {
		return JSON.parse(value);
	} catch {
		throw new CliUsageError(`Invalid JSON in ${source}.`);
	}
}

export default class Json extends Command {
	static description = "Filter an array using typed JSON equality";
	static args = {
		action: Args.string({ required: true, options: ["filter"] }),
		file: Args.string({ description: "Input file, or - for stdin (default)" }),
	};
	static flags = {
		where: Flags.string({ required: true, description: "JSON Pointer evaluated against each array entry" }),
		equals: Flags.string({ required: true, description: "JSON value to match" }),
		array: Flags.string({ description: "JSON Pointer to the input array" }),
	};

	async run(): Promise<void> {
		for (let index = 0; index < this.argv.length && this.argv[index] !== "--"; index++) {
			const value = this.argv[index + 1];
			if (this.argv[index] === "--equals" && value && /^-\d/.test(value))
				this.argv.splice(index, 2, `--equals=${value}`);
		}
		const { args, flags } = await this.parse(Json);
		const expected = parseJson(flags.equals!, "--equals");
		const text = args.file && args.file !== "-" ? await readFile(args.file, "utf8") : await Bun.stdin.text();
		const entries = filterJson(parseJson(text, "input"), flags.where!, expected, flags.array);
		process.stdout.write(`${JSON.stringify(entries)}\n`);
	}
}
