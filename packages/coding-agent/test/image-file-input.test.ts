import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@f5-sales-demo/pi-utils";
import { imagePathsFromPaste } from "../src/modes/components/image-file-input";

describe("pasted image paths", () => {
	it("recognizes quoted, escaped and batched paths while preserving ordinary text", async () => {
		const directory = TempDir.createSync("xcsh-image-paths-");
		try {
			for (const name of ["two words.png", "plain.jpg"])
				await Bun.write(path.join(directory.path(), name), "fixture");
			for (const text of ['"two words.png"', "'two words.png'", "two words.png", "two\\ words.png"])
				expect(imagePathsFromPaste(text, directory.path())).toEqual(["two words.png"]);
			expect(imagePathsFromPaste('"two words.png" plain.jpg', directory.path())).toEqual([
				"two words.png",
				"plain.jpg",
			]);
			for (const text of ["Explain plain.jpg", "plain.jpg missing.png", "missing.png", '"plain.jpg', "hello world"])
				expect(imagePathsFromPaste(text, directory.path())).toEqual([]);
		} finally {
			await directory.remove();
		}
	});
});
