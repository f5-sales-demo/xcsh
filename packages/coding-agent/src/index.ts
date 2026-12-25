/// <reference path="./bun-imports.d.ts" />

import type { HookAPI, HookFactory } from "./extensibility/hooks/types";
import { HookEditorComponent, HookInputComponent, HookSelectorComponent } from "./modes/components";

// Core session management

export type {
	PluginPresentation,
	PluginPresentationOptions,
	PluginSection,
	PluginView,
} from "@f5-sales-demo/pi-agent-core";
// TypeBox helper for string enums (convenience for custom tools)
// Re-export from pi-ai which uses the correct enum-based schema format
export { StringEnum } from "@f5-sales-demo/pi-ai";
// Re-export TUI components for custom tool rendering
export { Container, Markdown, Spacer, Text } from "@f5-sales-demo/pi-tui";
// Logging
export { getAgentDir, logger, VERSION } from "@f5-sales-demo/pi-utils";
export * from "./config/keybindings";
export * from "./config/model-registry";
// Prompt templates
export type * from "./config/prompt-templates";
export * from "./config/prompt-templates";
export type { RetrySettings, SkillsSettings } from "./config/settings";
export { Settings, settings } from "./config/settings";
export * from "./edit/modes/hashline";
// Custom commands
export type * from "./extensibility/custom-commands/types";
export type * from "./extensibility/custom-tools";
// Custom tools
export * from "./extensibility/custom-tools";
export type * from "./extensibility/extensions";
// Extension types and utilities
export * from "./extensibility/extensions";
export type { ContextRouteUsage, ContextUsage } from "./extensibility/extensions/types";
export {
	type PresentationAPI,
	type PresentationColumn,
	type PresentationProfile,
	presentation,
} from "./extensibility/presentation";
// Skills
export * from "./extensibility/skills";
// Slash commands
export { type FileSlashCommand, loadSlashCommands as discoverSlashCommands } from "./extensibility/slash-commands";
export { type HostInfo, host } from "./host/host";
export { type SoftwareRecipe, type SoftwareResolution, software } from "./host/software";
export type {
	IntegrationConfigurationAnswers,
	IntegrationConfigurationPlan,
	IntegrationConfigurationQuestion,
	IntegrationDefinition,
	IntegrationHandle,
	IntegrationSetupPlan,
} from "./integrations/types";
export type * from "./lsp";
// Main entry point
export * from "./main";
// Run modes for programmatic SDK usage
export * from "./modes";
export * from "./modes/components";
// Theme utilities for custom tools
export * from "./modes/theme/theme";
export type { PersonProfile, UserProfile, UserProfileObservation } from "./person-profile/schema";
export type { ProfileCollection, ProfileCollector } from "./person-profile/service";
export { PersonProfileService } from "./person-profile/service";
export { isModelFamilyId, MODEL_FAMILY_IDS, type ModelFamilyId } from "./routing/model-families";
export type * from "./routing/types";
// SDK for programmatic usage
export {
	BashTool,
	BUILTIN_TOOLS,
	type BuildSystemPromptOptions,
	buildSystemPrompt,
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	type CustomCommand,
	type CustomCommandFactory,
	type CustomTool,
	type CustomToolFactory,
	createAgentSession,
	createTools,
	discoverAuthStorage,
	discoverContextFiles,
	discoverCustomTSCommands,
	discoverExtensions,
	discoverPromptTemplates,
	discoverSkills,
	EditTool,
	FindTool,
	GrepTool,
	HIDDEN_TOOLS,
	loadSshTool,
	type PromptTemplate,
	PythonTool,
	ReadTool,
	ResolveTool,
	type Skill,
	type Tool,
	type ToolSession,
	WriteTool,
} from "./sdk";
export * from "./session/agent-session";
// Auth and model registry
export * from "./session/auth-storage";
// Compaction
export * from "./session/compaction";
export * from "./session/messages";
export * from "./session/session-dump-format";
export * from "./session/session-manager";
export * from "./task/executor";
export type * from "./task/types";
// Tools (detail types and utilities)
export * from "./tools";
export * from "./utils/git";
export type { HookAPI, HookFactory };
// UI components for extensions
export {
	HookEditorComponent as ExtensionEditorComponent,
	HookInputComponent as ExtensionInputComponent,
	HookSelectorComponent as ExtensionSelectorComponent,
};
