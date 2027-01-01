import { afterEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import {
	getXCSHConfigDir,
	getXCSHDefaultLoginProfilePath,
	getXCSHLoginProfilePath,
	getXCSHLoginProfilesDir,
} from "../src/dirs";

describe("XCSH XDG path helpers", () => {
	const originalXdgConfig = process.env.XDG_CONFIG_HOME;

	afterEach(() => {
		if (originalXdgConfig === undefined) {
			delete process.env.XDG_CONFIG_HOME;
		} else {
			process.env.XDG_CONFIG_HOME = originalXdgConfig;
		}
	});

	describe("getXCSHConfigDir", () => {
		it("returns ~/.config/xcsh when XDG_CONFIG_HOME is not set", () => {
			delete process.env.XDG_CONFIG_HOME;
			const expected = path.join(os.homedir(), ".config", "xcsh");
			expect(getXCSHConfigDir()).toBe(expected);
		});

		it("returns $XDG_CONFIG_HOME/xcsh when XDG_CONFIG_HOME is set", () => {
			process.env.XDG_CONFIG_HOME = "/custom/config";
			expect(getXCSHConfigDir()).toBe("/custom/config/xcsh");
		});
		it("ignores relative XDG_CONFIG_HOME so a project cannot relocate the store", () => {
			process.env.XDG_CONFIG_HOME = "project-config";
			expect(getXCSHConfigDir()).toBe(path.join(os.homedir(), ".config", "xcsh"));
		});
	});

	describe("getXCSHLoginProfilesDir", () => {
		it("returns config dir + /contexts", () => {
			delete process.env.XDG_CONFIG_HOME;
			const expected = path.join(os.homedir(), ".config", "xcsh", "login-profiles");
			expect(getXCSHLoginProfilesDir()).toBe(expected);
		});
	});

	describe("getXCSHDefaultLoginProfilePath", () => {
		it("returns config dir + /default-login-profile.json", () => {
			delete process.env.XDG_CONFIG_HOME;
			const expected = path.join(os.homedir(), ".config", "xcsh", "default-login-profile.json");
			expect(getXCSHDefaultLoginProfilePath()).toBe(expected);
		});
	});

	describe("getXCSHLoginProfilePath", () => {
		it("returns contexts dir + /<name>.json", () => {
			delete process.env.XDG_CONFIG_HOME;
			const expected = path.join(os.homedir(), ".config", "xcsh", "login-profiles", "production.json");
			expect(getXCSHLoginProfilePath("production")).toBe(expected);
		});
	});
});
