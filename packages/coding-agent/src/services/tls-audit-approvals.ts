import type { LookupAddress } from "node:dns";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDnsName } from "./tls-audit";

export interface ListenerApprovalScope {
	apiOrigin: string;
	tenant: string;
	namespace: string;
	resourceUid: string;
	hostname: string;
	port: number;
}

interface ListenerApproval {
	scope: ListenerApprovalScope;
	expiresAt: number;
	addresses: BlockList;
}

const fileLimit = 256 * 1024;
const scopeKeys = ["apiOrigin", "tenant", "namespace", "resourceUid", "hostname", "port"] as const;

function parseApproval(raw: unknown): ListenerApproval | undefined {
	if (!raw || typeof raw !== "object") return;
	const entry = raw as Record<string, unknown>;
	const { apiOrigin, tenant, namespace, resourceUid, hostname, port } = entry;
	if (
		typeof apiOrigin !== "string" ||
		!URL.canParse(apiOrigin) ||
		new URL(apiOrigin).origin !== apiOrigin ||
		!apiOrigin.startsWith("https://") ||
		typeof tenant !== "string" ||
		!tenant ||
		typeof namespace !== "string" ||
		!namespace ||
		typeof resourceUid !== "string" ||
		!resourceUid ||
		typeof hostname !== "string" ||
		!isDnsName(hostname) ||
		hostname !== hostname.toLowerCase().replace(/\.$/, "") ||
		typeof port !== "number" ||
		!Number.isInteger(port) ||
		port < 1 ||
		port > 65535 ||
		typeof entry.expiresAt !== "string" ||
		!Array.isArray(entry.addresses) ||
		!entry.addresses.length
	)
		return;
	const expiresAt = Date.parse(entry.expiresAt);
	if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return;
	const addresses = new BlockList();
	for (const value of entry.addresses) {
		if (typeof value !== "string") return;
		const [address, prefix, extra] = value.split("/");
		const family = isIP(address!);
		if (!family || extra !== undefined) return;
		const type = family === 4 ? "ipv4" : "ipv6";
		if (prefix === undefined) addresses.addAddress(address!, type);
		else if (/^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128))
			addresses.addSubnet(address!, Number(prefix), type);
		else return;
	}
	return { scope: { apiOrigin, tenant, namespace, resourceUid, hostname, port }, expiresAt, addresses };
}

export async function readListenerApprovals(
	path = join(homedir(), ".config", "xcsh", "tls-listener-approvals.json"),
): Promise<{ approvals: ListenerApproval[]; gap?: string }> {
	try {
		const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = await file.stat();
			if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > fileLimit)
				throw new Error("Unsafe approval file");
			const buffer = Buffer.alloc(fileLimit + 1);
			const { bytesRead } = await file.read(buffer);
			if (bytesRead > fileLimit) throw new Error("Approval file exceeded size limit");
			const document: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
			if (
				!document ||
				typeof document !== "object" ||
				!("version" in document) ||
				document.version !== 1 ||
				!("approvals" in document) ||
				!Array.isArray(document.approvals)
			)
				throw new Error("Invalid approval file");
			return {
				approvals: document.approvals.flatMap(raw => {
					const approval = parseApproval(raw);
					return approval ? [approval] : [];
				}),
			};
		} finally {
			await file.close();
		}
	} catch (error) {
		return {
			approvals: [],
			...((error as NodeJS.ErrnoException).code === "ENOENT"
				? {}
				: {
						gap: "Private listener approvals could not be read from the user configuration file.",
					}),
		};
	}
}

export function matchingListenerApprovals(approvals: ListenerApproval[], scope: ListenerApprovalScope) {
	return approvals.filter(approval => scopeKeys.every(key => approval.scope[key] === scope[key]));
}

export function approvedAddressExpiry(approvals: ListenerApproval[], answer: LookupAddress): number | undefined {
	const now = Date.now();
	const family = answer.family === 4 ? "ipv4" : "ipv6";
	const matching = approvals.filter(
		({ expiresAt, addresses }) => expiresAt > now && addresses.check(answer.address, family),
	);
	if (matching.length) return Math.max(...matching.map(approval => approval.expiresAt));
}
