import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { InspectorFiles } from "../src/modes/components/image-inspector-files";

describe("external inspection files", () => {
	it("uses private encoding-correct files and releases failed launches", async () => {
		let filename!: string;
		const files = new InspectorFiles(
			async file => {
				filename = file;
				return false;
			},
			async () => false,
		);
		try {
			await files.open({ id: "fixture", label: "fixture", mimeType: "image/jpeg", data: "AA==" });
			expect(filename.endsWith(".jpg")).toBe(true);
			expect((await fs.stat(filename)).mode & 0o777).toBe(0o600);
			expect((await fs.stat(path.dirname(filename))).mode & 0o777).toBe(0o700);
		} finally {
			await files.close();
		}
		expect(await Bun.file(filename).exists()).toBe(false);
	});
});
