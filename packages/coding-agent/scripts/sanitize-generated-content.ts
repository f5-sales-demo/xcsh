const IPV4_RE = /(?<![A-Za-z0-9.])((?:[0-9]{1,3}\.){3}[0-9]{1,3})(?:\/([0-9]{1,2}))?(?![A-Za-z0-9.])/g;
const DOTTED_VERSION_PREFIX_RE =
	/(?:(?:chrome|headlesschrome|chromium|firefox|safari|edg|edge|opera)\/\s*$|[A-Za-z0-9_.-]*version[A-Za-z0-9_.-]*\s*[:=]\s*['"`]?\s*$|version[A-Za-z0-9_.-]*\)?\.to(?:be|equal)\(\s*['"`]?\s*$)/i;
const SVG_PATH_ATTRIBUTE_RE = /(?:^|\s)d\s*=\s*(['"])/gi;
const RFC_8555_TERM_RE =
	/_acme-challenge|\bAutomated Certificate Management Environment\s*\(ACME\)|\bRFC\s*8555\s*\(ACME\)|\bACME\s*\(RFC\s*8555\)|\bACME\s+(?:account|authorization|certificate|challenge|client|directory|issuers?|nonce|order|protocol|server|service)\b|\/certificate_management\/acme_issuer(?=[/"])|\/api\/config\/namespaces\/\{(?:metadata\.)?namespace\}\/acme_issuers(?=\/|")|\bves\.io\.schema\.acme_issuer\.API(?:\.(?:Create|Delete|Get|List|Replace))?\b|(?<=["'])(?:acme-issuers|acme_issuer)(?=["']\s*:)/gi;
const RFC_8555_TOKEN_RE = /\0RFC8555_([0-9]+)\0/g;
const SECRET_CONTEXT_TERM_RE = /access|auth|api|credential|creds|key|passw(?:or)?d|secret|token/i;
const SYNTHETIC_NAMESPACE_EXAMPLE_RE = /When namespace = \\"system\\", all alerts for the tenant will be returned\./g;
const AZURE_SUBSCRIPTION_ID_RE =
	/((?:\b[A-Za-z0-9_-]*subscription[_-]?id(?:_[A-Za-z0-9_-]+)?\b|--subscription\b|\bsubscriptions\/)[\s\\=:"'${}]{0,32})[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const AZURE_SUBSCRIPTION_PLACEHOLDER = "<subscription-id>";
const HEX_ENCODED_VALUE_RE = /\b((?:[0-9a-f]{2}){16,})(:[0-9a-f]{64})\b/gi;
const GENERATED_IDENTITY_RE = /("(namespace|tenant|first_name|last_name)"\s*:\s*)"([^"\n]*)"/g;
const SAFE_GENERATED_NAMESPACES = new Set(["*", "$XCSH_NAMESPACE", "demo-app", "shared", "system"]);
const SAFE_GENERATED_TENANTS = new Set(["$XCSH_TENANT", "example-corp"]);
type Ipv4Address = readonly [number, number, number, number];
type Ipv4Range = readonly [Ipv4Address, number];

const NON_GLOBAL_RANGES: readonly Ipv4Range[] = [
	[[0, 0, 0, 0], 8],
	[[10, 0, 0, 0], 8],
	[[100, 64, 0, 0], 10],
	[[127, 0, 0, 0], 8],
	[[169, 254, 0, 0], 16],
	[[172, 16, 0, 0], 12],
	[[192, 0, 0, 0], 24],
	[[192, 0, 2, 0], 24],
	[[192, 168, 0, 0], 16],
	[[198, 18, 0, 0], 15],
	[[198, 51, 100, 0], 24],
	[[203, 0, 113, 0], 24],
	[[224, 0, 0, 0], 4],
	[[240, 0, 0, 0], 4],
];

const GLOBAL_PROTOCOL_HOSTS = new Set([9, 10]);
const DOCUMENTATION_PREFIXES: readonly (readonly [number, number, number])[] = [
	[192, 0, 2],
	[198, 51, 100],
	[203, 0, 113],
];

interface ProtectedRfc8555Terms {
	text: string;
	terms: string[];
}

/**
 * Serialize generated data with structural newlines but without indentation bloat.
 *
 * Large embedded catalogs used to serialize an entire API specification onto one physical line. Besides making
 * diffs and compiler diagnostics unusable, that joined unrelated prose and the following JSON value into one
 * scanner input line. A description containing a credential-related noun could therefore make the next ordinary
 * string look like an assigned secret. JSON's pretty-printer supplies correct string-aware boundaries. Following
 * credential-context lines with fixed JSON whitespace keeps the next token outside scanners' short separator
 * windows without bloating every generated line.
 */
export function serializeGeneratedValue(value: unknown): string {
	const serialized = JSON.stringify(value, null, "\t");
	if (serialized === undefined) throw new TypeError("Generated values must be JSON-serializable");
	const lines = serialized.replace(/^\t+/gm, "").split("\n");
	return lines
		.map((line, index) => (index > 0 && SECRET_CONTEXT_TERM_RE.test(lines[index - 1]) ? `      ${line}` : line))
		.join("\n");
}

function protectRfc8555Terms(text: string): ProtectedRfc8555Terms {
	const terms: string[] = [];
	return {
		text: text.replace(RFC_8555_TERM_RE, term => {
			const token = `\0RFC8555_${terms.length}\0`;
			terms.push(term);
			return token;
		}),
		terms,
	};
}

/** Count uses of the name that are not RFC 8555 terminology. */
export function countAcmePlaceholderOccurrences(text: string): number {
	let count = 0;
	for (let index = 0; index <= text.length - 4; index++) {
		if (!isAcmeAt(text, index)) continue;
		if (isRfc8555TermAt(text, index)) continue;
		count++;
	}
	return count;
}

/** Match ASCII text without allocating a lower-cased copy of a generated artifact. */
function matchesAsciiIgnoreCaseAt(text: string, index: number, expected: string): boolean {
	if (index < 0 || index + expected.length > text.length) return false;
	for (let offset = 0; offset < expected.length; offset++) {
		if ((text.charCodeAt(index + offset) | 0x20) !== expected.charCodeAt(offset)) return false;
	}
	return true;
}

function isAcmeAt(text: string, index: number): boolean {
	return matchesAsciiIgnoreCaseAt(text, index, "acme");
}

/**
 * Avoid applying the full RFC matcher to every byte of the 42 MB generated API index. Almost all
 * occurrences there are the DNS-01 label, which we can recognize directly. The remaining handful
 * of candidates use a small bounded excerpt, retaining the exact RFC matcher for all other terms.
 */
function isRfc8555TermAt(text: string, index: number): boolean {
	if (index > 0 && text.charCodeAt(index - 1) === 0x5f && matchesAsciiIgnoreCaseAt(text, index, "acme-challenge")) {
		return true;
	}

	const excerptStart = Math.max(0, index - 96);
	const excerpt = text.slice(excerptStart, Math.min(text.length, index + 96));
	for (const match of excerpt.matchAll(RFC_8555_TERM_RE)) {
		const matchStart = excerptStart + (match.index ?? 0);
		const matchEnd = matchStart + match[0].length;
		if (matchStart <= index && index < matchEnd) return true;
	}
	return false;
}

/**
 * Replace fictitious ACME tenants, companies, and hosts with the Example pattern while preserving
 * registered RFC 8555 terminology.
 */
export function sanitizeAcmePlaceholders(text: string): string {
	const protectedTerms = protectRfc8555Terms(text);
	const sanitized = protectedTerms.text
		.replace(/ACME/g, "Example")
		.replace(/Acme/g, "Example")
		.replace(/acme/g, "example");
	return sanitized.replace(RFC_8555_TOKEN_RE, (token, index: string) => protectedTerms.terms[Number(index)] ?? token);
}

/** Keep generated namespace examples synthetic without changing their documented behavior. */
export function sanitizeSyntheticNamespaceExamples(text: string): string {
	return text.replace(
		SYNTHETIC_NAMESPACE_EXAMPLE_RE,
		"When namespace = demo-app, all alerts for the tenant will be returned.",
	);
}

/** Replace identity-bearing generated examples without changing wildcard or configured-source semantics. */
export function sanitizeIdentityExamples(text: string): string {
	return text.replace(GENERATED_IDENTITY_RE, (_whole, prefix: string, key: string, value: string) => {
		switch (key) {
			case "namespace":
				return SAFE_GENERATED_NAMESPACES.has(value) || /^<[^>]+>$/.test(value)
					? `${prefix}${JSON.stringify(value)}`
					: `${prefix}"demo-app"`;
			case "tenant":
				return SAFE_GENERATED_TENANTS.has(value) || /^<[^>]+>$/.test(value)
					? `${prefix}${JSON.stringify(value)}`
					: `${prefix}"example-corp"`;
			case "first_name":
				return `${prefix}"<given-name>"`;
			case "last_name":
				return `${prefix}"<surname-initial>"`;
			default:
				return `${prefix}${JSON.stringify(value)}`;
		}
	});
}

/** Replace generated Azure subscription identifiers with the documented placeholder. */
function sanitizePlainAzureSubscriptionIds(text: string): string {
	return text.replace(
		AZURE_SUBSCRIPTION_ID_RE,
		(_whole, prefix: string) => `${prefix}${AZURE_SUBSCRIPTION_PLACEHOLDER}`,
	);
}

export function sanitizeAzureSubscriptionIds(text: string): string {
	return sanitizePlainAzureSubscriptionIds(text).replace(
		HEX_ENCODED_VALUE_RE,
		(whole, payload: string, suffix: string) => {
			try {
				const decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(payload, "hex"));
				const sanitized = sanitizePlainAzureSubscriptionIds(decoded);
				return decoded === sanitized ? whole : `${Buffer.from(sanitized, "utf8").toString("hex")}${suffix}`;
			} catch {
				return whole;
			}
		},
	);
}

function parseIpv4(value: string): Ipv4Address | undefined {
	const octets = value.split(".").map(Number);
	if (octets.length !== 4 || octets.some(octet => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
		return undefined;
	}
	return [octets[0], octets[1], octets[2], octets[3]];
}

function toInteger(address: Ipv4Address): number {
	return ((address[0] * 256 + address[1]) * 256 + address[2]) * 256 + address[3];
}

function inRange(address: Ipv4Address, [base, prefix]: Ipv4Range): boolean {
	const divisor = 2 ** (32 - prefix);
	return Math.floor(toInteger(address) / divisor) === Math.floor(toInteger(base) / divisor);
}

function isGloballyRoutableUnicast(address: Ipv4Address): boolean {
	if (address[0] === 192 && address[1] === 0 && address[2] === 0 && GLOBAL_PROTOCOL_HOSTS.has(address[3])) {
		return true;
	}
	return !NON_GLOBAL_RANGES.some(range => inRange(address, range));
}

function isDottedVersion(text: string, offset: number): boolean {
	return DOTTED_VERSION_PREFIX_RE.test(text.slice(Math.max(0, offset - 96), offset));
}

function isInsideSvgPathData(text: string, offset: number): boolean {
	const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
	const prefix = text.slice(lineStart, offset);
	for (const match of prefix.matchAll(SVG_PATH_ATTRIBUTE_RE)) {
		const quote = match[1];
		if (!prefix.slice((match.index ?? 0) + match[0].length).includes(quote)) return true;
	}
	return false;
}

function hashAddress(value: string): number {
	let hash = 0x811c9dc5;
	for (const character of value) {
		hash ^= character.charCodeAt(0);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash;
}

function documentationAddress(value: string, prefixText?: string): string {
	const hash = hashAddress(value);
	const network = DOCUMENTATION_PREFIXES[hash % DOCUMENTATION_PREFIXES.length];
	let host = (Math.floor(hash / DOCUMENTATION_PREFIXES.length) % 254) + 1;
	if (prefixText === undefined) return `${network.join(".")}.${host}`;

	const originalPrefix = Number(prefixText);
	const prefix = Math.max(24, originalPrefix);
	const hostMask = 0xff << (32 - prefix);
	host &= hostMask;
	return `${network.join(".")}.${host}/${prefix}`;
}

/** Replace unsafe generated IPv4 examples with deterministic RFC 5737 values. */
export function sanitizePublicIpv4Examples(text: string): string {
	return text.replace(IPV4_RE, (whole: string, value: string, prefix: string | undefined, offset: number) => {
		const address = parseIpv4(value);
		if (!address || (prefix !== undefined && Number(prefix) > 32)) return whole;
		if (!isGloballyRoutableUnicast(address)) return whole;
		if (isDottedVersion(text, offset) || isInsideSvgPathData(text, offset)) return whole;
		return documentationAddress(value, prefix);
	});
}

/**
 * The catalog is captured from a live console, so it carries whatever tenant the operator who
 * captured it was signed in to — typically a personal staging tenant named after them. That is a
 * real identifier and must not be committed to a public repository (#2659). Rewrite it at the write
 * site so a re-capture cannot reintroduce it.
 */
export function sanitizeTenantHosts(text: string): string {
	return (
		text
			.replace(/\b[a-z0-9][a-z0-9-]*\.staging\.volterra\.us\b/gi, "example.staging.volterra.us")
			// Catalog prose names the tenant too ("on the live <name> staging tenant"). Matched by shape
			// rather than by the person's name, so this file never has to carry the identifier it removes.
			.replace(/\b(?!example\b)[A-Za-z][\w.-]*(?=\s+staging\s+tenant\b)/g, "example")
	);
}
