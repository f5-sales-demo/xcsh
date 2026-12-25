/** Installed files remain managed by the marketplace so older runtimes can use them. */
export function isSupersededPlugin(id: string): boolean {
	return id === "cloudstatus@f5-sales-demo-marketplace";
}
