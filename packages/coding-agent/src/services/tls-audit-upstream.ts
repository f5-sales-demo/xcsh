import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout } from "node:timers/promises";
import {
	auditEndpoint,
	type ConfigurationAudit,
	type Endpoint,
	parseAuditEndpoint,
	type TlsAuditReport,
} from "./tls-audit";

type Upstream = NonNullable<TlsAuditReport["upstreamTelemetry"]>;
type Origin = NonNullable<Upstream["origin"]>;

function safeToken(value: unknown, pattern: RegExp): string | undefined {
	return typeof value === "string" && pattern.test(value) ? value : undefined;
}

export function correlateOriginEvent(
	rows: readonly unknown[],
	expected: { requestId: string; path: string; pool: string },
): Origin | undefined {
	const matching = rows.filter((row): row is Record<string, unknown> => {
		if (!row || typeof row !== "object") return false;
		const event = row as Record<string, unknown>;
		return event.requestId === expected.requestId && event.path === expected.path && event.pool === expected.pool;
	});
	if (matching.length !== 1) return;
	const event = matching[0]!;
	const protocol = safeToken(event.protocol, /^TLSv1(?:\.[0-3])?$/);
	const transport = event.transport;
	if (transport !== "cleartext" && (transport !== "tls" || !protocol)) return;
	return {
		source: "Operator-provided origin log",
		transport,
		...(transport === "tls"
			? {
					protocol,
					group: safeToken(event.group, /^[a-zA-Z0-9_-]{1,80}$/),
					cipher: safeToken(event.cipher, /^[a-zA-Z0-9_-]{1,120}$/),
					sni: safeToken(event.sni, /^[a-zA-Z0-9.-]{1,253}$/),
					clientIdentity: safeToken(event.clientCertificateSha256, /^[0-9a-fA-F]{64}$/),
					resumed: typeof event.resumed === "boolean" ? event.resumed : undefined,
				}
			: {}),
	};
}

async function originLogTail(path: string): Promise<unknown[]> {
	const fd = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	try {
		const stat = await fd.stat();
		if (!stat.isFile()) return [];
		const length = Math.min(stat.size, 512 * 1024);
		const bytes = Buffer.alloc(length);
		const offset = stat.size - length;
		const { bytesRead } = await fd.read(bytes, 0, length, offset);
		return bytes
			.subarray(0, bytesRead)
			.toString("utf8")
			.split("\n")
			.slice(offset ? 1 : 0)
			.flatMap(line => {
				try {
					return line.length <= 4096 ? [JSON.parse(line)] : [];
				} catch {
					return [];
				}
			});
	} finally {
		await fd.close();
	}
}

export async function auditUpstreamConnection(
	configuration: ConfigurationAudit | undefined,
	endpoint: Endpoint | undefined,
	logPath: string | undefined,
	signal: AbortSignal,
	cancellation?: AbortSignal,
): Promise<Upstream> {
	const route = configuration?.route;
	const unverified = (reason: string): Upstream => ({ scope: "XC to origin", coverage: "unverified", reason });
	if (!route?.pool) return unverified(route?.gap ?? "The request did not resolve to a specific origin pool.");
	if (!configuration?.pools.some(pool => `${pool.namespace}/${pool.name}` === route.pool && pool.evidence.length))
		return unverified("The selected origin pool could not be read.");
	const listener = configuration?.configuredEndpoint;
	if (!listener && !endpoint) return unverified("Select a concrete configured HTTPS hostname for the request.");
	if (endpoint && !configuration?.configurationDomains?.includes(endpoint.host))
		return unverified("The selected HTTPS endpoint was not confirmed in the load balancer configuration.");
	if (endpoint && (!listener || parseAuditEndpoint(listener).authority !== endpoint.authority))
		return unverified("The HTTPS port could not be confirmed for the selected hostname.");
	const requestId = crypto.randomUUID();
	const live = await auditEndpoint(
		endpoint ?? parseAuditEndpoint(listener!),
		"Client to listener",
		false,
		signal,
		cancellation,
		{ request: { path: route.path, id: requestId } },
	);
	const status = live.addresses[0]?.request?.httpsStatus;
	const probe = { httpStatus: status, requestId };
	if (status === undefined)
		return {
			...unverified(
				[...live.gaps, live.addresses[0]?.request?.status, "An authenticated HTTPS response was unavailable."]
					.filter(Boolean)
					.join(" "),
			),
			...probe,
		};
	if (!logPath || !isAbsolute(logPath))
		return {
			...unverified("The HTTPS response is available. Independent origin telemetry was unavailable."),
			...probe,
		};
	for (let attempt = 0; attempt < 5 && !signal.aborted; attempt++) {
		const rows = await originLogTail(logPath).catch(() => []);
		const origin = correlateOriginEvent(rows, { requestId, path: route.path, pool: route.pool });
		if (origin)
			return {
				scope: "XC to origin",
				coverage: "observed",
				reason: "The native HTTPS request ID matched one independent origin event for the selected pool.",
				...probe,
				origin,
			};
		await setTimeout(400, undefined, { signal }).catch(() => undefined);
	}
	cancellation?.throwIfAborted();
	return { ...unverified("No unambiguous origin event matched this HTTPS request ID, path, and pool."), ...probe };
}
