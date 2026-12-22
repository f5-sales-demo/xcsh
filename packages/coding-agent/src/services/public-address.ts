import { BlockList } from "node:net";

const nonPublicV4 = new BlockList();
for (const [address, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 3],
] as const)
	nonPublicV4.addSubnet(address, prefix);
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const nonPublicV6 = new BlockList();
for (const [address, prefix] of [
	["2001::", 23],
	["2001:db8::", 32],
	["2002::", 16],
	["3fff::", 20],
] as const)
	nonPublicV6.addSubnet(address, prefix, "ipv6");

export function isPublicAuditAddress({ address, family }: { address: string; family: number }): boolean {
	if (family === 4) return !nonPublicV4.check(address);
	return family === 6 && globalV6.check(address, "ipv6") && !nonPublicV6.check(address, "ipv6");
}
