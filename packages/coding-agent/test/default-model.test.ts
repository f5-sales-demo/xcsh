import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_MODEL_ROLE_VALUE, generateConfigYml, healConfigYmlModelRoles } from "../src/config/auto-config";
import { Settings } from "../src/config/settings";
import { DEFAULT_MODEL_ROLE } from "../src/config/settings-schema";

/**
 * The benchmark-selected production role is binary-baked so a fresh install
 * needs no config.yml. A leaked benchmark-only default must self-heal instead
 * of dropping xcsh into the catalog-wide fallback.
 */
describe("xcsh production model defaults", () => {
	let dir: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-default-model-"));
	});
	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	test("uses the latest eligible Terra at medium effort by default", () => {
		expect(DEFAULT_MODEL_ROLE).toBe("litellm/latest-terra:medium");
		expect(DEFAULT_MODEL_ROLE_VALUE).toBe(DEFAULT_MODEL_ROLE);
		const settings = Settings.isolated();
		expect(settings.getModelRole("default")).toBe(DEFAULT_MODEL_ROLE);
	});

	test("uses the latest Luna for fast work and Sol for slow work and planning", () => {
		const settings = Settings.isolated();
		expect(settings.getModelRole("smol")).toBe("litellm/latest-luna:low");
		expect(settings.getModelRole("slow")).toBe("litellm/latest-sol:high");
		expect(settings.getModelRole("plan")).toBe("litellm/latest-sol:high");
	});

	test("does not persist the binary model default in generated config", () => {
		const yml = generateConfigYml();
		expect(yml).not.toContain("modelRoles:");
		expect(yml).not.toContain("gpt-5.6-terra");
		expect(yml).toContain("providers:");
	});

	test("repairs an unresolvable benchmark model role to the production default", () => {
		const cfg = path.join(dir, "config.yml");
		fs.writeFileSync(cfg, "modelRoles:\n  default: bench-instant/bench-instant\nproviders:\n  image: openai\n");
		healConfigYmlModelRoles(cfg);
		const out = fs.readFileSync(cfg, "utf-8");
		expect(out).toContain("default: litellm/latest-terra:medium");
		expect(out).not.toContain("bench-instant");
		expect(out).toContain("providers:");
	});

	test("leaves config without model roles untouched", () => {
		const cfg = path.join(dir, "config.yml");
		fs.writeFileSync(cfg, "providers:\n  image: openai\n");
		healConfigYmlModelRoles(cfg);
		expect(fs.readFileSync(cfg, "utf-8")).toBe("providers:\n  image: openai\n");
	});

	test("leaves an intentional user default untouched", () => {
		const cfg = path.join(dir, "config.yml");
		fs.writeFileSync(cfg, "modelRoles:\n  default: anthropic/claude-sonnet-4-6\n");
		healConfigYmlModelRoles(cfg);
		expect(fs.readFileSync(cfg, "utf-8")).toContain("default: anthropic/claude-sonnet-4-6");
	});
});
