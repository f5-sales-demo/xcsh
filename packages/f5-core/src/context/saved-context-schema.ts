import { normalizeXcshCredentialInput } from "@f5-sales-demo/pi-utils/xcsh-auth";
import { isContextId, type SavedXcConnection } from "@f5-sales-demo/pi-utils/xcsh-profile";
import Ajv from "ajv";
import schema from "./context-schema.json";
import { httpsOrigin } from "./xcsh-scim";

const ajv = new Ajv({ allErrors: false, ownProperties: true });
ajv.addFormat("uri", value => URL.canParse(value));
ajv.addFormat(
	"date-time",
	value =>
		/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(value) &&
		Number.isFinite(Date.parse(value)),
);
const matchesSchema = ajv.compile<SavedXcConnection>(schema);

export function savedContextOrigin(value: string): string | undefined {
	return /^https:\/\//i.test(value) && !/[\s\\\p{Cc}]/u.test(value) ? httpsOrigin(value) : undefined;
}

export function isSavedContextToken(value: string): boolean {
	return /^[!-~]+$/.test(value) && normalizeXcshCredentialInput(value, "XCSH_API_TOKEN") === value;
}

/** Validate a complete login profile. Diagnostics deliberately omit field values. */
export function validateSavedContextRecord(value: unknown, id: string): SavedXcConnection | undefined {
	if (!isContextId(id) || !matchesSchema(value) || value.id !== id) return;
	const apiUrl = savedContextOrigin(value.apiUrl);
	if (!apiUrl || !isSavedContextToken(value.apiToken)) return;
	if (value.knowledgeSources?.some(entry => /[\p{Cc}]/u.test(entry.url))) return;
	if (Object.values(value.env ?? {}).some(entry => entry.includes("\0"))) return;
	if (value.sensitiveKeys?.some(key => !Object.hasOwn(value.env ?? {}, key))) return;
	const excluded = new Set(value.excludeSkills);
	if (value.includeSkills?.some(skill => excluded.has(skill))) return;
	return { ...value, apiUrl };
}
