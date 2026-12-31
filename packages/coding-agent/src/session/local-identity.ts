import { stripVTControlCharacters } from "node:util";
import { BUILD_INFO } from "../internal-urls/build-info.generated";
import type { InternalDocsProtocolHandler } from "../internal-urls/xcsh-protocol";
import { collectInstant } from "../person-profile/machine-collectors";
import { type MachineFacts, machineObservationState } from "../person-profile/machine-profile";
import { normalizeEmailAddress } from "../person-profile/normalization";
import type { PersonProfile, UserProfile, UserProfileObservation } from "../person-profile/schema";
import type { AgentSessionEvent } from "./agent-session";
import { xcshProductIdentity } from "./product-identity";

export const LOCAL_IDENTITY_TRANSCRIPT = "xcsh-local-identity";

export function localIdentityAnswer(event: AgentSessionEvent): string | undefined {
	return event.type === "message_start" &&
		event.message.role === "custom" &&
		event.message.customType === LOCAL_IDENTITY_TRANSCRIPT &&
		typeof event.message.content === "string"
		? event.message.content
		: undefined;
}

export type IdentityResources = Pick<
	InternalDocsProtocolHandler,
	"getActiveModelIdentity" | "getPersonProfile" | "getMachineProfile"
>;

const subjects = {
	assistant: "about",
	version: "about",
	model: "about",
	mission: "about",
	capabilities: "about",
	behavior: "about",
	person: "user",
	name: "user",
	email: "user",
	location: "user",
	employer: "user",
	job: "user",
	preferredLanguage: "user",
	knowsLanguage: "user",
	computer: "computer",
	os: "computer",
	architecture: "computer",
	cpu: "computer",
	gpu: "computer",
	memory: "computer",
	terminal: "computer",
	shell: "computer",
	account: "account",
	clarify: "clarify",
} as const;
type Field = keyof typeof subjects;
export type IdentitySubject = (typeof subjects)[Field];
export interface IdentityIntent {
	readonly field: Field;
	readonly reason?: true;
	readonly view?: "accounts";
}

export function identitySubject(intent: IdentityIntent): IdentitySubject {
	return subjects[intent.field];
}

function normalize(question: string): string {
	return question
		.trim()
		.toLowerCase()
		.replace(/[’]/g, "'")
		.replace(/[?!.]+$/, "")
		.replace(/\s+/g, " ");
}

const exact: ReadonlyArray<readonly [RegExp, Field]> = [
	[/^(?:who are you|what are you|what is xcsh|what(?: is|'s) your name|introduce yourself)$/, "assistant"],
	[
		/^(?:what (?:version|build) (?:are you(?: running)?|is (?:this|xcsh))|what(?: is|'s) your (?:version|build)|(?:show (?:me )?)?(?:the )?xcsh (?:version|build))$/,
		"version",
	],
	[
		/^(?:what|which) (?:ai )?(?:model|llm)(?: is (?:active|selected|running)| are you(?: using| running)?| am i using)$/,
		"model",
	],
	[/^what(?: is|'s) (?:your|xcsh's) (?:mission|purpose)$/, "mission"],
	[/^(?:what can (?:you|xcsh) do|what(?: are|'re) (?:your|xcsh's) capabilities)$/, "capabilities"],
	[/^how (?:do you|does xcsh) (?:work|operate|behave)$/, "behavior"],
	[/^(?:who am i|what do you (?:know|remember) about me|show (?:me )?my (?:person|personal) profile)$/, "person"],
	[/^(?:what(?: is|'s) my (?:full )?name|do you know my name)$/, "name"],
	[
		/^(?:can|could|would) you (?:please )?(?:tell me|remind me of) the (?:full )?name you have (?:on|in) my (?:personal )?profile$/,
		"name",
	],
	[/^what(?: is|'s) my (?:email|e-mail)(?: address)?$/, "email"],
	[/^(?:where do i live|what(?: is|'s) my location)$/, "location"],
	[/^(?:who do i work for|what(?: is|'s) my employer)$/, "employer"],
	[/^what(?: is|'s) my (?:job title|occupation)$/, "job"],
	[/^(?:what(?: is|'s) my preferred language|(?:what|which) language do i prefer)$/, "preferredLanguage"],
	[/^(?:what|which) languages do i (?:know|speak)$/, "knowsLanguage"],
	[
		/^(?:what|which) (?:computer|machine|device|host) (?:am i using|(?:are you|is xcsh) running on|is this)$/,
		"computer",
	],
	[
		/^(?:what|which) (?:os|operating system|platform) (?:am i on|am i using|(?:are you|is xcsh) running on|is this)$/,
		"os",
	],
	[/^what(?: is|'s) (?:my|the) (?:os|operating system|platform)$/, "os"],
	[/^what(?: is|'s) (?:my|the) (?:cpu )?architecture$/, "architecture"],
	[/^what(?: is|'s) (?:my|the) (?:cpu|processor)$/, "cpu"],
	[/^what(?: is|'s) (?:my|the) (?:gpu|graphics card)$/, "gpu"],
	[/^how much (?:ram|memory) (?:do i have|does this (?:computer|machine) have)$/, "memory"],
	[/^(?:what|which) terminal (?:am i using|is this|are you running in)$/, "terminal"],
	[/^(?:what|which) shell (?:am i using|is this)$/, "shell"],
	[
		/^(?:whoami in (?:f5 )?xc|who am i (?:in|on) (?:f5 )?(?:xc|distributed cloud)|(?:what|which) (?:f5 )?(?:xc|distributed cloud) (?:user|account) (?:am i (?:using|connected as)|is connected))$/,
		"account",
	],
	[/^(?:who am i logged in as|(?:what|which) account am i (?:using|logged in (?:as|to)))$/, "clarify"],
	[/^what(?: is|'s) my (?:f5 )?xc (?:account|user) name$/, "account"],
	[
		/^(?:which identity is mine,? )?(?:my )?(?:person|personal) profile or (?:my )?(?:f5 )?(?:xc|distributed cloud) account$/,
		"clarify",
	],
];

function isLiteralIdentityRequest(question: string): boolean {
	return (
		question.length <= 500 &&
		!/[\r\n`"“”]/.test(question) &&
		!/(?:^|\s)['‘][^'’]+['’](?=\s|[?!.]|$)/.test(question) &&
		!/^[/'>]/.test(question.trim())
	);
}

const linkedAccountsRequest =
	/^(?:(?:show|list) (?:me )?my linked accounts|what accounts are linked to my (?:personal )?profile)$/;

export function exactIdentityIntent(question: string, tenantWorkspace = false): IdentityIntent | undefined {
	if (!isLiteralIdentityRequest(question)) return;
	const normalized = normalize(question);
	if (tenantWorkspace && normalized === "who am i") return { field: "account" };
	if (linkedAccountsRequest.test(normalized)) return { field: "person", view: "accounts" };
	const match = exact.find(([pattern]) => pattern.test(normalized));
	return match && { field: match[1] };
}

/** Only questions anchored to this assistant, this operator, or this runtime reach classification. */
export function identityShortlist(question: string): Field[] {
	if (!isLiteralIdentityRequest(question)) return [];
	const text = normalize(question);
	if (
		/\bxcsh:\/\/|[?;]|\b(?:and|then)\b/.test(text) ||
		/\b(?:use|call|run|invoke|execute)\b.{0,40}\b(?:tool|read|bash|python|person_profile|machine_profile|xcsh_api)\b/.test(
			text,
		)
	)
		return [];
	if (
		!/^(?:who|what|which|where|how|can|could|would|do|does|tell|describe|give|show|write|draft|based|using|given)\b/.test(
			text,
		)
	)
		return [];
	const fields: Field[] = [];
	if (
		/\b(?:your|you|xcsh)\b/.test(text) &&
		/\b(?:identity|yourself|assistant|version|build|model|llm|mission|purpose|capabilities|behavior)\b/.test(text)
	)
		fields.push("assistant", "version", "model", "mission", "capabilities", "behavior");
	if (
		/\b(?:about me|myself|my (?:(?:personal? )?profile|name|email|address|location|employer|job(?: title)?|identity))\b/.test(
			text,
		)
	)
		fields.push("person", "name", "email", "location", "employer", "job", "preferredLanguage", "knowsLanguage");
	else if (/\b(?:my (?:preferred )?languages?|languages? i (?:speak|know|prefer))\b/.test(text))
		fields.push("preferredLanguage", "knowsLanguage");
	if (
		/\b(?:my|current|local) (?:computer|machine|os|operating system|platform|cpu|gpu|ram|architecture|terminal|shell|workstation)\b/.test(
			text,
		) ||
		/\b(?:computer|machine|os|operating system|platform|terminal|shell|workstation|windows|macos|linux)\b.{0,48}\b(?:am i|i am|i'm|are you|you are|you're|is xcsh)\b/.test(
			text,
		)
	)
		fields.push("computer", "os", "architecture", "cpu", "gpu", "memory", "terminal", "shell");
	if (
		/\b(?:signed in|logged in|connected as|whoami|my (?:xc |f5 )?account|xc (?:account|identity|principal))\b/.test(
			text,
		)
	)
		return /\b(?:xc|distributed cloud)\b/.test(text) && !fields.some(field => subjects[field] === "user")
			? ["account", "clarify"]
			: ["clarify"];
	return fields;
}

export function parseIdentityIntent(raw: string | undefined, allowed: readonly Field[]): IdentityIntent | undefined {
	if (!raw || raw.length > 256) return;
	try {
		const route = JSON.parse(raw);
		if (!route || !allowed.includes(route.field) || !["read", "reason"].includes(route.action)) return;
		if (Object.keys(route).length !== 2) return;
		if (route.action === "reason") {
			if (!["os", "computer", "name", "email", "location", "employer", "job"].includes(route.field)) return;
			return { field: route.field, reason: true };
		}
		return { field: route.field };
	} catch {
		return;
	}
}

function display(value: unknown): string | undefined {
	if (typeof value === "string") {
		const safe = stripVTControlCharacters(value)
			.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
			.trim();
		return safe.slice(0, 240) || undefined;
	}
	if (typeof value === "number") return String(value);
	if (Array.isArray(value)) return value.slice(0, 5).map(display).filter(Boolean).join(", ") || undefined;
	return undefined;
}

function list(parts: unknown[], separator = " "): string | undefined {
	return parts.map(display).filter(Boolean).join(separator) || undefined;
}

type LocalAnswer = {
	readonly text: string;
	readonly outcome: "available" | "missing" | "unavailable" | "clarify";
	readonly value?: string;
	readonly platform?: { os: "darwin" | "linux" | "win32"; architecture?: "arm64" | "x64" };
};

export function unavailableIdentity(subject: IdentitySubject): LocalAnswer {
	const labels = {
		about: "xcsh identity",
		user: "The person profile",
		computer: "The computer profile",
		account: "The connected XC account",
		clarify: "Identity lookup",
	};
	return { text: `${labels[subject]} is unavailable in this session.`, outcome: "unavailable" };
}

function linkedAccounts(profile: PersonProfile, limit: number): string | undefined {
	const rows = new Set<string>();
	for (const account of profile.facts.accounts ?? []) {
		const provider = display(account.provider);
		const name = display(account.username) ?? display(account.identifier);
		if (!provider || !name) continue;
		const principal = /^[^\s/@:]+@[^\s/@:]+$/.test(name) ? normalizeEmailAddress(name) : name;
		const kind = account.principalType === "user" ? "" : ` (${account.principalType})`;
		rows.add(`- ${provider}: ${principal}${kind}`);
	}
	if (!rows.size) return;
	const lines = Array.from(rows).slice(0, limit);
	if (rows.size > limit) lines.push(`- ${rows.size - limit} more saved accounts`);
	return ["Linked accounts:", ...lines].join("\n");
}

function personFact(profile: PersonProfile, { field, view }: IdentityIntent): LocalAnswer {
	if (view === "accounts") {
		const text = linkedAccounts(profile, 20);
		return text
			? { text, outcome: "available" }
			: { text: "I have no saved linked accounts for you.", outcome: "missing" };
	}
	const { facts, provenance, observations } = profile;
	const name = list([facts.givenName, facts.additionalName, facts.familyName]);
	const location = list(
		[facts.address?.addressLocality, facts.address?.addressRegion, facts.address?.addressCountry],
		", ",
	);
	const entries = [
		["name", "Name", name, facts.givenName ? "givenName" : "familyName"],
		["job", "Job title", display(facts.jobTitle), "jobTitle"],
		["employer", "Employer", display(facts.worksFor?.name), "worksFor"],
		["location", "Location", location, "address"],
		["email", "Email", display(facts.email), "email"],
		["preferredLanguage", "Preferred language", display(facts.preferredLanguage), "preferredLanguage"],
		["knowsLanguage", "Languages", display(facts.knowsLanguage), "knowsLanguage"],
	] as const;
	const label = (entry: (typeof entries)[number]) =>
		`${entry[1]}: ${entry[2]}${provenance[entry[3]]?.owner === "user" ? "" : " (observed)"}`;
	if (field !== "person") {
		const entry = entries.find(([key]) => key === field);
		if (entry?.[2]) return { text: label(entry), value: entry[2], outcome: "available" };
		if (entry && (field === "preferredLanguage" || field === "knowsLanguage")) {
			const observation = observations.find(item => item.field === field && display(item.value));
			const value = display(observation?.value);
			if (observation && value)
				return { text: `${entry[1]}: ${value} (${observation.kind})`, value, outcome: "available" };
		}
		return { text: `I have no saved ${entry?.[1].toLowerCase() ?? "value"} for you.`, outcome: "missing" };
	}
	const supported = entries
		.filter(entry => entry[2])
		.slice(0, 4)
		.map(label);
	for (const observation of observations) {
		if (supported.length === 4) break;
		const value = display(observation.value);
		const observedField = {
			knowsAbout: "Interests",
			knowsLanguage: "Languages",
			preferredLanguage: "Preferred language",
		};
		const key = observation.field;
		if (!Object.hasOwn(observedField, key) || !value || facts[key] !== undefined) continue;
		supported.push(`${observedField[key as keyof typeof observedField]}: ${value} (${observation.kind})`);
	}
	const accounts = linkedAccounts(profile, 5);
	if (accounts) supported.push(accounts);
	for (const property of (facts.additionalProperty ?? []).slice(0, 8)) {
		const name = display(property.name) ?? property.propertyID;
		const value = typeof property.value === "boolean" ? String(property.value) : display(property.value);
		const owner = profile.propertyProvenance?.[property.propertyID]?.owner;
		if (value !== undefined) supported.push(`${name}: ${value}${owner === "user" ? "" : " (observed)"}`);
	}
	return supported.length
		? { text: supported.join("\n"), outcome: "available" }
		: {
				text:
					profile.state === "empty"
						? "I have no saved personal facts about you yet."
						: "I have a saved profile with none of the usual summary fields. Ask for a specific field.",
				outcome: "missing",
			};
}

function computerFact(field: Field, facts: MachineFacts = {}, collectedAt?: string): LocalAnswer {
	const observation = machineObservationState(collectedAt);
	const instant = collectInstant();
	const { platform, architecture } = instant;
	const os =
		platform === "darwin" ? "macOS" : platform === "win32" ? "Windows" : platform === "linux" ? "Linux" : platform;
	const entries = [
		["os", "Operating system", list([os, instant.osRelease, architecture])],
		["architecture", "Architecture", display(architecture)],
		["cpu", "CPU", display(instant.cpuModel)],
		["memory", "Memory", instant.totalMemoryGB === undefined ? undefined : `${instant.totalMemoryGB} GB`],
		["gpu", "GPU", display(facts.gpu)],
		["terminal", "Terminal", display(instant.terminal)],
		["shell", "Shell", display(instant.shell)],
	] as const;
	const line = (entry: (typeof entries)[number]) =>
		`${entry[1]}: ${entry[2]}${entry[0] === "gpu" ? (observation === "fresh" ? " (saved observation)" : " (stale observation)") : ""}`;
	const environment: LocalAnswer["platform"] =
		platform === "darwin" || platform === "linux" || platform === "win32"
			? { os: platform, architecture: architecture === "arm64" || architecture === "x64" ? architecture : undefined }
			: undefined;
	if (field === "computer") {
		const text = entries
			.filter(entry => entry[2])
			.map(line)
			.join("\n");
		return text ? { text, outcome: "available", platform: environment } : unavailableIdentity("computer");
	}
	const entry = entries.find(([key]) => key === field);
	return entry?.[2]
		? { text: line(entry), outcome: "available", platform: environment }
		: { text: `No ${entry?.[1] ?? "computer"} information is available yet.`, outcome: "missing" };
}

export async function readIdentity(
	intent: IdentityIntent,
	resources: IdentityResources,
	readAccount: () => Promise<string | undefined>,
): Promise<LocalAnswer> {
	const subject = identitySubject(intent);
	try {
		switch (subject) {
			case "about": {
				if (intent.field === "model") {
					const model = resources.getActiveModelIdentity();
					return model
						? {
								text: `The active model is ${display(model.provider)}/${display(model.id)}.`,
								outcome: "available",
							}
						: { text: "No model is active in this session.", outcome: "missing" };
				}
				if (intent.field === "version") {
					return {
						text: `xcsh version ${display(BUILD_INFO.version)} (build ${display(BUILD_INFO.shortCommit) ?? "unknown"}).`,
						outcome: "available",
					};
				}
				const field = intent.field;
				if (field in xcshProductIdentity)
					return { text: xcshProductIdentity[field as keyof typeof xcshProductIdentity], outcome: "available" };
				return unavailableIdentity(subject);
			}
			case "user":
				return personFact(await resources.getPersonProfile(), intent);
			case "computer": {
				if (intent.field !== "gpu" && intent.field !== "computer") return computerFact(intent.field);
				const profile = await resources.getMachineProfile();
				return computerFact(intent.field, profile.facts, profile.collectedAt);
			}
			case "account": {
				const account = display(await readAccount());
				return account
					? { text: `The connected F5 XC account is ${account}.`, outcome: "available" }
					: unavailableIdentity("account");
			}
			case "clarify":
				return { text: "Do you mean your personal profile or the connected F5 XC account?", outcome: "clarify" };
		}
	} catch {
		return unavailableIdentity(subject);
	}
}

export const IDENTITY_VALUE_PLACEHOLDER = "XCSH_PROFILE_VALUE";

export function renderIdentityReasoning(answer: LocalAnswer, text: string | undefined): string {
	if (!text?.trim() || text.length > 6000) return answer.text;
	text = stripVTControlCharacters(text);
	if (!answer.value) return text.includes(IDENTITY_VALUE_PLACEHOLDER) ? answer.text : text;
	return text.split(IDENTITY_VALUE_PLACEHOLDER).length === 2
		? text.replace(IDENTITY_VALUE_PLACEHOLDER, () => answer.value!)
		: answer.text;
}

type Learning = { facts: UserProfile } | { observation: Omit<UserProfileObservation, "source" | "observedAt"> };

/** Accept standalone, attributable statements only. Names are kept intact as stated unless explicitly split. */
export function profileLearning(question: string): Learning | undefined {
	const text = question.trim().replace(/[.!]$/, "");
	if (text.length > 180 || /[\n\r"'“”‘’`]/.test(text)) return;
	const name = /^(?:actually,? )?my (?:(first|last|full) )?name is ([\p{L}\p{M}]+(?:[ -][\p{L}\p{M}]+){0,4})$/iu.exec(
		text,
	);
	if (
		name &&
		!/\b(?:not|unknown|private|secret|anything|someone|something|redacted|none|hypothetically|for example|for a test|in this example)\b/i.test(
			name[2],
		)
	) {
		const [first, ...rest] = name[2].split(" ");
		switch (name[1]?.toLowerCase()) {
			case "first":
				return { facts: { givenName: name[2] } };
			case "last":
				return { facts: { familyName: name[2] } };
			default:
				return rest.length
					? { facts: { givenName: first, familyName: rest.join(" ") } }
					: { facts: { givenName: first } };
		}
	}
	const email = /^(?:actually,? )?my (?:email|e-mail)(?: address)? is ([\w.+-]+@[\w-]+(?:\.[\w-]+)+)$/i.exec(text);
	if (email) return { facts: { email: email[1] } };
	const language = /^my preferred language is ([\p{L}\p{M}]+(?:[ -][\p{L}\p{M}]+){0,2})$/iu.exec(text);
	if (language) return { facts: { preferredLanguage: language[1] } };
	const topic = /^i often work with ([\p{L}\p{M}\d.+#-]+(?: [\p{L}\p{M}\d.+#-]+){0,3})$/iu.exec(text);
	if (topic && !/\b(?:if|when|unless|would|might|someone|something)\b/i.test(topic[1]))
		return { observation: { field: "knowsAbout", value: [topic[1]], kind: "inferred" } };
}
