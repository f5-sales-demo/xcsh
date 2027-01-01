import { executeConfigurationSetup } from "../../integrations/setup";
import type { IntegrationHandle } from "../../integrations/types";
import type { InteractiveModeContext } from "../types";
import { HookInputComponent } from "./hook-input";

export async function reviewIntegrationConfiguration(
	ctx: InteractiveModeContext,
	handle: IntegrationHandle<unknown>,
): Promise<void> {
	await executeConfigurationSetup(handle, async plan => {
		const answers: Record<string, string> = {};
		for (const question of plan.questions) {
			const value = await ctx.showHookCustom<string | undefined>(
				(ui, _theme, _keys, done) =>
					new HookInputComponent(
						`${plan.title}: ${question.prompt}`,
						`${question.options?.join(", ") ?? ""} Default: ${question.defaultValue ?? "none"}`,
						done,
						() => done(undefined),
						{ tui: ui },
					),
			);
			if (value === undefined) throw new Error("Integration configuration setup cancelled");
			answers[question.id] = value || question.defaultValue || "";
		}
		return answers;
	});
}
