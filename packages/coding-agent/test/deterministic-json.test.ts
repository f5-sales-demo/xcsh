import { expect, test } from "bun:test";
import { filterJson } from "../src/commands/json";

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
