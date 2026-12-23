import { lookup } from "node:dns/promises";
import { connect } from "node:tls";
import { isPublicAuditAddress } from "./public-address";

type TlsTarget = {
	host: string;
	address?: string;
	status: "verified" | "failed" | "skipped";
	reason?: string;
	retryable?: boolean;
	validFrom?: string;
	validTo?: string;
};

const transientConnectErrors = new Set([
	"ECONNABORTED",
	"ECONNREFUSED",
	"ECONNRESET",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EPIPE",
	"ETIMEDOUT",
	"ERR_SSL_UNEXPECTED_EOF_WHILE_READING",
]);

export function shouldRetryCertificateTls(targets: readonly TlsTarget[]): boolean {
	return (
		targets.some(target => target.retryable) &&
		!targets.some(target => target.status === "failed" && !target.retryable)
	);
}

function handshake(host: string, address: string, port: number, signal: AbortSignal): Promise<TlsTarget> {
	signal.throwIfAborted();
	return new Promise(resolve => {
		const bounded = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
		const socket = connect({
			host: address,
			port,
			servername: host,
			rejectUnauthorized: true,
		});
		const abort = () => {
			resolve({
				host,
				address,
				status: "failed",
				reason: "TLS handshake timed out or was interrupted",
				retryable: !signal.aborted,
			});
			socket.destroy();
		};
		bounded.addEventListener("abort", abort, { once: true });
		socket.once("close", () => bounded.removeEventListener("abort", abort));
		socket.once("secureConnect", () => {
			const certificate = socket.getPeerCertificate();
			const validFrom = certificate.valid_from;
			const validTo = certificate.valid_to;
			const from = Date.parse(validFrom);
			const to = Date.parse(validTo);
			const verified =
				socket.authorized && Number.isFinite(from) && Number.isFinite(to) && from <= Date.now() && Date.now() < to;
			socket.destroy();
			resolve({ host, address, status: verified ? "verified" : "failed", validFrom, validTo });
		});
		socket.once("error", (error: NodeJS.ErrnoException) =>
			resolve({
				host,
				address,
				status: "failed",
				reason: error.code ?? "TLS handshake failed",
				retryable: error.code !== undefined && transientConnectErrors.has(error.code),
			}),
		);
		socket.once("close", () =>
			resolve({
				host,
				address,
				status: "failed",
				reason: "TLS connection closed",
				retryable: !signal.aborted,
			}),
		);
	});
}

async function resolveHost(host: string, signal: AbortSignal) {
	const bounded = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
	bounded.throwIfAborted();
	let cancel: (() => void) | undefined;
	try {
		return await Promise.race([
			lookup(`${host}.`, { all: true }),
			new Promise<never>((_, reject) => {
				cancel = () => reject(bounded.reason);
				bounded.addEventListener("abort", cancel, { once: true });
			}),
		]).catch(() => []);
	} finally {
		if (cancel) bounded.removeEventListener("abort", cancel);
	}
}

export async function verifyCertificateTls(
	domains: string[],
	port: number | undefined,
	signal: AbortSignal,
): Promise<TlsTarget[]> {
	return (
		await Promise.all(
			domains.map(async (host, index): Promise<TlsTarget[]> => {
				if (!port || host.startsWith("*.") || index >= 12)
					return [
						{
							host,
							status: "skipped",
							reason: !port
								? "Public listener and port were not confirmed"
								: host.startsWith("*.")
									? "Wildcard has no concrete SNI hostname"
									: "Hostname coverage limit reached",
						},
					];
				const addresses = await resolveHost(host, signal);
				const publicAddresses = addresses.filter(isPublicAuditAddress);
				const targets = await Promise.all(
					publicAddresses.slice(0, 4).map(({ address }) => handshake(host, address, port, signal)),
				);
				if (!addresses.length)
					targets.push({
						host,
						status: "skipped",
						reason: "DNS returned no usable addresses",
						retryable: !signal.aborted,
					});
				if (targets.length < addresses.length)
					targets.push({ host, status: "skipped", reason: "Non-public addresses or address coverage limit" });
				return targets;
			}),
		)
	).flat();
}
