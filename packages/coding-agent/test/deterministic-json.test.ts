import { expect, test, vi } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Json, { filterJson } from "../src/commands/json";

test("compares typed JSON and preserves input order", () => {
	const input = [{ id: 1, x: null }, { id: 2 }, { id: 3, x: "null" }, { id: 4, x: null }];
	expect(filterJson(input, "/x", null)).toEqual([input[0], input[3]]);
	expect(filterJson(input, "/x", "null")).toEqual([input[2]]);
});

test("resolves escaped pointers, array indices, and own properties", () => {
	expect(filterJson({ "a/b": [{ "~": [7] }] }, "/~0/0", 7, "/a~1b")).toEqual([{ "~": [7] }]);
	expect(filterJson([["a"]], "/00", "a")).toEqual([]);
	expect(filterJson([{}], "/constructor", null)).toEqual([]);
	expect(filterJson([{ b: 1, a: 2 }], "", { a: 2, b: 1 })).toEqual([{ b: 1, a: 2 }]);
	expect(() => filterJson([], "/~2", null)).toThrow("JSON Pointer");
	expect(() => filterJson({}, "", null)).toThrow("array");
});

test("accepts negative JSON numbers as a separate flag argument", async () => {
	const dir = await mkdtemp(join(tmpdir(), "xcsh-json-test-"));
	const file = join(dir, "input.json");
	const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	try {
		await writeFile(file, '[{"id":1,"x":-2},{"id":2,"x":"-2"}]');
		await new Json(["filter", file, "--where", "/x", "--equals", "-2"], {
			bin: "xcsh",
			version: "test",
			commands: new Map(),
		}).run();
		expect(write).toHaveBeenCalledWith('[{"id":1,"x":-2}]\n');
	} finally {
		write.mockRestore();
		await rm(dir, { recursive: true, force: true });
	}
});
