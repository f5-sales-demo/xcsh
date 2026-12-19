import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { CURSOR_MARKER, getKeybindings, setKeybindings } from "@f5-sales-demo/pi-tui";
import { KeybindingsManager } from "../src/config/keybindings";
import { ContextPicker, type ContextPickerChoice } from "../src/modes/components/context-picker";
import { getThemeByName, setThemeInstance, theme } from "../src/modes/theme/theme";

const originalKeys = getKeybindings();
afterEach(() => setKeybindings(originalKeys));
beforeAll(async () => setThemeInstance((await getThemeByName("xcsh-dark"))!));
const choices = ["alpha", "beta"].map((tenant, index) => {
	const name = `1000000${index}-0000-4000-8000-000000000001`;
	return {
		target: { name },
		context: {
			name,
			apiUrl: `https://${tenant}.example.test`,
			apiToken: "synthetic-private",
			defaultNamespace: "default",
		},
	};
});
const [alpha, beta] = choices;
const resultFor = (choice: typeof alpha, action: "activate" | "actions") => ({
	target: choice.target,
	origin: choice.context.apiUrl,
	action,
});
describe("context picker", () => {
	it("Enter selects the active profile and never shows secrets", () => {
		let result: unknown;
		const picker = new ContextPicker(choices, beta.target, value => {
			result = value;
		});
		const frame = Bun.stripANSI(picker.render(100).join("\n"));
		expect(frame).not.toContain("synthetic-private");
		expect(frame).not.toContain("https://");
		expect(frame).toContain("beta · beta.example.test · Active");
		expect(frame).not.toContain("Profile details");
		expect(frame).not.toContain("namespace beta");
		expect(frame).not.toMatch(/Project|Global/);
		picker.handleInput("\r");
		expect(result).toEqual(resultFor(beta, "activate"));
	});
	it("selects a remembered managed tenant by its distinct identity", () => {
		const [choice] = choices;
		const scope = { kind: "managed", routeName: "managed", tenantId: "immutable-id" } as const;
		let result: unknown;
		const picker = new ContextPicker(
			[choice, { ...choice, scope }],
			choice.target,
			value => {
				result = value;
			},
			undefined,
			undefined,
			undefined,
			scope.tenantId,
		);
		const frame = Bun.stripANSI(picker.render(100).join("\n"));
		expect(frame).toContain("alpha → managed · alpha.example.test · Active");
		expect(frame.match(/→ managed/g)).toHaveLength(1);
		expect(frame).not.toContain("https://");
		expect(frame).toContain("Tenant ID: immutable-id");
		picker.handleInput("\r");
		expect(result).toEqual({ ...resultFor(choice, "activate"), scope });
	});

	it("marks the historical profile without moving the current focus", () => {
		let result: unknown;
		const picker = new ContextPicker(choices, null, value => {
			result = value;
		});
		const before = picker.state;
		picker.setSuggestedTarget(beta.target);
		const output = Bun.stripANSI(picker.render(120).join("\n"));
		expect(output).toMatch(/beta · beta.example.test · Earlier session/);
		expect(output).not.toMatch(/alpha · alpha.example.test · Earlier session/);
		expect(picker.state).toEqual(before);
		picker.handleInput("\r");
		expect(result).toEqual(resultFor(alpha, "activate"));
	});
	it("filters endpoint, retains identity across refresh, and opens actions", () => {
		let result: unknown;
		const picker = new ContextPicker(choices, null, value => {
			result = value;
		});
		picker.handleInput("beta.example.test");
		picker.refresh([...choices].reverse());
		picker.handleInput("\x0f");
		expect(result).toEqual(resultFor(beta, "actions"));
	});
	it("opens an empty picker on the create action", () => {
		const picker = new ContextPicker([], null, () => {});
		const lines = Bun.stripANSI(picker.render(80).join("\n")).split("\n");
		expect(lines.some(line => line.includes(`${theme.nav.cursor} Create profile`))).toBe(true);
		expect(lines.some(line => line.includes("No saved profiles"))).toBe(true);
	});
	it("empty results offer creation and clearing; unavailable targets cannot activate", () => {
		let result: unknown;
		const picker = new ContextPicker(
			[{ target: { name: "bad" }, error: "Invalid profile filename. Expected a UUID." }],
			null,
			value => {
				result = value;
			},
		);
		picker.handleInput("\r");
		expect(result).toBeUndefined();
		const unavailable = plainFrame(picker, 80);
		expect(unavailable).toContain("Invalid profile filename.");
		expect(unavailable).toContain("a UUID.");
		picker.handleInput("missing");
		const text = Bun.stripANSI(picker.render(80).join("\n"));
		expect(text).toContain("Create profile");
		expect(text).toContain(`${theme.nav.cursor} Clear search`);
		picker.handleInput("\r");
		expect(picker.state.search).toBe("");
		expect(Bun.stripANSI(picker.render(80).join("\n"))).toContain(`${theme.nav.cursor} bad`);
	});
});

it("restores filtered profile identity when returning from actions", () => {
	let result: unknown;
	const picker = new ContextPicker(choices, null, () => {});
	picker.handleInput("beta");
	const state = picker.state;
	const reopened = new ContextPicker(
		choices,
		null,
		value => {
			result = value;
		},
		() => 24,
		state,
	);
	reopened.handleInput("\r");
	expect(result).toEqual(resultFor(beta, "activate"));
});

it("honors custom actions and navigation", () => {
	const keys = KeybindingsManager.inMemory({ "app.context.actions": "ctrl+x", "tui.select.down": "ctrl+j" });
	setKeybindings(keys);
	let result: unknown;
	const picker = new ContextPicker(choices, null, value => {
		result = value;
	});
	picker.handleInput("\x0a");
	picker.handleInput("\x18");
	expect(result).toEqual(resultFor(beta, "actions"));
});

const plainFrame = (picker: ContextPicker, width: number) => Bun.stripANSI(picker.render(width).join("\n"));
const profiles = Array.from({ length: 50 }, (_, index) => {
	const profile = `profile-${index.toString().padStart(2, "0")}`;
	const name = `2000${index.toString().padStart(4, "0")}-0000-4000-8000-000000000001`;
	return { target: { name }, context: { ...alpha.context, name, apiUrl: `https://${profile}.example.test` } };
});

it.each(["xcsh-dark", "xcsh-light"])(
	"keeps headings and commands visible during scroll and resize in %s",
	async name => {
		setThemeInstance((await getThemeByName(name))!);
		try {
			let height = 20;
			const picker = new ContextPicker(
				profiles,
				null,
				() => {},
				() => height,
			);
			picker.handleInput("profile");
			for (let i = 0; i < 30; i++) picker.handleInput("\x1b[B");
			const state = picker.state;
			for (const [width, rows] of [
				[36, 20],
				[60, 20],
				[80, 24],
				[120, 40],
				[36, 12],
			]) {
				height = rows;
				const lines = picker.render(width);
				expect(lines.length).toBeLessThanOrEqual(height);
				for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
				const frame = Bun.stripANSI(lines.join("\n"));
				expect(frame.replaceAll("\n", "")).not.toMatch(/\p{Cc}/u);
				expect(frame).toContain("Saved profiles");
				expect(frame).toContain(`${theme.nav.cursor} profile-30`);
				for (const text of ["Search", "Commands", "Create profile", "Manage profiles", "Clear search"]) {
					expect(frame).toContain(text);
				}
				expect(picker.state).toEqual(state);
			}
		} finally {
			setThemeInstance((await getThemeByName("xcsh-dark"))!);
		}
	},
);

it("pages by the visible table capacity and restores the last row in each section", () => {
	let result: unknown;
	const picker = new ContextPicker(
		profiles,
		null,
		value => {
			result = value;
		},
		() => 20,
	);
	const visible = plainFrame(picker, 60)
		.split("\n")
		.filter(line => /^│ +(?:\S )?profile-\d+/.test(line)).length;
	expect(visible).toBeGreaterThan(1);
	picker.handleInput("\x1b[6~");
	expect(plainFrame(picker, 60)).toContain(`${theme.nav.cursor} profile-${String(visible).padStart(2, "0")}`);
	picker.handleInput("\t");
	expect(plainFrame(picker, 60)).toContain(`${theme.nav.cursor} Create profile`);
	picker.handleInput("\x1b[B");
	expect(plainFrame(picker, 60)).toContain(`${theme.nav.cursor} Manage profiles`);
	picker.handleInput("\t");
	picker.handleInput("\x1b[5~");
	expect(plainFrame(picker, 60)).toContain(`${theme.nav.cursor} profile-00`);
	picker.handleInput("\t");
	picker.handleInput("\r");
	expect(result).toEqual({ action: "manage" });
	const reopened = new ContextPicker(
		profiles,
		null,
		() => {},
		() => 20,
		picker.state,
	);
	expect(plainFrame(reopened, 60)).toContain(`${theme.nav.cursor} Manage profiles`);
	reopened.handleInput("\t");
	expect(plainFrame(reopened, 60)).toContain(`${theme.nav.cursor} profile-00`);
});

it("traverses the last profile and first command with Up/Down without confusing a malformed filename", () => {
	let result: unknown;
	const picker = new ContextPicker(
		[{ target: { name: "create" }, error: "Invalid profile filename. Expected a UUID." }],
		null,
		value => {
			result = value;
		},
	);
	picker.handleInput("\r");
	expect(result).toBeUndefined();
	picker.handleInput("\x1b[B");
	expect(plainFrame(picker, 80)).toContain(`${theme.nav.cursor} Create profile`);
	picker.handleInput("\x1b[A");
	expect(plainFrame(picker, 80)).toContain(`${theme.nav.cursor} create`);
	picker.handleInput("\x1b[B");
	picker.handleInput("\r");
	expect(result).toEqual({ action: "create" });
});

it("keeps the focused search caret through resize and reopening an action", () => {
	let result: unknown;
	const picker = new ContextPicker(choices, null, () => {});
	picker.focused = true;
	picker.handleInput("bta");
	picker.handleInput("\x1b[D");
	picker.handleInput("\x1b[D");
	expect(picker.render(36).join("\n")).toContain(`b${CURSOR_MARKER}\x1b[7mt\x1b[27ma`);
	expect(picker.render(120).join("\n")).toContain(`b${CURSOR_MARKER}\x1b[7mt\x1b[27ma`);
	const reopened = new ContextPicker(
		choices,
		null,
		value => {
			result = value;
		},
		undefined,
		picker.state,
	);
	reopened.focused = true;
	reopened.handleInput("e");
	expect(plainFrame(reopened, 36)).toContain("Search: beta");
	reopened.handleInput("\r");
	expect(result).toEqual(resultFor(beta, "activate"));
});

it("labels the collision and previews expiry while excluding credential fields and unsafe URL components", () => {
	const duplicate: ContextPickerChoice = {
		target: { name: "30000000-0000-4000-8000-000000000001" },
		context: {
			...alpha.context,
			name: "30000000-0000-4000-8000-000000000001",
			apiUrl: "https://alpha.other.test/path-private?query-private#fragment-private",
			metadata: { expiresAt: "2030-01-01T00:00:00Z", createdAt: "creation-private" },
			env: { XCSH_USERNAME: "environment-private" },
			sensitiveKeys: ["XCSH_USERNAME"],
		},
		duplicates: ["peer-private"],
	};
	const unsafe = {
		...beta,
		context: { ...beta.context, apiUrl: "https://user-private:password-private@beta.example.test" },
	};
	const invalid: ContextPickerChoice = {
		target: { name: "\x1b]0;osc-private\x07\u202Einvalid" },
		error: "Invalid profile filename. Expected a UUID.",
		file: "path-private.json",
	};
	const picker = new ContextPicker([alpha, duplicate, unsafe, invalid], duplicate.target, () => {});
	const frame = plainFrame(picker, 120);
	expect(frame).toContain("alpha · 30000000");
	expect(frame).toContain("Credential expiry: 2030-01-01");
	expect(frame).toContain("alpha.other.test");
	expect(frame).not.toContain("https://");
	expect(frame).toContain("Duplicate credentials");
	for (const marker of [
		"synthetic-private",
		"environment-private",
		"peer-private",
		"path-private",
		"query-private",
		"fragment-private",
		"creation-private",
		"user-private",
		"password-private",
		"osc-private",
		"\u202E",
	]) {
		expect(frame).not.toContain(marker);
	}
	picker.handleInput("\x1b[B");
	expect(plainFrame(picker, 120)).toContain("Unavailable");
	picker.handleInput("password-private");
	expect(plainFrame(picker, 120)).toContain("No matches");
});

it("distinguishes duplicate tenant labels and clears search before closing", () => {
	const duplicate = { ...beta, context: { ...beta.context, apiUrl: alpha.context.apiUrl } };
	let closes = 0;
	const picker = new ContextPicker(
		[alpha, duplicate],
		beta.target,
		() => {
			closes++;
		},
		() => 26,
	);
	const narrow = plainFrame(picker, 40);
	expect(narrow).toContain("alpha · 10000000");
	expect(narrow).toContain("alpha · 10000001");
	picker.handleInput("10000001");
	picker.handleInput("\x1b");
	expect(picker.state.search).toBe("");
	expect(closes).toBe(0);
	picker.handleInput("\x1b");
	expect(closes).toBe(1);
});

it("shows staging without exposing its URL and preserves a custom port", () => {
	const staging = { ...alpha, context: { ...alpha.context, apiUrl: "https://alpha.staging.volterra.us" } };
	const custom = { ...beta, context: { ...beta.context, apiUrl: "https://beta.example.test:8443" } };
	const picker = new ContextPicker(
		[staging, custom],
		null,
		() => {},
		() => 20,
	);
	const frame = plainFrame(picker, 36);
	expect(frame).toContain("alpha · Staging");
	expect(frame).toContain("beta · beta.example.test:8443");
	expect(frame).not.toContain("https://");
});
