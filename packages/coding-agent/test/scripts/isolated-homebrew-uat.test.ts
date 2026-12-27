import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";

describe("isolated Homebrew UAT", () => {
	it("keeps the isolated Homebrew environment on internal storage and runs recycle from the shell", async () => {
		const isolated = await fs.readFile(
			path.join(import.meta.dir, "../../../../", "scripts/ci-verify-isolated-homebrew.sh"),
			"utf8",
		);
		expect(isolated).toContain("mktemp -d /private/var/tmp/xcsh-homebrew.XXXXXXXX");
		expect(isolated).toContain('SQLITE_TMPDIR="$TMPDIR"');
		expect(isolated).toContain('cd "$scratch"');
		expect(isolated).toContain("export XCSH_UAT_SEPARATE_POSTFLIGHT=1");
		expect(isolated).not.toContain("hdiutil attach");

		const script = await fs.readFile(
			path.join(import.meta.dir, "../../../../scripts/ci-verify-homebrew-cask.sh"),
			"utf8",
		);
		expect(script).toContain("|| stage_cask_for_separate_postflight; } &&");
		expect(script).toContain('brew install --cask "$cask"');
		expect(script).toContain('"$installed_link" chrome recycle');
		expect(script).toContain('"$installed_link" office recycle');
	});
});
