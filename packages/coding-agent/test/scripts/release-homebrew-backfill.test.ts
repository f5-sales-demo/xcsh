import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = path.resolve(import.meta.dir, "../../../..");
const workflowPath = path.join(root, ".github/workflows/release-homebrew-backfill.yml");

describe("release Homebrew backfill workflow contract", () => {
	it("binds the immutable tag to the original successful source jobs", async () => {
		const workflow = await fs.readFile(workflowPath, "utf8");
		expect(workflow).toContain("workflow_dispatch:");
		expect(workflow).toContain("tag:");
		expect(workflow).toContain("source_run_id:");
		expect(workflow).toContain('.event == "push" and .head_branch == $tag and .head_sha == $tag_sha');
		expect(workflow).toContain(
			'bash scripts/ci-qualify-release-source.sh "$REPOSITORY" "$SOURCE_RUN_ID" "$last_attempt"',
		);

		expect(workflow).toContain(".immutable == true");
	});

	it("reconciles the cask from the immutable macOS archive format for that version", async () => {
		const workflow = await fs.readFile(workflowPath, "utf8");
		expect(workflow).toContain("path: .release-source");
		expect(workflow).toContain("extension=zip");
		expect(workflow).toContain("usesStapledHomebrew(process.argv[1])");
		expect(workflow).toContain("extension=dmg");
		expect(workflow).toContain('--pattern "xcsh-darwin-*.$extension"');
		expect(workflow).toContain("cp scripts/ci-release-homebrew.ts .release-source/scripts/ci-release-homebrew.ts");
		expect(workflow).toMatch(/RELEASE_TAG: \$\{\{ inputs\.tag \}\}/);
		expect(workflow).toContain('GITHUB_REF_NAME="$RELEASE_TAG" bun scripts/ci-release-homebrew.ts --update-tap');
		expect(workflow).not.toMatch(/GITHUB_REF_NAME: \$\{\{ inputs\.tag \}\}/);
		expect(workflow).toContain("RELEASE_TOKEN");
		expect(workflow).not.toContain("NPM_TOKEN");
		expect(workflow).not.toContain("ci-release-publish.ts");
	});

	it("verifies a pinned tap revision without publishing to the tap", async () => {
		const workflow = await fs.readFile(workflowPath, "utf8");
		expect(workflow).toContain("published_tap_commit:");
		const skipForPublishedTap = "if: inputs.published_tap_commit == ''";
		for (const step of [
			"Download immutable macOS Homebrew archives",
			"Overlay trusted Homebrew publisher",
			"Reconcile Homebrew tap",
		]) {
			expect(workflow).toContain(`- name: ${step}\n        ${skipForPublishedTap}`);
		}
		expect(workflow).toContain("PUBLISHED_TAP_COMMIT: $" + "{{ inputs.published_tap_commit }}");
		expect(workflow).toContain('PUBLISHED_TAP_COMMIT="$PUBLISHED_TAP_COMMIT"');
	});

	it("runs the existing no-sudo UAT on arm64 and Intel macOS", async () => {
		const workflow = await fs.readFile(workflowPath, "utf8");
		expect(workflow).toContain("os: macos-26-intel");
		expect(workflow).toContain("arch: x64");
		expect(workflow).toContain("os: xcode-27");
		expect(workflow).toContain("arch: arm64");
		expect(workflow).not.toContain('          cd "$UAT_HOME"');
		expect(workflow).toContain('sudo -H -u "$UAT_USER" env');
		expect(workflow).toContain("path: .controller");
		expect(workflow).toContain(".controller/scripts/ci-macos-uat-user.sh");
		expect(workflow).toContain(".controller/scripts/ci-verify-homebrew-cask.sh");
		expect(workflow).toContain(".controller/scripts/ci-homebrew-upgrade-fixture.sh");
		const uatStart = workflow.indexOf("verify-homebrew-install:");
		const tagCheckout = workflow.indexOf("ref: $" + "{{ inputs.tag }}", uatStart);
		const controllerCheckout = workflow.indexOf("path: .controller", uatStart);
		const verifierCopy = workflow.indexOf(".controller/scripts/ci-verify-homebrew-cask.sh", uatStart);
		expect(tagCheckout).toBeGreaterThan(uatStart);
		expect(controllerCheckout).toBeGreaterThan(tagCheckout);
		expect(verifierCopy).toBeGreaterThan(controllerCheckout);
		expect(workflow).toContain(
			"XCSH_UAT_AGENT_VERIFIER: $" + "{{ github.workspace }}/scripts/installed_agent_e2e.py",
		);
		expect(workflow).toContain("sudo cp -R scripts/installed_agent_acceptance");

		expect(workflow).toContain('RELEASE_ARCH="$RELEASE_ARCH"');
		expect(workflow).toContain('PATH="$UAT_BREW_PREFIX/bin:/usr/bin:/bin:/usr/sbin:/sbin"');
		const command = /\/bin\/bash -c '([^']+)' _ "\$UAT_HOME"/.exec(workflow)?.[1];
		expect(command).toBeDefined();
		const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh UAT home "));
		try {
			await fs.writeFile(path.join(temporary, "ci-verify-homebrew-cask.sh"), 'printf "%s" "$PWD"');
			const process = Bun.spawn(["/bin/bash", "-c", command!, "_", temporary], { stdout: "pipe", stderr: "pipe" });
			expect(await process.exited).toBe(0);
			expect(await new Response(process.stdout).text()).toBe(temporary);
		} finally {
			await fs.rm(temporary, { recursive: true, force: true });
		}
	});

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
