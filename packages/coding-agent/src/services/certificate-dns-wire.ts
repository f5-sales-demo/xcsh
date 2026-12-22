import { randomInt } from "node:crypto";
import { createSocket } from "node:dgram";
import { connect, isIP } from "node:net";

const types = { A: 1, NS: 2, CNAME: 5, SOA: 6, TXT: 16, AAAA: 28, CAA: 257 } as const;
export type DnsType = keyof typeof types;
export type DnsAnswer = {
	owner: string;
	type: number;
	ttl: number;
	value: string;
	caa?: { flags: number; tag: string };
};
export type DnsReply = {
	code: "NOERROR" | "NXDOMAIN" | "SERVFAIL" | "REFUSED" | "OTHER";
	authoritative: boolean;
	truncated: boolean;
	answers: DnsAnswer[];
	authority: DnsAnswer[];
	negativeTtl?: number;
	extendedErrors: number[];
};

export function dnsName(name: string): string {
	return name.toLowerCase().replace(/\.$/, "");
}

export function validDnsName(name: string): boolean {
	return name.length <= 253 && name.split(".").every(label => /^[a-z0-9_][a-z0-9_-]{0,62}$/i.test(label));
}

function readName(packet: Buffer, start: number): [string, number] {
	const labels: string[] = [];
	let cursor = start;
	let end: number | undefined;
	for (let steps = 0; steps < 128; steps++) {
		const length = packet.readUInt8(cursor++);
		if (!length) return [dnsName(labels.join(".")), end ?? cursor];
		if ((length & 0xc0) === 0xc0) {
			const offset = ((length & 0x3f) << 8) | packet.readUInt8(cursor++);
			if (offset >= cursor - 2) throw new Error("Invalid DNS name compression");
			end ??= cursor;
			cursor = offset;
		} else {
			if (length > 63 || cursor + length > packet.length) throw new Error("Invalid DNS label");
			labels.push(packet.toString("ascii", cursor, cursor + length));
			cursor += length;
		}
	}
	throw new Error("DNS name exceeds the label limit");
}

export function parseDnsReply(packet: Buffer, id: number, owner: string, type: DnsType): DnsReply {
	const flags = packet.readUInt16BE(2);
	if (packet.readUInt16BE(0) !== id || !(flags & 0x8000) || packet.readUInt16BE(4) !== 1)
		throw new Error("Unexpected DNS response");
	const [question, next] = readName(packet, 12);
	if (question !== owner || packet.readUInt16BE(next) !== types[type] || packet.readUInt16BE(next + 2) !== 1)
		throw new Error("DNS response question mismatch");
	const reply: DnsReply = {
		code: (["NOERROR", "OTHER", "SERVFAIL", "NXDOMAIN", "OTHER", "REFUSED"] as const)[flags & 15] ?? "OTHER",
		authoritative: Boolean(flags & 0x0400),
		truncated: Boolean(flags & 0x0200),
		answers: [],
		authority: [],
		extendedErrors: [],
	};
	if (reply.truncated) return reply;
	let offset = next + 4;
	for (const [countOffset, records] of [
		[6, reply.answers],
		[8, reply.authority],
		[10, undefined],
	] as const) {
		for (let index = 0; index < packet.readUInt16BE(countOffset); index++) {
			const [name, header] = readName(packet, offset);
			const kind = packet.readUInt16BE(header);
			const rrclass = packet.readUInt16BE(header + 2);
			const ttl = packet.readUInt32BE(header + 4);
			const start = header + 10;
			const end = start + packet.readUInt16BE(header + 8);
			if (end > packet.length) throw new Error("Incomplete DNS record");
			offset = end;
			if (kind === 41 && countOffset === 10) {
				for (let at = start; at + 4 <= end; ) {
					const option = packet.readUInt16BE(at);
					const length = packet.readUInt16BE(at + 2);
					at += 4;
					if (at + length > end) throw new Error("Incomplete DNS option");
					if (option === 15 && length >= 2) reply.extendedErrors.push(packet.readUInt16BE(at));
					at += length;
				}
			}
			if (rrclass !== 1 || !records) continue;
			let value = "";
			let caa: DnsAnswer["caa"];
			if (kind === types.A && end - start === 4) value = [...packet.subarray(start, end)].join(".");
			if (kind === types.AAAA && end - start === 16)
				value = Array.from({ length: 8 }, (_, i) => packet.readUInt16BE(start + i * 2).toString(16)).join(":");
			if (kind === types.NS || kind === types.CNAME) {
				const [target, after] = readName(packet, start);
				if (after !== end || !validDnsName(target)) throw new Error("Invalid DNS target");
				value = target;
			}
			if (kind === types.TXT) {
				const chunks: Buffer[] = [];
				for (let at = start; at < end; ) {
					const size = packet.readUInt8(at++);
					if (at + size > end) throw new Error("Incomplete TXT record");
					chunks.push(packet.subarray(at, at + size));
					at += size;
				}
				value = Buffer.concat(chunks).toString();
			}
			if (kind === types.CAA && end - start >= 2) {
				const tagEnd = start + 2 + packet.readUInt8(start + 1);
				if (tagEnd > end) throw new Error("Incomplete CAA record");
				caa = { flags: packet.readUInt8(start), tag: packet.toString("ascii", start + 2, tagEnd).toLowerCase() };
				value = packet.toString("utf8", tagEnd, end);
			}
			if (kind === types.SOA && countOffset === 8) {
				const [, mname] = readName(packet, start);
				const [, rname] = readName(packet, mname);
				if (rname + 20 !== end) throw new Error("Incomplete SOA record");
				reply.negativeTtl = Math.min(reply.negativeTtl ?? Infinity, ttl, packet.readUInt32BE(rname + 16));
			}
			records.push({ owner: name, type: kind, ttl, value, ...(caa && { caa }) });
		}
	}
	return reply;
}

function exchange(server: string, query: Buffer, signal: AbortSignal, tcp: boolean): Promise<Buffer> {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		if (tcp) {
			const socket = connect({ host: server, port: 53, signal });
			const size = Buffer.alloc(2);
			size.writeUInt16BE(query.length);
			let received = Buffer.alloc(0);
			socket.once("connect", () => socket.write(Buffer.concat([size, query])));
			socket.on("data", chunk => {
				received = Buffer.concat([received, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
				if (received.length >= 2 && received.length >= 2 + received.readUInt16BE()) {
					resolve(received.subarray(2, 2 + received.readUInt16BE()));
					socket.destroy();
				}
			});
			socket.once("close", () => reject(new Error("Incomplete DNS over TCP response")));
			socket.once("error", reject);
			return;
		}
		const socket = createSocket(isIP(server) === 6 ? "udp6" : "udp4");
		const finish = () => {
			signal.removeEventListener("abort", abort);
			socket.close();
		};
		const abort = () => {
			reject(signal.reason);
			finish();
		};
		signal.addEventListener("abort", abort, { once: true });
		socket.once("error", error => {
			reject(error);
			finish();
		});
		socket.on("message", packet => {
			if (packet.length < 2 || packet.readUInt16BE() !== query.readUInt16BE()) return;
			resolve(packet);
			finish();
		});
		socket.connect(53, server, () => socket.send(query));
	});
}

export async function queryDns(
	server: string,
	rawOwner: string,
	type: DnsType,
	recursive: boolean,
	signal: AbortSignal,
) {
	const owner = dnsName(rawOwner);
	if (!validDnsName(owner) || !isIP(server)) throw new Error("Invalid DNS owner or resolver");
	const id = randomInt(65536);
	const header = Buffer.alloc(12);
	header.writeUInt16BE(id);
	header.writeUInt16BE(recursive ? 0x0100 : 0, 2);
	header.writeUInt16BE(1, 4);
	header.writeUInt16BE(1, 10);
	const tail = Buffer.alloc(16);
	tail.writeUInt16BE(types[type], 1);
	tail.writeUInt16BE(1, 3);
	tail.writeUInt16BE(41, 6);
	tail.writeUInt16BE(1232, 8);
	tail.writeUInt16BE(0x8000, 12);
	const query = Buffer.concat([
		header,
		...owner.split(".").map(label => Buffer.from(String.fromCharCode(label.length) + label)),
		tail,
	]);
	const bounded = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
	const parse = (packet: Buffer) => parseDnsReply(packet, id, owner, type);
	const reply = parse(await exchange(server, query, bounded, false));
	if (!reply.truncated) return reply;
	const full = parse(await exchange(server, query, bounded, true));
	if (full.truncated) throw new Error("Truncated DNS over TCP response");
	return full;
}

export function dnsAnswers(reply: DnsReply | undefined, owner: string, type: DnsType): DnsAnswer[] {
	return reply?.answers.filter(answer => answer.type === types[type] && answer.owner === owner) ?? [];
}
