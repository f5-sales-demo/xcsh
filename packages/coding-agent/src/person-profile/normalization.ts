import { Value } from "@sinclair/typebox/value";
import { PersonFactsSchema, type PersonProfile, type UserProfile, type UserProfileObservation } from "./schema";

type EmailValue = NonNullable<UserProfile["email"]>;
type Manager = NonNullable<UserProfile["manager"]>;

export function normalizeEmailAddress(address: string): string {
	const normalized = address.trim().toLowerCase().normalize("NFC");
	return Value.Check(PersonFactsSchema.properties.email.anyOf[0], normalized) ? normalized : address;
}

function normalizeEmailValue(value: EmailValue): EmailValue {
	if (typeof value === "string") return normalizeEmailAddress(value);
	return [...new Set(value.map(normalizeEmailAddress))];
}

function normalizeManagerEmails(manager: Manager): void {
	if (manager.email !== undefined) manager.email = normalizeEmailAddress(manager.email);
}

export function normalizeFactEmails(facts: UserProfile): void {
	if (facts.email !== undefined) facts.email = normalizeEmailValue(facts.email);
	if (facts.manager) normalizeManagerEmails(facts.manager);
}

export function normalizeObservationEmails(observation: UserProfileObservation): UserProfileObservation {
	if (observation.field === "email") observation.value = normalizeEmailValue(observation.value as EmailValue);
	if (observation.field === "manager") normalizeManagerEmails(observation.value as Manager);
	return observation;
}

/** Existing profiles can contain email values written before normalization was applied. */
export function normalizeProfileEmails(profile: PersonProfile): PersonProfile {
	normalizeFactEmails(profile.facts);
	for (const observation of profile.observations) normalizeObservationEmails(observation);
	return profile;
}
