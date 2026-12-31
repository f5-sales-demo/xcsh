import { Value } from "@sinclair/typebox/value";
import { PROFILE_COLLECTORS } from "./collectors";
import { defaultProfilePath } from "./default-location";
import { normalizeFactEmails, normalizeObservationEmails, normalizeProfileEmails } from "./normalization";
import { PrivateProfileStore, type ProfileResetLease, type ProfileStoreStatus } from "./private-store";
import {
	expandObservations,
	forgetPersonalProperties,
	observationPropertyId,
	putPersonalProperties,
	recordObservation,
	syncPropertyProvenance,
} from "./properties";
import {
	accountKey,
	emptyProfile,
	FieldSchema,
	PersonFactsSchema,
	type PersonProfile,
	PropertyIdSchema,
	type ProviderAccount,
	type UserProfile,
	type UserProfileObservation,
	validateFacts,
	validateProfile,
} from "./schema";
export interface ProfileCollection {
	facts: UserProfile;
	observations: UserProfileObservation[];
	sourceState?: {
		state: "ready" | "setup_required" | "unavailable" | "degraded" | "rate_limited" | "error";
		reason?:
			| "cli_missing"
			| "not_authenticated"
			| "expired"
			| "permission_denied"
			| "dependency_missing"
			| "network"
			| "rate_limited"
			| "invalid_response";
		retryAt?: string;
	};
}
export interface ProfileCollector {
	readonly id: string;
	readonly name: string;
	readonly dependsOn?: readonly string[];
	readonly timeoutMs?: number;
	readonly authoritativeFields?: readonly string[];
	available(signal?: AbortSignal): Promise<boolean>;
	collect(signal?: AbortSignal): Promise<Partial<UserProfile> | ProfileCollection>;
}
export interface ExtensionProfileCollector extends Omit<ProfileCollector, "collect"> {
	collect(signal?: AbortSignal): Promise<ProfileCollection>;
}
function cancelled(signal?: AbortSignal) {
	if (signal?.aborted) throw new Error("Person profile operation cancelled");
}
function normalize(value: unknown): unknown {
	if (typeof value === "string") return value.trim().normalize("NFC");
	if (Array.isArray(value)) return value.map(normalize);
	if (value && typeof value === "object")
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v)]));
	return value;
}
function sameFactValue(field: keyof UserProfile, before: unknown, after: unknown): boolean {
	if (field === "email" && before !== undefined && after !== undefined) {
		const saved = new Set(Array.isArray(before) ? before : [before]);
		const incoming = new Set(Array.isArray(after) ? after : [after]);
		return saved.size === incoming.size && [...saved].every(address => incoming.has(address));
	}
	return JSON.stringify(before) === JSON.stringify(after);
}
function revisionState(profile: PersonProfile): string {
	const { collectionState, updatedAt: _, ...stable } = profile;
	return JSON.stringify({
		...stable,
		collectionState: Object.fromEntries(
			Object.entries(collectionState ?? {}).map(([id, state]) => [id, { state: state.state, reason: state.reason }]),
		),
	});
}
function applySuppression(
	facts: UserProfile,
	suppressed: PersonProfile["suppressed"],
	properties: PersonProfile["suppressedProperties"] = {},
	accounts: PersonProfile["suppressedAccounts"] = {},
): UserProfile {
	const pruneEmail = (value: unknown): unknown => {
		if (typeof value === "string") return /[^\s/@]+@[^\s/@]+/.test(value) ? undefined : value;
		if (Array.isArray(value)) return value.map(pruneEmail).filter(v => v !== undefined);
		if (value && typeof value === "object") {
			const entries = Object.entries(value)
				.map(([key, v]) => [key, pruneEmail(v)])
				.filter(([, v]) => v !== undefined);
			return entries.length ? Object.fromEntries(entries) : undefined;
		}
		return value;
	};
	const result: UserProfile = {};
	for (const [field, original] of Object.entries(facts)) {
		const key = field as keyof UserProfile;
		if (suppressed[key]) continue;
		let value = suppressed.email ? pruneEmail(original) : original;
		if (key === "additionalProperty" && Array.isArray(value))
			value = value.filter(
				property =>
					property &&
					typeof property === "object" &&
					!Object.hasOwn(properties, property.propertyID) &&
					Value.Check(PersonFactsSchema.properties.additionalProperty.items, property),
			);
		if (key === "accounts" && Array.isArray(value))
			value = value.filter(
				account =>
					Value.Check(PersonFactsSchema.properties.accounts.items, account) &&
					!Object.hasOwn(accounts, accountKey(account)),
			);
		if (suppressed.email && Array.isArray(original) && original.length && Array.isArray(value) && !value.length)
			continue;
		if (value !== undefined && Value.Check(PersonFactsSchema.properties[key], value))
			Object.assign(result, { [key]: value });
	}
	return result;
}
/** One OS-user boundary. Never derives identity from cwd, provider, model or transport. */
export class PersonProfileService {
	readonly #collectors = new Map<string, ProfileCollector>();
	readonly #registrants = new Map<string, string>();
	readonly #store: PrivateProfileStore<PersonProfile>;
	constructor(
		readonly path = defaultProfilePath("user-profile.json"),
		lockTimeoutMs = 10000,
	) {
		this.#store = new PrivateProfileStore(
			path,
			emptyProfile,
			validateProfile,
			profile => {
				profile.state = Object.keys(profile.facts).length || profile.observations.length ? "ready" : "empty";
			},
			"person",
			lockTimeoutMs,
			2,
		);
	}
	registerProfileCollector(collector: ProfileCollector, registrant?: string): void {
		// Preserve the built-in bootstrap adapter and separately register richer plugin evidence.
		// A plugin never replaces another source merely by choosing the same ID.
		if (collector && registrant && this.#collectors.has(collector.id) && !this.#registrants.has(collector.id)) {
			collector = { ...collector, id: `${collector.id}_extension` };
		}
		if (
			!collector ||
			typeof collector !== "object" ||
			typeof collector.name !== "string" ||
			!collector.name.trim() ||
			collector.name.length > 128 ||
			!/^[a-z][a-z0-9_-]{0,63}$/.test(collector.id) ||
			["user", "conversation", "inference"].includes(collector.id) ||
			(this.#collectors.has(collector.id) && (!registrant || this.#registrants.get(collector.id) !== registrant)) ||
			typeof collector.available !== "function" ||
			typeof collector.collect !== "function" ||
			(collector.timeoutMs !== undefined &&
				(!Number.isInteger(collector.timeoutMs) || collector.timeoutMs < 1000 || collector.timeoutMs > 60000)) ||
			(collector.authoritativeFields !== undefined &&
				(!Array.isArray(collector.authoritativeFields) ||
					collector.authoritativeFields.some(f => !Value.Check(FieldSchema, f)))) ||
			(collector.dependsOn !== undefined &&
				(!Array.isArray(collector.dependsOn) ||
					collector.dependsOn.some(id => !/^[a-z][a-z0-9_-]{0,63}$/.test(id) || id === collector.id)))
		)
			throw new Error("Invalid person profile collector");
		if (registrant) this.#registrants.set(collector.id, registrant);
		this.#collectors.set(
			collector.id,
			Object.freeze({
				...collector,
				available: collector.available.bind(collector),
				collect: collector.collect.bind(collector),
			}),
		);
	}
	listCollectors(): { id: string; name: string }[] {
		return [...this.#collectors.values()].map(({ id, name }) => ({ id, name }));
	}
	unregisterProfileCollector(id: string, registrant?: string): boolean {
		if (
			registrant &&
			this.#registrants.get(id) !== registrant &&
			this.#registrants.get(`${id}_extension`) === registrant
		)
			id = `${id}_extension`;
		if (this.#registrants.get(id) !== registrant) return false;
		this.#registrants.delete(id);
		return this.#collectors.delete(id);
	}
	unregisterProfileCollectorsByRegistrant(registrant: string): number {
		let removed = 0;
		for (const [id, owner] of this.#registrants) {
			if (owner !== registrant) continue;
			this.#registrants.delete(id);
			if (this.#collectors.delete(id)) removed++;
		}
		return removed;
	}
	async get(): Promise<PersonProfile> {
		return normalizeProfileEmails(await this.#store.get());
	}
	status(): Promise<ProfileStoreStatus> {
		return this.#store.status();
	}
	reset(signal?: AbortSignal): Promise<boolean> {
		return this.#store.reset(signal);
	}
	acquireResetLease(signal?: AbortSignal): Promise<ProfileResetLease> {
		return this.#store.acquireResetLease(signal);
	}
	async #mutate(
		change: (profile: PersonProfile) => void,
		revision?: number,
		signal?: AbortSignal,
		canCommit?: () => boolean,
		isRevisionRelevant?: (before: PersonProfile, after: PersonProfile) => boolean,
	): Promise<PersonProfile> {
		return this.#store.mutate(
			profile => {
				normalizeProfileEmails(profile);
				change(profile);
				const beforeProperties = JSON.stringify(profile.facts.additionalProperty);
				profile.facts = applySuppression(
					profile.facts,
					profile.suppressed,
					profile.suppressedProperties,
					profile.suppressedAccounts,
				);
				const accountKeys = new Set((profile.facts.accounts ?? []).map(accountKey));
				for (const key of Object.keys(profile.accountProvenance ?? {}))
					if (!accountKeys.has(key)) delete profile.accountProvenance?.[key];
				if (beforeProperties !== JSON.stringify(profile.facts.additionalProperty))
					syncPropertyProvenance(profile, new Date().toISOString());
				for (const field of Object.keys(profile.provenance) as (keyof UserProfile)[])
					if (profile.facts[field] === undefined) delete profile.provenance[field];
				profile.observations = profile.observations.flatMap(observation => {
					const facts = applySuppression(
						{ [observation.field]: observation.value },
						profile.suppressed,
						profile.suppressedProperties,
						profile.suppressedAccounts,
					);
					const value = facts[observation.field];
					return value === undefined ? [] : [{ ...observation, value }];
				});
			},
			revision,
			signal,
			canCommit,
			isRevisionRelevant,
		);
	}
	async update(
		input: UserProfile,
		revision?: number,
		signal?: AbortSignal,
		canCommit?: () => boolean,
	): Promise<PersonProfile> {
		validateFacts(input);
		const facts = normalize(input);
		validateFacts(facts);
		normalizeFactEmails(facts);
		return this.#mutate(
			profile => {
				for (const [field, value] of Object.entries(facts)) {
					const key = field as keyof UserProfile;
					if (key === "additionalProperty") {
						putPersonalProperties(
							profile,
							facts.additionalProperty!,
							"user",
							"conversation",
							new Date().toISOString(),
						);
						continue;
					}
					if (key === "accounts") {
						const now = new Date().toISOString();
						profile.accountProvenance ??= {};
						profile.suppressedAccounts ??= {};
						const merged = new Map((profile.facts.accounts ?? []).map(account => [accountKey(account), account]));
						for (const account of facts.accounts ?? []) {
							const identity = accountKey(account);
							merged.set(identity, account);
							profile.accountProvenance[identity] = {
								owner: "user",
								source: "conversation",
								observedAt: now,
							};
							delete profile.suppressedAccounts[identity];
						}
						profile.facts.accounts = [...merged.values()];
						delete profile.suppressed.accounts;
						profile.observations = profile.observations.filter(o => o.field !== key);
						continue;
					}
					if (sameFactValue(key, profile.facts[key], value) && profile.provenance[key]?.owner === "user") continue;
					Object.assign(profile.facts, { [key]: value });
					profile.provenance[key] = {
						owner: "user",
						source: "conversation",
						observedAt: new Date().toISOString(),
					};
					delete profile.suppressed[key];
					profile.observations = profile.observations.filter(o => o.field !== key);
				}
			},
			revision,
			signal,
			canCommit,
		);
	}
	async forget(
		fields: readonly string[],
		revision?: number,
		signal?: AbortSignal,
		canCommit?: () => boolean,
		propertyIds: readonly string[] = [],
	): Promise<PersonProfile> {
		if (
			(!fields.length && !propertyIds.length) ||
			fields.some(f => !Value.Check(FieldSchema, f)) ||
			propertyIds.length > 100 ||
			propertyIds.some(id => !Value.Check(PropertyIdSchema, id))
		)
			throw new Error("Invalid person profile fields");
		return this.#mutate(
			profile => {
				if (propertyIds.length) forgetPersonalProperties(profile, propertyIds, new Date().toISOString());
				for (const field of fields) {
					const key = field as keyof UserProfile;
					if (key === "additionalProperty") {
						const ids = [
							...new Set([
								...(profile.facts.additionalProperty ?? []).map(property => property.propertyID),
								...profile.observations.map(observationPropertyId).filter((id): id is string => Boolean(id)),
							]),
						];
						forgetPersonalProperties(profile, ids, new Date().toISOString());
					}
					if (key === "accounts") {
						profile.suppressedAccounts ??= {};
						const now = new Date().toISOString();
						for (const account of profile.facts.accounts ?? []) {
							const identity = accountKey(account);
							profile.suppressedAccounts[identity] = { forgottenAt: now };
							delete profile.accountProvenance?.[identity];
						}
					}
					delete profile.facts[key];
					delete profile.provenance[key];
					profile.observations = profile.observations.filter(o => o.field !== key);
					profile.suppressed[key] ??= { forgottenAt: new Date().toISOString() };
				}
			},
			revision,
			signal,
			canCommit,
		);
	}

	async observeAccount(
		account: ProviderAccount,
		source: string,
		signal?: AbortSignal,
		canCommit?: () => boolean,
	): Promise<PersonProfile> {
		validateFacts({ accounts: [account] });
		const key = accountKey(account);
		return this.#mutate(
			profile => {
				if (
					profile.suppressed.accounts ||
					Object.hasOwn(profile.suppressedAccounts ?? {}, key) ||
					profile.accountProvenance?.[key]?.owner === "user"
				)
					return;

				const accounts = profile.facts.accounts ?? [];
				const index = accounts.findIndex(entry => accountKey(entry) === key);
				if (index < 0 && accounts.length >= PersonFactsSchema.properties.accounts.maxItems!) return;
				const updated = [...accounts];
				if (index < 0) updated.push(account);
				else updated[index] = account;
				profile.facts.accounts = updated;
				profile.accountProvenance ??= {};
				profile.accountProvenance[key] = { owner: source, source, observedAt: new Date().toISOString() };
			},
			undefined,
			signal,
			canCommit,
		);
	}

	async observe(
		observations: UserProfileObservation[],
		revision?: number,
		signal?: AbortSignal,
		canCommit?: () => boolean,
	): Promise<PersonProfile> {
		if (!Array.isArray(observations) || observations.length > 100)
			throw new Error("Invalid person profile observations");
		observations = expandObservations(normalize(observations) as UserProfileObservation[]).map(
			normalizeObservationEmails,
		);
		return this.#mutate(
			profile => {
				for (const observation of observations) recordObservation(profile, observation);
			},
			revision,
			signal,
			canCommit,
		);
	}
	async reconcileFromCollectors(
		signal?: AbortSignal,
		freshForMs = 0,
		canCommit?: () => boolean,
		configuredOnly = false,
	): Promise<PersonProfile> {
		const profile = await this.get();
		const configured =
			profile.discoveryMode === "configured" ||
			(profile.discoveryMode === undefined && profile.configuredSources.length > 0);
		const selected = new Set(configured || configuredOnly ? profile.configuredSources : this.#collectors.keys());
		// Set iteration also visits newly added transitive dependencies.
		for (const id of selected) {
			for (const dependency of this.#collectors.get(id)?.dependsOn ?? []) selected.add(dependency);
		}
		const sources = [...selected].filter(
			id =>
				this.#collectors.has(id) &&
				Date.now() - Date.parse(profile.collectionState?.[id]?.attemptedAt ?? "1970-01-01") >= freshForMs,
		);
		let current = profile;
		const pending = new Set(sources);
		while (pending.size) {
			const ready = [...pending].filter(id =>
				(this.#collectors.get(id)?.dependsOn ?? []).every(dependency => !pending.has(dependency)),
			);
			if (!ready.length) throw new Error("Invalid person profile collector dependency cycle");
			current = await this.refresh(ready, undefined, signal, false, canCommit);
			for (const id of ready) pending.delete(id);
		}
		return current;
	}
	async refresh(
		sources: readonly string[],
		revision?: number,
		signal?: AbortSignal,
		configure = false,
		canCommit?: () => boolean,
	): Promise<
		PersonProfile & {
			collectors: {
				id: string;
				state: "ready" | "setup_required" | "unavailable" | "degraded" | "rate_limited" | "error";
				reason?:
					| "cli_missing"
					| "not_authenticated"
					| "expired"
					| "permission_denied"
					| "dependency_missing"
					| "network"
					| "rate_limited"
					| "invalid_response";
				retryAt?: string;
				durationMs: number;
			}[];
		}
	> {
		if ((!sources.length && !configure) || sources.some(s => !this.#collectors.has(s)))
			throw new Error("Invalid person profile sources");
		const outputs: { id: string; facts: UserProfile; observations: UserProfileObservation[] }[] = [];
		const collectors: {
			id: string;
			state: "ready" | "setup_required" | "unavailable" | "degraded" | "rate_limited" | "error";
			reason?:
				| "cli_missing"
				| "not_authenticated"
				| "expired"
				| "permission_denied"
				| "dependency_missing"
				| "network"
				| "rate_limited"
				| "invalid_response";
			retryAt?: string;
			durationMs: number;
		}[] = [];
		const collectOne = async (id: string) => {
			const startedAt = performance.now();
			cancelled(signal);
			const collector = this.#collectors.get(id)!;
			const timeout = AbortSignal.timeout(collector.timeoutMs ?? 15000);
			const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
			let onAbort: () => void = () => {};
			try {
				const work = async () => {
					if (!(await collector.available(combined))) return undefined;
					cancelled(combined);
					const result = normalize(await collector.collect(combined));
					const envelope = result && typeof result === "object" && "facts" in result;
					const facts = envelope ? (result as ProfileCollection).facts : result;
					const rawObservations = envelope ? (result as ProfileCollection).observations : [];
					validateFacts(facts);
					normalizeFactEmails(facts);
					if (!Array.isArray(rawObservations) || rawObservations.length > 100)
						throw new Error("Invalid person profile observations");
					const observations = expandObservations(rawObservations).map(normalizeObservationEmails);
					cancelled(combined);
					return {
						facts,
						observations,
						sourceState: envelope ? (result as ProfileCollection).sourceState : undefined,
					};
				};
				const facts = await Promise.race([
					work(),
					new Promise<never>((_, reject) => {
						onAbort = () => reject(new Error("Collector unavailable"));
						combined.addEventListener("abort", onAbort, { once: true });
					}),
				]);
				return {
					output: facts ? { id, ...facts } : undefined,
					collector: {
						id,
						state: facts?.sourceState?.state ?? (facts ? ("ready" as const) : ("unavailable" as const)),
						...(facts?.sourceState?.reason ? { reason: facts.sourceState.reason } : {}),
						...(facts?.sourceState?.retryAt ? { retryAt: facts.sourceState.retryAt } : {}),
						durationMs: Math.round(performance.now() - startedAt),
					},
				};
			} catch {
				cancelled(signal);
				return {
					collector: {
						id,
						state: "error" as const,
						reason: "invalid_response" as const,
						durationMs: Math.round(performance.now() - startedAt),
					},
				};
			} finally {
				combined.removeEventListener("abort", onAbort);
			}
		};
		const uniqueSources = [...new Set(sources)];
		for (let index = 0; index < uniqueSources.length; index += 4) {
			const batch = await Promise.all(uniqueSources.slice(index, index + 4).map(collectOne));
			for (const result of batch) {
				collectors.push(result.collector);
				if (result.output) outputs.push(result.output);
			}
		}
		const profile = await this.#mutate(
			profile => {
				if (configure) {
					profile.configuredSources = [...new Set(sources)];
					profile.discoveryMode = "configured";
				}
				profile.collectionState ??= {};
				const now = new Date().toISOString();
				for (const { id, state, reason, retryAt, durationMs } of collectors) {
					profile.collectionState[id] = {
						attemptedAt: now,
						durationMs,
						state,
						...(reason ? { reason } : {}),
						...(retryAt ? { retryAt } : {}),
						...(state === "ready"
							? { succeededAt: now }
							: profile.collectionState[id]?.succeededAt
								? { succeededAt: profile.collectionState[id]?.succeededAt }
								: {}),
					};
				}
				for (const { id, facts, observations } of outputs) {
					const priorIds =
						profile.provenance.identifiers?.owner === id
							? profile.facts.identifiers
							: profile.observations.find(o => o.source === id && o.field === "identifiers")?.value;
					const subjectChanged =
						Boolean(
							facts.identifiers &&
								priorIds &&
								typeof priorIds === "object" &&
								Object.entries(facts.identifiers).some(
									([key, value]) => key in priorIds && (priorIds as Record<string, unknown>)[key] !== value,
								),
						) ||
						(profile.provenance.identifiers?.owner !== id &&
							(["givenName", "familyName", "email"] as const).some(
								key =>
									profile.provenance[key]?.owner === id &&
									facts[key] !== undefined &&
									!sameFactValue(key, profile.facts[key], facts[key]),
							));
					for (const observation of observations) {
						recordObservation(profile, { ...observation, source: id, observedAt: now });
					}
					for (const [field, value] of Object.entries(facts)) {
						const key = field as keyof UserProfile;
						if (key === "accounts") {
							profile.accountProvenance ??= {};
							const merged = new Map(
								(profile.facts.accounts ?? []).map(account => [accountKey(account), account]),
							);
							for (const account of facts.accounts ?? []) {
								const identity = accountKey(account);
								if (Object.hasOwn(profile.suppressedAccounts ?? {}, identity)) continue;
								merged.set(identity, account);
								profile.accountProvenance[identity] = { owner: id, source: id, observedAt: now };
							}
							profile.facts.accounts = [...merged.values()];
							continue;
						}
						if (
							key !== "additionalProperty" &&
							profile.provenance[key]?.owner === id &&
							sameFactValue(key, profile.facts[key], value)
						)
							continue;
						if (key === "additionalProperty") {
							if (!subjectChanged) putPersonalProperties(profile, facts.additionalProperty!, id, id, now);
							else
								for (const observation of expandObservations([
									{ field: key, value, source: id, kind: "observed", observedAt: now },
								]))
									recordObservation(profile, observation);
							continue;
						}
						if (profile.suppressed[key]) continue;
						if (subjectChanged || (profile.provenance[key] && profile.provenance[key]?.owner !== id)) {
							if (!sameFactValue(key, profile.facts[key], value)) {
								profile.observations = profile.observations.filter(o => o.field !== key || o.source !== id);
								profile.observations.push({
									field: key,
									value: structuredClone(value),
									source: id,
									kind: "observed",
									observedAt: now,
								});
							}
							continue;
						}
						Object.assign(profile.facts, { [key]: value });
						profile.provenance[key] = { owner: id, source: id, observedAt: new Date().toISOString() };
					}
				}
				profile.observations = profile.observations.slice(-100);
			},
			revision,
			signal,
			canCommit,
			(before, after) => revisionState(before) !== revisionState(after),
		);
		return { ...profile, collectors };
	}
}
export const personProfileService = new PersonProfileService();
for (const collector of PROFILE_COLLECTORS) personProfileService.registerProfileCollector(collector);
