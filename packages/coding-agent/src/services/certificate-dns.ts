import { getServers } from "node:dns";
import { isIP } from "node:net";
import { type DnsReply, type DnsType, dnsAnswers, dnsName, queryDns, validDnsName } from "./certificate-dns-wire";
import { isPublicAuditAddress } from "./public-address";

export type DnsObservation = {
	owner: string;
	type: DnsType;
	source: string;
	result: string;
	values: string[];
	negativeTtl?: number;
	extendedErrors?: number[];
};

type Authority = { zone: string; servers: string[] };
export type ChallengeObservation = {
	status:
		| "present"
		| "wrong_record"
		| "nxdomain"
		| "nodata"
		| "servfail"
		| "dnssec_error"
		| "resolver_disagreement"
		| "delegation_failure"
		| "unavailable";
	authority?: Authority;
	cnameVerified: boolean;
	canPropose?: boolean;
	detail?: string;
};

type CaaPolicy = {
	identifier: string;
	owner?: string;
	status: "no_policy" | "policy" | "restricted" | "unavailable";
	reason?: string;
};

export class CertificateDns {
	readonly observations: DnsObservation[] = [];
	readonly #queries = new Map<string, Promise<DnsReply | undefined>>();
	readonly #authority = new Map<string, Promise<Authority | undefined>>();
	readonly #resolver: string | undefined;

	constructor(
		private readonly signal: AbortSignal,
		private readonly query = queryDns,
		servers = getServers(),
	) {
		this.#resolver = servers.find(server => isIP(server) !== 0);
	}

	#read(owner: string, type: DnsType, source = "recursive", server = this.#resolver) {
		const key = JSON.stringify([owner, type, source, server]);
		const cached = this.#queries.get(key);
		if (cached) return cached;
		const read = async () => {
			this.signal.throwIfAborted();
			const response =
				server && this.observations.length < 160
					? await this.query(server, owner, type, source === "recursive", this.signal).catch(() => undefined)
					: undefined;
			this.signal.throwIfAborted();
			const values = dnsAnswers(response, owner, type).map(answer =>
				answer.caa ? `${answer.caa.flags} ${answer.caa.tag} ${answer.value}` : answer.value,
			);
			if (response && !values.length)
				values.push(...dnsAnswers(response, owner, "CNAME").map(answer => `CNAME ${answer.value}`));
			const result = response?.code === "NOERROR" && !values.length ? "NODATA" : (response?.code ?? "unavailable");
			this.observations.push({
				owner,
				type,
				source,
				result,
				values,
				...(response?.negativeTtl !== undefined && { negativeTtl: response.negativeTtl }),
				...(response?.extendedErrors.length && { extendedErrors: response.extendedErrors }),
			});
			return response;
		};
		const request = read();
		this.#queries.set(key, request);
		return request;
	}

	async #addresses(owner: string) {
		const replies = await Promise.all([this.#read(owner, "A"), this.#read(owner, "AAAA")]);
		return [...dnsAnswers(replies[0], owner, "A"), ...dnsAnswers(replies[1], owner, "AAAA")]
			.map(answer => answer.value)
			.filter(address => isPublicAuditAddress({ address, family: isIP(address) }));
	}

	authority(owner: string): Promise<Authority | undefined> {
		const cached = this.#authority.get(owner);
		if (cached) return cached;
		const result = (async () => {
			for (let candidate = owner; candidate.includes("."); candidate = candidate.slice(candidate.indexOf(".") + 1)) {
				const response = await this.#read(candidate, "NS");
				if (response?.code === "SERVFAIL" || response?.code === "REFUSED" || !response) return;
				const servers = [...new Set(dnsAnswers(response, candidate, "NS").map(answer => answer.value))].sort();
				if (servers.length) return { zone: candidate, servers };
			}
		})();
		this.#authority.set(owner, result);
		return result;
	}

	async #authoritative(owner: string, type: DnsType, authority: Authority) {
		return Promise.all(
			authority.servers.slice(0, 4).map(async host => {
				const addresses = await this.#addresses(host);
				for (const address of addresses.slice(0, 2)) {
					const reply = await this.#read(owner, type, host, address);
					if (reply) return reply;
				}
			}),
		);
	}

	/** Corroborate the recursive view of a delegation with the parent referral. */
	async parentDelegates(authority: Authority) {
		const parent = await this.authority(authority.zone.slice(authority.zone.indexOf(".") + 1));
		if (!parent) return false;
		const responses = await this.#authoritative(authority.zone, "NS", parent);
		return responses.some(response => {
			const referred =
				response?.authority
					.filter(answer => answer.type === 2 && answer.owner === authority.zone)
					.map(answer => answer.value) ?? [];
			return sameValues(referred, authority.servers);
		});
	}

	async challenge(owner: string, type: "CNAME" | "TXT", expected?: string): Promise<ChallengeObservation> {
		const original = dnsName(owner);
		const seen = new Set<string>();
		let current = original;
		let desired: DnsType = type;
		let originalAuthority: Authority | undefined;
		let cnameVerified = false;
		let delegated = false;
		for (let hop = 0; hop < 8; hop++) {
			if (seen.has(current)) return { status: "delegation_failure", authority: originalAuthority, cnameVerified };
			seen.add(current);
			const recursive = await this.#read(current, desired);
			const authority = await this.authority(current);
			originalAuthority ??= authority;
			const direct = authority ? await this.#authoritative(current, desired, authority) : [];
			const usable = direct.filter((reply): reply is DnsReply => reply?.authoritative === true);
			const result = (reply: DnsReply) => {
				const values = dnsAnswers(reply, current, desired).map(answer => answer.value);
				const aliases = dnsAnswers(reply, current, "CNAME").map(answer => answer.value);
				const code = values.length || aliases.length ? "NOERROR" : reply.code;
				return { code, values, aliases };
			};
			if (!recursive || recursive.code === "REFUSED" || recursive.code === "OTHER")
				return { status: "unavailable", authority: originalAuthority, cnameVerified };
			if (recursive.code === "SERVFAIL" || direct.some(reply => reply?.code === "SERVFAIL"))
				return {
					status: this.observations.some(
						observation =>
							observation.owner === current && observation.extendedErrors?.some(code => code >= 5 && code <= 12),
					)
						? "dnssec_error"
						: "servfail",
					authority: originalAuthority,
					cnameVerified,
				};
			if (!usable.length)
				return {
					status: direct.some(Boolean) ? "delegation_failure" : "unavailable",
					authority: originalAuthority,
					cnameVerified,
					detail: direct.some(Boolean)
						? "The servers reached did not answer authoritatively."
						: "No authoritative answer was available.",
				};
			const view = result(recursive);
			const views = usable.map(result);
			if (
				views.some(
					other =>
						other.code !== view.code ||
						!sameValues(other.values, view.values) ||
						!sameValues(other.aliases, view.aliases),
				)
			)
				return {
					status: "resolver_disagreement",
					authority: originalAuthority,
					cnameVerified,
					detail:
						!view.values.length &&
						!view.aliases.length &&
						views.every(other => other.values.length > 0 && sameValues(other.values, views[0]!.values))
							? "The recursive resolver still reports absence while responding authoritative servers agree on a record. Recheck after the negative TTL."
							: "Recursive and authoritative views differ. Compare the answers and TTLs before changing DNS.",
				};
			if (desired === "CNAME" && view.values.length) {
				if (view.values.length !== 1 || view.values[0] !== dnsName(expected ?? ""))
					return { status: "wrong_record", authority: originalAuthority, cnameVerified };
				cnameVerified = usable.length === authority?.servers.length;
				current = view.values[0]!;
				desired = "TXT";
				delegated = true;
				continue;
			}
			if (desired === "TXT" && !view.values.length && view.aliases.length === 1) {
				current = view.aliases[0]!;
				delegated = true;
				continue;
			}
			if (!view.values.length)
				return {
					status: view.code === "NXDOMAIN" ? "nxdomain" : "nodata",
					authority: originalAuthority,
					cnameVerified,
					canPropose: !delegated && usable.length === authority?.servers.length,
					detail: delegated
						? "The delegated destination has no TXT answer. Contact the destination DNS operator."
						: undefined,
				};
			const matches = expected === undefined || (type === "CNAME" && delegated) || view.values.includes(expected);
			return {
				status: matches ? "present" : "wrong_record",
				authority: originalAuthority,
				cnameVerified,
				...(type === "CNAME" &&
					delegated && { detail: "Destination TXT is visible. XC supplied the CNAME target." }),
			};
		}
		return { status: "delegation_failure", authority: originalAuthority, cnameVerified };
	}

	async caa(identifier: string, issuer?: string): Promise<CaaPolicy> {
		const domain = dnsName(identifier.replace(/^\*\./, ""));
		for (let owner = domain; owner; owner = owner.includes(".") ? owner.slice(owner.indexOf(".") + 1) : "") {
			const seen = new Set<string>();
			let current = owner;
			while (current && seen.size < 8 && !seen.has(current)) {
				seen.add(current);
				const reply = await this.#read(current, "CAA");
				if (!reply || (reply.code !== "NOERROR" && reply.code !== "NXDOMAIN"))
					return { identifier, owner: current, status: "unavailable", reason: reply?.code };
				const records = dnsAnswers(reply, current, "CAA");
				if (records.length) {
					if (
						records.some(
							record =>
								!record.caa ||
								(record.caa.flags & 128 &&
									!["issue", "issuewild", "iodef", "contactemail", "contactphone"].includes(record.caa.tag)),
						)
					)
						return { identifier, owner: current, status: "restricted", reason: "Unknown critical CAA property." };
					const wildcard = identifier.startsWith("*.") && records.some(record => record.caa?.tag === "issuewild");
					const entries = records.filter(record => record.caa?.tag === (wildcard ? "issuewild" : "issue"));
					if (!entries.length) return { identifier, owner: current, status: "policy" };
					const rules = entries.map(entry => entry.value.split(";").map(value => value.trim()));
					const eligible = rules.filter(([domain]) => domain && (!issuer || dnsName(domain) === issuer));
					if (!eligible.length && (issuer || rules.every(([domain]) => !domain)))
						return {
							identifier,
							owner: current,
							status: "restricted",
							reason: issuer ? `CAA does not authorize ${issuer}.` : "CAA forbids issuance by every CA.",
						};
					const supportsDns01 = eligible.some(([, ...parameters]) =>
						parameters.every(parameter => {
							const [key, value] = parameter.split("=", 2).map(part => part.trim());
							return (
								key?.toLowerCase() !== "validationmethods" ||
								value
									?.split(",")
									.map(method => method.trim())
									.includes("dns-01")
							);
						}),
					);
					return supportsDns01
						? { identifier, owner: current, status: "policy" }
						: {
								identifier,
								owner: current,
								status: issuer ? "restricted" : "policy",
								reason: issuer
									? `${issuer} is restricted from DNS-01.`
									: "CAA contains DNS-01 method restrictions. XC did not identify its issuer.",
							};
				}
				current = dnsAnswers(reply, current, "CNAME")[0]?.value ?? "";
			}
			if (current) return { identifier, owner, status: "unavailable", reason: "CAA alias loop or hop limit." };
		}
		return { identifier, status: "no_policy" };
	}
}

export function sameValues(left: string[], right: string[]) {
	return [...new Set(left)].sort().join("\0") === [...new Set(right)].sort().join("\0");
}

export function configuredDomain(value: unknown): value is string {
	return (
		typeof value === "string" &&
		validDnsName(dnsName(value).replace(/^\*\./, "")) &&
		/^(\*\.)?(?:[a-z0-9]+(?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?\.?$/i.test(value)
	);
}
