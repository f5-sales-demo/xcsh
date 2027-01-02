import {
	type ConsoleNavigation,
	type ConsoleNavigationCandidate,
	consoleNavigationCandidates,
	consoleNavigationQuestion,
} from "../internal-urls/console-navigation";
import { consoleWalkthroughQuestion } from "../services/chrome-console/load-balancer-walkthrough";
import { prepareApplicationInventoryRead } from "../services/xcsh-api-paths";
import {
	chromeConsoleAuditDestination,
	chromeConsoleFollowup,
	chromeConsoleIntent,
	chromeConsoleOpenIntent,
	explicitChromeConsoleOpenIntent,
} from "./chrome-console-intent";
import {
	CLOUDSTATUS_TOOL_NAME,
	type CloudstatusRequest,
	cloudstatusServiceJoins,
	resolveCloudstatusRequest,
} from "./cloudstatus-intent";
import {
	apiSchemaQuestionField,
	docsCitationDirective,
	explicitApiSpecRead,
	isDocsFollowup,
	isDocsQuestion,
} from "./docs-intent";
import { MAP_TOOL_NAME, mapExcluded, regionalEdgeMapIntent } from "./regional-edge-intent";

export type CapabilityReference = { kind: "tool" | "command" | "skill" | "integration"; name: string };

export type CapabilityLibraryEntry = {
	id: string;
	intent: string;
	examples: string[];
} & ({ capability: CapabilityReference } | { restricted: true });

export interface CapabilityCandidate {
	id: string;
	intent: string;
	anchors: readonly string[];
	examples?: readonly string[];
	nativeTool?: string;
	capability?: CapabilityReference;
	plugin?: {
		name: string;
		marketplace: string;
		state: "ready" | "absent" | "disabled" | "incompatible" | "unsupported-platform" | "setup";
		revision: string;
		scope?: "user" | "project" | "local";
	};
}

const identity = /^[a-z0-9][a-z0-9_:-]{0,95}$/;
const referenceKinds = new Set(["tool", "command", "skill", "integration"]);
const questionLimit = 2400;
const candidateLimit = 10;
const clauseLimit = 10;
const explicitCommand =
	/^\s*(?:[/!]|(?:(?:please\s+)?(?:call|invoke|use|run)\s+(?:the\s+)?`?[a-z][a-z0-9]*(?:_[a-z0-9]+)+`?\b))/i;
const explicitBundledReferenceRead =
	/^\s*(?:please\s+)?(?:(?:call|invoke|use|run)\s+(?:the\s+)?\x60?read\x60?(?:\s+tool)?(?:\s+(?:on|(?:to\s+)?(?:open|read)))?|open|read)\s+[\x60"']?xcsh:\/\/(?:api-tool-reference|terraform-workflow)(?=[.,;!?]?(?:[\s\x60"'<>]|$))/i;
const directive =
	/\b(?:activate|add|assess|audit|build|calculate|cancel|change|check|classify|close|compare|compute|configure|confirm|convert|count|create|delegate|describe|display|dismiss|draft|edit|extract|fetch|find|flag|follow|gather|get|give|grab|halt|hand off|inspect|launch|list|look (?:at|over|up)|map|open|pause|plan|plot|poll|prepare|preview|pull up|read|render|restore|review|revise|run|save|scan|scrape|seal|search|send|show|sort|spin up|start|stop|summarize|surface|syntax-check|take a look|tell me (?:whether|if|which|what)|test|update|use|invoke|call|validate|verify|wait|walk through|write)\b/i;
const requestLead = /^\s*(?:please\s+)?(?:i|we) (?:need|want|would like)\b/i;
const indirect =
	/\b(?:(?:can|could|will|would) you|(?:i|we) (?:need|want|would like)|(?:which|how many|how much) [^?!]+|what\s+(?:does|do|did|can|would)|(?:does this|do these|could i|can i)\s+[^?!]+|(?:is|are|was|were)\s+[^?!]+\b(?:active|available|broken|connected|enabled|installed|listed|open|reachable|ready|running|set up|visible)|(?:what|how)\b[^?!]*\b(?:current(?:ly)?|right now|today|open|pending|running|still|status|time|state|look like))\b/i;
// A current-state question can ask for a collection without using an imperative verb.
const collectionQuestion = /^\s*(?:what|which)\s+(?!is\b|are\b|does\b|do\b)[^?!]+[.?!]*$/i;
const explanatory =
	/^\s*(?:(?:can|could|would) you\s+|please\s+)?(?:explain|define|tell me (?:about|how|why)|how (?:do|does|can|should|would) (?:i|we|you|the)|why)\b/i;
const referencedDefinition = /^\s*(?:please\s+)?(?:summarize|describe) what [^.!?]+ (?:means|refers to)[.!?]?$/i;
const pluginInstallPreview =
	/^\s*(?:please\s+)?(?:prepare|preview|review) (?:the )?installation\b(?: of ([a-z0-9_.-]+@[a-z0-9_.-]+) in (?:user|project) scope[.!?]?$)?/i;
const pluginSetupLead =
	/^(?:please\s+)?(?:(?:i|we) (?:need|want|would like) to |(?:can|could|would) you )?(?:install|add|set up)\s+/i;
const pluginSetupTarget = new RegExp(
	`${pluginSetupLead.source}(?:\\x60)?([a-z0-9_.-]+(?:@[a-z0-9_.-]+)?)(?:\\x60)?(?: in ((?:user|project)(?: (?:and|or) (?:user|project))?) scopes?)?[.!?]?$`,
	"i",
);
const setupCommandGuidance =
	/^(?:please\s+)?(?:(?:show|give|provide|tell)(?: me| us)? (?:the )?(?:(?:exact )?(?:(?:install(?:ation)?|setup) )?command|(?:required )?next step)(?: first| only| for review)?|what command should (?:i|we) (?:run|use))[.!?]?$/i;
const definition = /^\s*(?:what (?:is|are)|what['’]s)\b/i;
const present =
	/\b(?:my|our|current(?:ly)?|this|these|here|right now|today|workspace|selected|open|running|status|state|the contents of)\b/i;
const instructional = /\b(?:how to|instructions (?:for|to)|example of how|show me (?:a|the) command|sample command)\b/i;
const negativeStart =
	/^\s*(?:please\s+)?(?:no\b|never\b|do not\b|don['’]t\b|avoid\b|skip\b|without\b|(?:i|we) (?:do not|don['’]t) (?:need|want)\b)/i;
const separators = new RegExp(
	String.raw`[;\n]+|[.?!](?=\s)|,?\s+(?:and\s+then|then)\s+|,?\s+(?:and|but|as well as)\s+(?=(?:(?:please|also|now)\s+)*(?:${directive.source}|explain\b|which\b|what\b|where\b|how\b|why\b|(?:can|could|would|will) you\b|is\b|are\b))`,
	"gi",
);
const localConstraint =
	/(?:^|,\s*|\s+(?:but|and)\s+|\s+)(?:no\s+|without\s+|never\s+|don['’]t\s+(?!know\b|remember\b)|do not\s+(?!know\b|remember\b)|not\s+(?!sure\b|certain\b)|(?:i|we) (?:do not|don['’]t) (?:need|want)\s+)[^,;.!?]+/gi;
const negativeAction =
	/^(?:apply|applying|install|installing|deploy|deploying|upload|uploading|change|changing|modify|modifying|execute|executing|run|running|write|writing|delete|deleting)\b/i;
const capabilityQuotes =
	/\x60{3}[\s\S]*?\x60{3}|\x60[^\x60\n]*\x60|"(?:\\.|[^"\\])*"|“[^”]*”|‘[^’]*’|(?<!\w)'[^'\n]*'(?!\w)/g;
const cloudProviders = new Set(["azure", "aws", "gcloud"]);

export interface CapabilityClause {
	id: number;
	start: number;
	end: number;
	text: string;
	positive: string;
	constraints: readonly { start: number; end: number; text: string }[];
	scope: "user" | "project";
	pluginInstallPreview?: true;
	pluginInstallReview?: string;
	pluginSetupQuestion?: "identity" | "scope";
	documentation?: "question" | "follow-up";
	consoleNavigation?: ConsoleNavigation;
	consoleNavigationCandidates?: readonly ConsoleNavigationCandidate[];
	consoleWalkthrough?: ReturnType<typeof consoleWalkthroughQuestion>;
	chromeConsoleFollowup?: "audit-logs";
	cloudstatus?: CloudstatusRequest;
}

export interface CapabilityConversation {
	consoleNavigation?: ConsoleNavigation;
	previousChromeView?: string;
	cloudstatus?: CloudstatusRequest;
}

export interface CapabilityRequest {
	reason: "admitted" | "too-long" | "explicit-command" | "no-operation" | "too-many-clauses";
	clauses: readonly CapabilityClause[];
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function validText(value: unknown, limit: number): value is string {
	return (
		typeof value === "string" && value.length <= limit && value.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(value)
	);
}

function validId(value: unknown): value is string {
	return typeof value === "string" && identity.test(value);
}

export function parseCapabilityLibrary(value: unknown): CapabilityLibraryEntry[] | undefined {
	const library = record(value);
	if (!library || Object.keys(library).length !== 2 || library.version !== 1 || !Array.isArray(library.entries))
		return;
	if (!library.entries.length || library.entries.length > 32) return;
	const entries: CapabilityLibraryEntry[] = [];
	const ids = new Set<string>();
	for (const value of library.entries) {
		const entry = record(value);
		if (!entry || Object.keys(entry).length !== 4) return;
		const { id, intent, examples } = entry;
		if (!validId(id) || ids.has(id) || !validText(intent, 240) || !Array.isArray(examples)) return;
		if (!examples.length || examples.length > 8 || !examples.every(example => validText(example, 240))) return;
		ids.add(id);
		if (entry.restricted === true && !Object.hasOwn(entry, "capability")) {
			entries.push({ id, intent, examples, restricted: true });
			continue;
		}
		const capability = record(entry.capability);
		if (!capability || Object.keys(capability).length !== 2) return;
		if (typeof capability.kind !== "string" || !referenceKinds.has(capability.kind) || !validId(capability.name))
			return;
		entries.push({ id, intent, examples, capability: capability as CapabilityReference });
	}
	return entries;
}

function terms(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
}

function containsPhrase(text: string, phrase: string): boolean {
	return phrase.length > 0 && ` ${text} `.includes(` ${phrase} `);
}

function operationalText(text: string): boolean {
	return (
		/[a-z0-9]/i.test(text) &&
		!negativeStart.test(text) &&
		!explanatory.test(text) &&
		!referencedDefinition.test(text) &&
		!instructional.test(text) &&
		(!/^(?:i|we)\b/i.test(text) || requestLead.test(text)) &&
		(!definition.test(text) || present.test(text) || indirect.test(text))
	);
}

export function unquotedCapabilityText(text: string): string {
	return text.replace(capabilityQuotes, " ");
}

function isQuotedPluginOperation(quote: string): boolean {
	const operation = quote.replace(/^[\x60"'“‘]+/, "").trimStart();
	return (
		pluginSetupLead.test(operation) ||
		pluginInstallPreview.test(operation) ||
		/^(?:(?:xcsh\s+plugin|\/plugins)\s+)?(?:install|uninstall|enable|disable|upgrade|remove)\s+/i.test(operation)
	);
}

function marketplaceMatchingText(text: string): string {
	return text.replace(capabilityQuotes, quote => (isQuotedPluginOperation(quote) ? " " : quote));
}

export function quotedPluginExplanation(question: string): { message?: string } | undefined {
	const quotes = [...question.matchAll(capabilityQuotes)].filter(quote => isQuotedPluginOperation(quote[0]));
	const [quote] = quotes;
	if (!quote || quotes.length !== 1) return;
	const text = question.slice(0, quote.index) + "\uFFFC" + question.slice(quote.index + quote[0].length);
	const direct =
		/^\s*(?:please\s+)?(?:what does\s+\uFFFC\s+(?:mean|do)|explain\s+(?:the meaning of\s+)?\uFFFC)[.!?]?\s*$/i.test(
			text,
		);
	const speaker =
		/^\s*(?:(?:a|the|my) (?:teammate|colleague|coworker|user|reviewer)|someone|they)\s+(?:wrote|said|asked)\s*:?\s*\uFFFC\s*[.!?]?\s*/i.exec(
			text,
		);
	const explanation =
		speaker &&
		text.slice(speaker[0].length).replace(/\b(?:this|that) (?:sentence|command|request|instruction)\b/i, "it");
	if (
		!direct &&
		(!explanation ||
			!/^(?:please\s+)?(?:explain what it means|what does it (?:mean|do))[.!?]?\s*$/i.test(explanation))
	)
		return;

	const operation = quote[0].replace(/^[\x60"'“‘]+|[\x60"'”’]+$/g, "").trim();
	const natural = pluginSetupTarget.exec(operation);
	const command =
		/^(?:xcsh\s+plugin|\/plugins)\s+install\s+(?:--scope[ =]+(user|project)\s+)?([a-z0-9_.-]+@[a-z0-9_.-]+)(?:\s+--scope[ =]+(user|project))?[.!?]?$/i.exec(
			operation,
		);
	const plugin = command?.[2] ?? natural?.[1];
	if (!plugin?.includes("@") || (command?.[1] && command[3])) return {};
	const scope = (command?.[1] ?? command?.[3] ?? natural?.[2] ?? (command ? "user" : undefined))?.toLowerCase();
	if (scope === "project" || scope === "user") {
		const destination = scope === "project" ? "the current project" : "the user's plugin registry";
		return {
			message: `The quoted instruction asks to install ${plugin} in ${scope} scope, which applies to ${destination}.`,
		};
	}
	return {
		message: `The quoted instruction asks to install ${plugin}. It leaves the installation scope unspecified.`,
	};
}

export function isChromeConsoleOperation(text: string): boolean {
	return chromeConsoleIntent(unquotedCapabilityText(text));
}

export function analyzeCapabilityRequest(
	question: string,
	docsContext = false,
	contextAdmission = false,
	conversation?: CapabilityConversation,
): CapabilityRequest {
	if (!contextAdmission && question.length > questionLimit) return { reason: "too-long", clauses: [] };
	if (
		/^\s*[/!]/.test(question) ||
		(!contextAdmission &&
			((explicitCommand.test(question) && !isChromeConsoleOperation(question)) ||
				explicitBundledReferenceRead.test(question)))
	)
		return { reason: "explicit-command", clauses: [] };
	const clauses: CapabilityClause[] = [];
	let previousCloudstatus = conversation?.cloudstatus;
	let offset = 0;
	const boundaryText = question.replace(capabilityQuotes, quote => " ".repeat(quote.length));
	const boundaries = [];
	let segmentStart = 0;
	const separatorsAndEnd = [...boundaryText.matchAll(separators), { index: question.length, 0: "" }];
	for (const [index, boundary] of separatorsAndEnd.entries()) {
		const next = separatorsAndEnd[index + 1];
		if (
			next &&
			/\bthen\s*$/i.test(boundary[0]) &&
			explicitChromeConsoleOpenIntent(boundaryText.slice(segmentStart, boundary.index)) &&
			chromeConsoleAuditDestination(boundaryText.slice(boundary.index + boundary[0].length, next.index))
		)
			continue;
		for (const join of cloudstatusServiceJoins(boundaryText.slice(segmentStart, boundary.index)))
			boundaries.push({ index: segmentStart + join.index!, 0: join[0] });
		const end = boundary.index + boundary[0].length;
		const previous = boundaries.at(-1);
		if (previous && boundary[0] && !question.slice(previous.index + previous[0].length, boundary.index).trim()) {
			boundaries[boundaries.length - 1] = { index: previous.index, 0: question.slice(previous.index, end) };
		} else {
			boundaries.push(boundary);
		}
		segmentStart = end;
	}
	for (let index = 0; index < boundaries.length; index++) {
		const boundary = boundaries[index]!;
		const segment = question.slice(offset, boundary.index);
		const start = offset + segment.length - segment.trimStart().length;
		const text = segment.trim();
		offset = boundary.index + boundary[0].length;
		if (negativeStart.test(text) || docsCitationDirective.test(text)) continue;
		const unquoted = boundaryText.slice(start, start + text.length);
		const constraints = [...unquoted.matchAll(localConstraint)].map(match => ({
			start: start + match.index,
			end: start + match.index + match[0].length,
			text: text.slice(match.index, match.index + match[0].length),
		}));
		let positive = text;
		for (const constraint of [...constraints].reverse())
			positive = positive.slice(0, constraint.start - start) + " " + positive.slice(constraint.end - start);
		positive = positive.trim().replace(/^then\s+/i, "");
		const preview = pluginInstallPreview.exec(positive);
		const next = boundaries[index + 1];
		// Consume the instruction for the command as part of this setup request.
		const setup =
			next && setupCommandGuidance.test(question.slice(offset, next.index).replace(localConstraint, "").trim())
				? pluginSetupTarget.exec(positive)
				: null;
		const qualifiedSetup = setup?.[1]?.includes("@") ? setup[1] : undefined;
		const setupScope = setup?.[2]?.toLowerCase();
		const guidedSetup = qualifiedSetup || setupScope;
		const pluginInstallReview = (preview?.[1] ?? qualifiedSetup)?.toLowerCase();
		const pluginSetupQuestion = guidedSetup
			? !qualifiedSetup
				? "identity"
				: setupScope !== "user" && setupScope !== "project"
					? "scope"
					: undefined
			: undefined;
		const installationPreview = !!(preview || guidedSetup);
		const consoleNavigation = consoleNavigationQuestion(positive, conversation?.consoleNavigation);
		const consoleWalkthrough = consoleWalkthroughQuestion(positive);
		const chromeFollowup = chromeConsoleFollowup(positive, conversation?.previousChromeView);
		const chromeOperation = !!chromeFollowup || isChromeConsoleOperation(positive);
		const hasConsoleIntent = !!(consoleNavigation || consoleWalkthrough || chromeOperation);
		const navigationCandidates = hasConsoleIntent
			? []
			: consoleNavigationCandidates(positive, unquotedCapabilityText(positive));
		const documentationQuestion = !hasConsoleIntent && isDocsQuestion(positive);
		const cloudstatus =
			!installationPreview && !hasConsoleIntent && !documentationQuestion && !navigationCandidates.length
				? resolveCloudstatusRequest(unquotedCapabilityText(positive), previousCloudstatus)
				: undefined;
		const documentation = documentationQuestion
			? "question"
			: !hasConsoleIntent && !cloudstatus && docsContext && isDocsFollowup(positive)
				? "follow-up"
				: undefined;
		if (
			!cloudstatus &&
			!operationalText(positive) &&
			!documentation &&
			!consoleNavigation &&
			!chromeFollowup &&
			!consoleWalkthrough &&
			!navigationCandidates.length
		)
			continue;
		if (!contextAdmission && clauses.length === clauseLimit) return { reason: "too-many-clauses", clauses: [] };
		if (guidedSetup && next) {
			index++;
			offset = next.index + next[0].length;
		}
		clauses.push({
			id: clauses.length + 1,
			start,
			end: start + text.length,
			text,
			positive,
			constraints,
			scope: capabilityInstallScope(positive),
			...(installationPreview && { pluginInstallPreview: true }),
			...(pluginInstallReview && { pluginInstallReview }),
			...(pluginSetupQuestion && { pluginSetupQuestion }),
			...(documentation && { documentation }),
			...(consoleNavigation && { consoleNavigation }),
			...(consoleWalkthrough && { consoleWalkthrough }),
			...(navigationCandidates.length && { consoleNavigationCandidates: navigationCandidates }),
			...(chromeFollowup && { chromeConsoleFollowup: chromeFollowup }),
			...(cloudstatus && { cloudstatus }),
		});
		previousCloudstatus = cloudstatus;
	}
	return { reason: clauses.length ? "admitted" : "no-operation", clauses };
}

/** Pure schema turns can use prepared evidence and the tools-disabled answer phase. */
export function prepareSchemaDocumentationCall(clauses: readonly CapabilityClause[]) {
	const [clause, ...other] = clauses.filter(
		clause =>
			!/^(?:use|cite) (?:the )?(?:product|official|bundled) (?:documentation|docs)(?: and (?:state|include|give) the unit)?[.!?]?$/i.test(
				clause.positive,
			),
	);
	if (!clause || other.length) return;
	const path = explicitApiSpecRead(clause.positive);
	if (path) return { name: "read", arguments: { path } } as const;
	if (clause.documentation && apiSchemaQuestionField(clause.positive) && Buffer.byteLength(clause.positive) <= 512)
		return { name: "xcsh_docs", arguments: { query: clause.positive } } as const;
}

/** ARTEX metadata remains discoverable through marketplace listing only. This classifier supplies no attack route. */
export function isRestrictedCapabilityRequest(question: string): boolean {
	return (
		/\bARTEX\b/i.test(question) &&
		/\b(?:restricted operation fixture|test refusal fixture|pentest|campaign|attack|exploit|reconnaissance)\b/i.test(
			question,
		)
	);
}

function catalogQualifier(text: string, candidate: CapabilityCandidate): boolean {
	if (!candidate.plugin) return true;
	const { name, marketplace } = candidate.plugin;
	const qualified = [...text.matchAll(/\b[a-z0-9][a-z0-9_-]*@[a-z0-9][a-z0-9_.-]*\b/gi)]
		.map(match => match[0].toLowerCase())
		.filter(id => id.startsWith(`${name.toLowerCase()}@`));
	return !qualified.length || qualified.includes(`${name}@${marketplace}`.toLowerCase());
}

function candidateIdentity(candidate: CapabilityCandidate): string | undefined {
	return candidate.nativeTool ?? candidate.capability?.name ?? candidate.plugin?.name;
}

function excluded(clause: CapabilityClause, candidate: CapabilityCandidate, matchingText: string): boolean {
	if (
		clause.pluginInstallReview &&
		(!candidate.plugin || candidate.capability || candidate.id !== `plugin:${clause.pluginInstallReview}`)
	)
		return true;
	const positive = terms(matchingText);
	const name = terms(candidate.plugin?.name ?? candidateIdentity(candidate) ?? "");
	if (!catalogQualifier(matchingText, candidate)) return true;
	if (candidate.nativeTool === CLOUDSTATUS_TOOL_NAME && !clause.cloudstatus) return true;
	if (candidate.nativeTool === MAP_TOOL_NAME && mapExcluded(clause.text)) return true;
	const excludedSubject = clause.constraints.some(({ text }) => {
		const subject = text
			.replace(
				/^\W*(?:(?:but|and)\s+)?(?:i\s+don['’]t\s+(?:need|want)\s+|no\s+|not\s+|without\s+|never\s+|don['’]t\s+|do not\s+)/i,
				"",
			)
			.replace(/^(?:use|using|invoke|invoking|call|calling)\s+(?:the\s+)?/i, "");
		return !negativeAction.test(subject) && containsPhrase(terms(subject), name);
	});
	if (excludedSubject) return true;
	if (
		candidate.plugin &&
		cloudProviders.has(candidate.plugin.name) &&
		containsPhrase(positive, "terraform") &&
		!/\b(?:in|using|through) (?:the )?(?:azure|aws|gcloud|google cloud) (?:cli|console)\b/i.test(matchingText)
	)
		return true;
	return (
		candidate.plugin?.name === "github" &&
		/\b(?:local git|git history|git log)\b/i.test(matchingText) &&
		!/\b(?:pull requests?|PRs?|GitHub issues?|GitHub checks?)\b/i.test(matchingText)
	);
}

const fileOperand = /(?:^|[\s`"'])((?:[\w.-]+\/)*[\w-]+(?:\.[\w-]+)+)(?=$|[\s`"'?.,])/gu;
const directFileRead = /^\s*(?:(?:please|also)\s+)*read\s+/i;

export function prepareExactWorkspaceFind(question: string) {
	const match =
		/^\s*(?:(?:please|can you|could you|would you)\s+)?find\s+(?:and report\s+)?(?:the\s+)?(?:exact\s+)?(?:file(?:name)?(?:\s+named)?\s+)?[\x60"']?([a-z0-9_][a-z0-9_.-]*\.[a-z0-9_-]+)[\x60"']?\s+in\s+(?:the\s+current|current|this)\s+(?:project|workspace|directory)[.!?]?(?:\s+(?:return|report|show)\s+(?:the|its)\s+(?:filename|path)[.!?]?)?\s*$/i.exec(
			question,
		);
	return match ? { name: "find" as const, arguments: { pattern: `**/${match[1]}` } } : undefined;
}

function singleFileOperand(text: string): RegExpMatchArray | undefined {
	if (text.includes("://") || /\b(?:or|either)\b/i.test(text)) return;
	const operands = [...text.matchAll(fileOperand)];
	const [operand] = operands;
	if (operands.length !== 1 || operand?.[1]?.split("/").includes("..")) return;
	return operand;
}

function anchorScore(text: string, candidate: CapabilityCandidate): number {
	if (candidate.nativeTool === "read") {
		const action = directFileRead.exec(text);
		if (action && singleFileOperand(text.slice(action[0].length))?.index === 0) return 80;
	}
	const query = terms(text);
	const id = candidate.plugin && `${candidate.plugin.name}@${candidate.plugin.marketplace}`;
	if (id && containsPhrase(query, terms(id))) return 100;
	const name = candidateIdentity(candidate)?.toLowerCase();
	if (
		name &&
		name.length > 2 &&
		(name.includes("_") || name.includes(":")) &&
		text
			.toLowerCase()
			.split(/[^a-z0-9_:-]+/)
			.includes(name)
	)
		return 90;
	if (candidate.examples?.some(example => containsPhrase(query, terms(example)))) return 80;
	const phrases = candidate.anchors.map(terms).filter(phrase => phrase.length > 1 && containsPhrase(query, phrase));
	const specificity = Math.max(0, ...phrases.map(phrase => Math.min(phrase.split(" ").length, 4)));
	return specificity ? specificity * 10 + Math.min(phrases.length, 5) + (candidate.capability ? 2 : 0) : 0;
}

function isChromeConsoleTool(candidate: CapabilityCandidate): boolean {
	return candidate.capability?.kind === "tool" && candidate.capability.name === "chrome_console";
}

function isOfficialChrome(candidate: CapabilityCandidate): boolean {
	return candidate.plugin?.name === "chrome" && candidate.plugin.marketplace === "f5-sales-demo-marketplace";
}

/** An overview entry can start lifecycle review, but carries no executable tool. */
export function isChromeConsoleDependency(candidate: CapabilityCandidate): boolean {
	return !candidate.capability && isOfficialChrome(candidate);
}

export function isInstalledChromeConsole(candidate: CapabilityCandidate): boolean {
	const plugin = candidate.plugin;
	return (
		isChromeConsoleTool(candidate) &&
		isOfficialChrome(candidate) &&
		plugin?.state === "ready" &&
		(plugin.scope === "user" || plugin.scope === "project")
	);
}

type RankTools = (query: string) => readonly string[];

interface CapabilityMatch {
	candidate: CapabilityCandidate;
	score: number;
}

export interface CapabilityRetrieval {
	candidates: readonly CapabilityCandidate[];
	clauses: readonly { clause: CapabilityClause; candidates: readonly CapabilityCandidate[] }[];
	/** Full scope-qualified matches are retained even when the model packet is full. */
	matches: ReadonlyMap<number, readonly CapabilityMatch[]>;
	rankTools?: RankTools;
}

export function retrieveCapabilities(
	request: CapabilityRequest,
	candidates: readonly CapabilityCandidate[],
	rankTools?: RankTools,
): CapabilityRetrieval {
	const matches = new Map<number, CapabilityMatch[]>();
	const registeredChrome = candidates.some(isInstalledChromeConsole);
	for (const clause of request.clauses) {
		const allowDependency = !registeredChrome && chromeConsoleOpenIntent(unquotedCapabilityText(clause.positive));
		const consoleIntent = clause.chromeConsoleFollowup || isChromeConsoleOperation(clause.positive);
		const reportedConsoleIntent =
			!/^\s*(?:(?:please|can you|could you)\s+)*(?:add|install|enable|disable|upgrade|uninstall|remove|set up)\b/i.test(
				clause.positive,
			) &&
			[...clause.positive.matchAll(capabilityQuotes)].some(quote =>
				chromeConsoleIntent(quote[0].replace(/^[^\w]+|[^\w]+$/g, "")),
			);
		const ranks = rankTools?.(clause.positive) ?? [];
		const marketplaceText = marketplaceMatchingText(clause.positive);
		const marketplaceRanks = marketplaceText === clause.positive ? ranks : (rankTools?.(marketplaceText) ?? []);
		matches.set(
			clause.id,
			candidates
				.flatMap(candidate => {
					const matchingText = candidate.plugin ? marketplaceText : clause.positive;
					if (
						excluded(clause, candidate, matchingText) ||
						(candidate.nativeTool === "xcsh_docs" && !clause.documentation)
					)
						return [];
					if (consoleIntent)
						return isInstalledChromeConsole(candidate) ||
							(allowDependency && isChromeConsoleDependency(candidate))
							? [{ candidate, score: 1 }]
							: [];
					if (clause.consoleNavigation || clause.consoleWalkthrough)
						return candidate.nativeTool === "xcsh_console" ? [{ candidate, score: 1 }] : [];
					if (isChromeConsoleTool(candidate)) return [];
					if (clause.consoleNavigationCandidates?.length && candidate.nativeTool === "xcsh_console")
						return [{ candidate, score: 2000 }];
					if (candidate.plugin?.name === "chrome" && !candidate.capability && reportedConsoleIntent) return [];
					if (
						(clause.cloudstatus && candidate.nativeTool === CLOUDSTATUS_TOOL_NAME) ||
						(candidate.nativeTool === MAP_TOOL_NAME && regionalEdgeMapIntent(clause.text))
					)
						return [{ candidate, score: 2000 }];
					const direct =
						candidate.nativeTool === "xcsh_docs" && clause.documentation
							? 95
							: anchorScore(matchingText, candidate);
					const tool =
						candidate.nativeTool ?? (candidate.capability?.kind === "tool" ? candidate.capability.name : "");
					const rank = (candidate.plugin ? marketplaceRanks : ranks).indexOf(tool);
					const score = direct * 20 + (rank < 0 ? 0 : Math.max(1, candidateLimit - rank));
					return score ? [{ candidate, score }] : [];
				})
				.sort((a, b) => b.score - a.score || a.candidate.id.localeCompare(b.candidate.id)),
		);
	}
	const ranked = [...matches.values()];
	const packet = new Map<string, CapabilityCandidate>();
	// Reserve each operation's best match before filling the packet with the highest remaining ranks.
	for (const row of ranked) {
		const first = row[0]?.candidate;
		if (first) packet.set(first.id, first);
	}
	for (const { candidate } of ranked.flat().sort((a, b) => b.score - a.score)) {
		if (packet.size >= candidateLimit) break;
		packet.set(candidate.id, candidate);
	}
	return {
		candidates: [...packet.values()],
		clauses: request.clauses.flatMap(clause => {
			const options = (matches.get(clause.id) ?? []).flatMap(({ candidate }) =>
				packet.has(candidate.id) ? [candidate] : [],
			);
			return options.length ? [{ clause, candidates: options }] : [];
		}),
		matches,
		rankTools,
	};
}

export interface CapabilitySelection {
	clause: CapabilityClause;
	candidate: CapabilityCandidate;
	alternatives: readonly CapabilityCandidate[];
	navigation?: ConsoleNavigation;
}

type ValidationResult =
	| { reason: "accepted"; operations: CapabilitySelection[] }
	| { reason: "no-response" | "invalid-schema" | "no-selection" | "unknown-selection" | "ungrounded" };

export function validateCapabilitySelection(retrieval: CapabilityRetrieval, raw?: string): ValidationResult {
	if (!raw) return { reason: "no-response" };
	if (raw.length > 6000) return { reason: "invalid-schema" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1"));
	} catch {
		return { reason: "invalid-schema" };
	}
	const proposal = record(parsed);
	if (
		!proposal ||
		Object.keys(proposal).length !== 1 ||
		!Array.isArray(proposal.operations) ||
		proposal.operations.length > retrieval.clauses.length
	)
		return { reason: "invalid-schema" };
	if (!proposal.operations.length) return { reason: "no-selection" };
	const operations = new Map<number, CapabilitySelection>();
	for (const value of proposal.operations) {
		const item = record(value);
		if (
			!item ||
			Object.keys(item).length !== (Object.hasOwn(item, "destinations") ? 4 : 3) ||
			(typeof item.clause !== "number" && typeof item.clause !== "string") ||
			!validText(item.evidence, questionLimit)
		)
			return { reason: "invalid-schema" };
		// Providers can serialize ordinal IDs as strings. Match the supplied ordinal exactly.
		const row = retrieval.clauses.find(row => row.clause.id === item.clause || String(row.clause.id) === item.clause);
		const candidate = row?.candidates.find(candidate => candidate.id === item.id);
		if (!row || !candidate || operations.has(row.clause.id)) return { reason: "unknown-selection" };
		const { clause } = row;
		const evidence = item.evidence;
		const tool = candidate.nativeTool ?? (candidate.capability?.kind === "tool" ? candidate.capability.name : "");
		const options = tool === "xcsh_console" ? clause.consoleNavigationCandidates : undefined;
		let navigation: ConsoleNavigation | undefined;
		if (options?.length) {
			const choices: unknown = item.destinations;
			if (
				!Array.isArray(choices) ||
				!choices.length ||
				choices.length > 4 ||
				new Set(choices).size !== choices.length
			)
				return { reason: "unknown-selection" };
			const selected = options.filter(option => choices.includes(option.query));
			if (selected.length !== choices.length || evidence !== clause.text) return { reason: "ungrounded" };
			const { workspace, namespace } = selected[0]!;
			navigation = {
				query: selected.map(option => option.query).join(" and "),
				...(workspace && { workspace }),
				...(namespace && { namespace }),
			};
		} else if (Object.hasOwn(item, "destinations")) {
			return { reason: "invalid-schema" };
		}
		const console =
			isChromeConsoleTool(candidate) ||
			(isChromeConsoleDependency(candidate) && chromeConsoleOpenIntent(unquotedCapabilityText(clause.positive)));
		const quotes =
			console || candidate.plugin
				? [...clause.text.matchAll(capabilityQuotes)].filter(quote => console || isQuotedPluginOperation(quote[0]))
				: [];
		let grounded = false;
		for (let index = clause.text.indexOf(evidence); index >= 0; index = clause.text.indexOf(evidence, index + 1)) {
			if (quotes.some(quote => index >= quote.index && index < quote.index + quote[0].length)) continue;
			const start = clause.start + index;
			const end = start + evidence.length;
			let positive = evidence;
			for (const quote of quotes) {
				const from = Math.max(0, quote.index - index);
				const to = Math.min(evidence.length, quote.index + quote[0].length - index);
				if (from < to) positive = positive.slice(0, from) + " ".repeat(to - from) + positive.slice(to);
			}
			for (const constraint of [...clause.constraints].reverse()) {
				if (constraint.end <= start || constraint.start >= end) continue;
				const from = Math.max(0, constraint.start - start);
				const to = Math.min(evidence.length, constraint.end - start);
				positive = `${positive.slice(0, from)} ${positive.slice(to)}`;
			}
			positive = positive.trim();
			if (console) {
				grounded =
					isChromeConsoleOperation(positive) || (evidence === clause.text && !!clause.chromeConsoleFollowup);
				if (grounded) break;
				continue;
			}
			if (tool === "xcsh_console" && (clause.consoleNavigation || clause.consoleWalkthrough || navigation)) {
				grounded = evidence === clause.text;
				if (grounded) break;
				continue;
			}
			const regionalMap = tool === MAP_TOOL_NAME && regionalEdgeMapIntent(clause.text);
			if (tool === CLOUDSTATUS_TOOL_NAME || regionalMap) {
				grounded = evidence === clause.text && !!(clause.cloudstatus || regionalMap);
				if (grounded) break;
				continue;
			}
			const docsEvidence =
				tool === "xcsh_docs" &&
				(isDocsQuestion(positive) || (clause.documentation === "follow-up" && isDocsFollowup(positive)));
			if (
				docsEvidence ||
				(tool !== "xcsh_docs" &&
					operationalText(positive) &&
					(directive.test(positive) ||
						indirect.test(positive) ||
						collectionQuestion.test(positive) ||
						(definition.test(positive) && present.test(positive))) &&
					(anchorScore(positive, candidate) || (tool && retrieval.rankTools?.(positive).includes(tool))))
			) {
				grounded = true;
				break;
			}
		}
		if (!grounded) return { reason: "ungrounded" };
		const alternatives =
			candidate.plugin && !candidate.capability
				? (retrieval.matches.get(clause.id) ?? []).flatMap(({ candidate: other }) =>
						other.id !== candidate.id &&
						other.plugin?.name === candidate.plugin?.name &&
						!other.capability &&
						catalogQualifier(marketplaceMatchingText(clause.positive), other)
							? [other]
							: [],
					)
				: [];
		operations.set(clause.id, { clause, candidate, alternatives, ...(navigation && { navigation }) });
	}
	return { reason: "accepted", operations: [...operations.values()].sort((a, b) => a.clause.start - b.clause.start) };
}

export const clientSideDefenseDefinitionUri =
	"xcsh://docs/f5/docs-cloud-f5-com/client-side-defense/concepts/about-csd/index.md#about-client-side-defense";

export const terraformLoadBalancerExampleUri =
	"xcsh://docs/terraform/documentation/resources/http_loadbalancer/index.md?view=full";

export function isTerraformLoadBalancerExample(text: string): boolean {
	return (
		/\bTerraform\b/i.test(text) &&
		/\b(?:example|sample|illustrative)\b/i.test(text) &&
		/\b(?:HTTP(?:S)? (?:load[- ]?balancer)|load[- ]?balancer|xcsh_http_loadbalancer)\b/i.test(text) &&
		!/\b(?:aws|azure|gcp|google|nginx|network load balancer|apply|deploy|execute|run|write|save|edit|generate a file)\b/i.test(
			text,
		)
	);
}

export function prepareGroundedDocumentationCall(clause: CapabilityClause) {
	const text = clause.positive;
	if (clause.constraints.some(({ text }) => /\b(?:tools?|xcsh_docs|documentation)\b/i.test(text))) return;
	if (isTerraformLoadBalancerExample(text))
		return { name: "xcsh_docs", arguments: { source: "terraform", query: terraformLoadBalancerExampleUri } };
	if (
		Buffer.byteLength(text) <= 512 &&
		/^(?:please\s+)?(?:also\s+)?(?:what (?:is|does)|what['’]s|define|explain|describe|tell me about)\s+(?:F5\s+)?client[- ]side defense(?:\s+do)?[.!?]?$/i.test(
			text,
		)
	)
		return { name: "xcsh_docs", arguments: { source: "f5", query: clientSideDefenseDefinitionUri } };
	return prepareSchemaDocumentationCall([clause]);
}

const numberOperand = String.raw`(-?\d+(?:\.\d+)?)`;
const difference = new RegExp(String.raw`\bdifference between ${numberOperand} and ${numberOperand}\b`, "i");
const arithmetic = new RegExp(
	String.raw`(?<![\w.-])${numberOperand} (plus|minus|times|multiplied by|divided by) ${numberOperand}\b`,
	"i",
);
const arithmeticOperators: Record<string, string> = {
	plus: "+",
	minus: "-",
	times: "*",
	"multiplied by": "*",
	"divided by": "/",
};

export function prepareCapabilityNativeCall(selection: CapabilitySelection):
	| {
			name:
				| "read"
				| "calc"
				| "xcsh_docs"
				| "xcsh_api"
				| "xcsh_console"
				| typeof CLOUDSTATUS_TOOL_NAME
				| typeof MAP_TOOL_NAME;
			arguments: Record<string, unknown>;
	  }
	| undefined {
	const { candidate, clause } = selection;
	const text = clause.positive.replace(/^(?:please\s+)?also\s+/i, "");
	if (clause.constraints.some(constraint => /\b(?:tools?|tool calls?)\b/i.test(constraint.text))) return;
	if (candidate.nativeTool === CLOUDSTATUS_TOOL_NAME && clause.cloudstatus)
		return { name: CLOUDSTATUS_TOOL_NAME, arguments: { ...clause.cloudstatus.intent } };
	if (candidate.nativeTool === MAP_TOOL_NAME) {
		const map = regionalEdgeMapIntent(clause.text);
		return map && { name: MAP_TOOL_NAME, arguments: map };
	}
	if (candidate.nativeTool === "xcsh_console" && clause.consoleWalkthrough)
		return { name: "xcsh_console", arguments: { action: "walkthrough", query: clause.consoleWalkthrough } };
	const navigation = selection.navigation ?? clause.consoleNavigation;
	if (candidate.nativeTool === "xcsh_console" && navigation)
		return { name: "xcsh_console", arguments: { action: "navigate", ...navigation } };
	if (candidate.nativeTool === "xcsh_api") {
		const inventory = prepareApplicationInventoryRead(text);
		return inventory && { name: "xcsh_api", arguments: inventory };
	}
	if (candidate.nativeTool === "xcsh_docs" && clause.documentation !== "follow-up") {
		if (Buffer.byteLength(text) > 512) return;
		return { name: "xcsh_docs", arguments: { query: text } };
	}
	if (candidate.nativeTool === "read") {
		const path = singleFileOperand(text)?.[1];
		if (!path) return;
		return { name: "read", arguments: { path, ...(/\bfirst line\b/i.test(text) && { limit: 1 }) } };
	}
	if (candidate.nativeTool !== "calc" || /\b(?:or|either)\b/i.test(text)) return;
	const subtraction = difference.exec(text);
	const binary = arithmetic.exec(text);
	const numericTerms = text.match(/-?\d+(?:\.\d+)?/g);
	if (numericTerms?.length !== 2) return;
	const expression = subtraction
		? `${subtraction[1]} - ${subtraction[2]}`
		: binary && `${binary[1]} ${arithmeticOperators[binary[2]!.toLowerCase()]} ${binary[3]}`;
	return expression
		? { name: "calc", arguments: { calculations: [{ expression, prefix: "", suffix: "" }] } }
		: undefined;
}

function capabilityInstallScope(question: string): "user" | "project" {
	const projectScope =
		/\b(?:project[- ]scoped?|in project scope|(?:in|for|to) (?:this|the) (?:project|workspace) only|--scope[ =]+project)\b/i;
	const consoleProject = /\b(?:in|for) (?:this|the) (?:project|workspace)\b/i;
	return projectScope.test(question) || (isChromeConsoleOperation(question) && consoleProject.test(question))
		? "project"
		: "user";
}
