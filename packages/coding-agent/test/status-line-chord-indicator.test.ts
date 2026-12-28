import { beforeAll, describe, expect, it } from "bun:test";
import * as os from "node:os";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import type { ContextUsage } from "../src/extensibility/extensions/types";
import { StatusLineComponent } from "../src/modes/components/status-line";
import { getContextGradientColors } from "../src/modes/components/status-line/context-gradient";
import { hexToBgAnsi, hexToFgAnsi } from "../src/modes/components/status-line/hex-ansi";
import { getThemeByName, initTheme, setThemeInstance, theme } from "../src/modes/theme/theme";
import type { AgentSession } from "../src/session/agent-session";

beforeAll(async () => {
	_resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: os.tmpdir() });
	await initTheme();
});

// Minimal AgentSession fake — StatusLineComponent only consumes the properties
// accessed from #buildStatusLine (state, isStreaming, getAsyncJobSnapshot, ...).
function makeSession(contextUsage?: ContextUsage): AgentSession {
	return {
		state: { messages: [], model: undefined },
		isFastModeEnabled: () => false,
		isStreaming: false,
		sessionManager: undefined,
		modelRegistry: { isUsingOAuth: () => false },
		settings: undefined,
		getAsyncJobSnapshot: () => ({ running: [], queued: [] }),
		getContextUsage: () => contextUsage,
		extensionRunner: undefined,
	} as unknown as AgentSession;
}

// Render width wide enough that the right-aligned chord-pending segment is
// never truncated out by the sizing loop in #buildStatusLine.
const WIDTH = 200;

describe("StatusLineComponent — chord-pending indicator", () => {
	it("uses status-background-aware colors for phase and pending chord in both themes", async () => {
		try {
			for (const name of ["xcsh-light", "xcsh-dark"]) {
				setThemeInstance((await getThemeByName(name))!);
				const component = new StatusLineComponent(makeSession());
				component.setChordPending("ctrl+x");
				const { content } = component.getTopBorder(WIDTH);
				expect(content).toContain(theme.fg("statusLineContext", "idle"));
				expect(content).toContain(theme.fg("statusLineContext", "Ctrl+X-"));
			}
		} finally {
			setThemeInstance((await getThemeByName("xcsh-dark"))!);
		}
	});
	it("does not render the indicator when no chord is pending", () => {
		const component = new StatusLineComponent(makeSession());
		const { content } = component.getTopBorder(WIDTH);
		expect(content).not.toContain("Ctrl+X-");
	});

	it("renders 'Ctrl+X-' when chord leader 'ctrl+x' is pending", () => {
		const component = new StatusLineComponent(makeSession());
		component.setChordPending("ctrl+x");
		const { content } = component.getTopBorder(WIDTH);
		expect(content).toContain("Ctrl+X-");
	});

	it("clears the indicator when clearChordPending is called", () => {
		const component = new StatusLineComponent(makeSession());
		component.setChordPending("ctrl+x");
		component.clearChordPending();
		const { content } = component.getTopBorder(WIDTH);
		expect(content).not.toContain("Ctrl+X-");
	});

	it("fires onStatusChanged exactly once per state transition", () => {
		const component = new StatusLineComponent(makeSession());
		let changes = 0;
		component.onStatusChanged(() => {
			changes += 1;
		});

		component.setChordPending("ctrl+x");
		expect(changes).toBe(1);

		// Idempotent: setting the same leader again should not re-fire.
		component.setChordPending("ctrl+x");
		expect(changes).toBe(1);

		// Transitioning to a different leader fires again.
		component.setChordPending("ctrl+c");
		expect(changes).toBe(2);

		component.clearChordPending();
		expect(changes).toBe(3);

		// Idempotent: clearing when already clear should not re-fire.
		component.clearChordPending();
		expect(changes).toBe(3);
	});
});

it("shows the family context pressure as a colored percentage at wide and narrow widths", () => {
	const route = {
		provider: "fixture",
		model: "limiting-small-window-model",
		api: "openai-responses",
		tokens: 9100,
		contextWindow: 10000,
		percent: 91,
	};
	const component = new StatusLineComponent(makeSession({ ...route, limitingRoute: route, routes: [route] }));
	const { bg, fg } = getContextGradientColors(route.percent);
	const compact = component.getTopBorder(26).content;
	expect(Bun.stripANSI(compact)).toContain(" 91% ");
	expect(compact).toContain(`${hexToBgAnsi(bg)}${hexToFgAnsi(fg)} 91% `);
	component.updateSettings({
		preset: "custom",
		leftSegments: ["context_pct"],
		rightSegments: [],
	});
	const expanded = Bun.stripANSI(component.getTopBorder(100).content);
	expect(expanded).toContain("Est. 91.0%/10K");
	expect(expanded).not.toContain(route.model);
});
