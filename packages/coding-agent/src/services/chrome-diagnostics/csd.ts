import { captureXcshToolExecution, isUnchangedConsoleExecution } from "../context-execution";
import { isInventoryObjectName } from "../http-load-balancer-inventory";
import { XCSHApiClient } from "../xcsh-api-client";
import { XCSH_API_TOKEN, XCSH_API_URL, XCSH_NAMESPACE } from "../xcsh-env";
import { type NetworkCapture, safeUrl } from "./evidence";

type Settings = Parameters<typeof captureXcshToolExecution>[0];
const record = (value: unknown) =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const list = (value: unknown) => (Array.isArray(value) ? (value as unknown[]).map(record) : undefined);
const string = (value: unknown) => (typeof value === "string" ? value : "");
const bool = (value: unknown) => (typeof value === "boolean" ? value : undefined);
const label = (value: unknown) => {
	const normalized = string(value).toLowerCase();
	return /^(?:low|medium|high|critical|unknown|approved|unapproved|mitigated|allowed|detected|pending|action_needed|action needed|blocked|new|active)$/.test(
		normalized,
	)
		? normalized
		: undefined;
};

export function browserCsdEvidence(capture: NetworkCapture) {
	const instrumentation = capture.entries.filter(
		row => row.type === "Script" && row.method === "GET" && new URL(row.url).pathname.startsWith("/__imp_apg__/js/"),
	);
	const beacons = capture.entries.filter(row => {
		if (row.method !== "POST") return false;
		const { hostname, pathname } = new URL(row.url);
		return hostname.endsWith(".zeronaught.com") && /(?:^|\/)dip\/?$/.test(pathname);
	});
	const accepted = (row: (typeof capture.entries)[number]) =>
		row.finished && !row.failure && row.status >= 200 && row.status < 300;
	return {
		httpsDocumentObserved: capture.entries.some(
			row =>
				row.type === "Document" && row.origin === capture.origin && row.url.startsWith("https:") && accepted(row),
		),
		instrumentation: { observed: instrumentation.length, loaded: instrumentation.filter(accepted).length },
		beacons: { attempted: beacons.length, acceptedByBrowser: beacons.filter(accepted).length },
	};
}

const normalizedDomain = (value: unknown) => string(value).toLowerCase().replace(/\.$/, "");

async function loadBalancerBinding(client: XCSHApiClient, namespace: string, domain: string, signal: AbortSignal) {
	const inventory = await client
		.readHttpLoadBalancerInventory(namespace, { spec: true }, crypto.randomUUID(), signal)
		.catch(() => undefined);
	signal.throwIfAborted();
	if (inventory?.status !== 200) return;
	const items = list(record(inventory.body)?.items);
	const matching = items?.filter(item => {
		const spec = record(item?.get_spec);
		return (
			item?.namespace === namespace &&
			isInventoryObjectName(item.name) &&
			Array.isArray(spec?.domains) &&
			spec.domains.some(value => normalizedDomain(value) === domain)
		);
	});
	if (matching?.length !== 1) return;
	const name = matching[0]?.name;
	if (!isInventoryObjectName(name)) return;
	const detail = await client
		.readHttpLoadBalancerInventory(namespace, { name }, crypto.randomUUID(), signal)
		.catch(() => undefined);
	signal.throwIfAborted();
	const body = detail?.status === 200 ? record(detail.body) : undefined;
	const metadata = record(body?.metadata);
	const spec = record(body?.spec);
	if (
		metadata?.namespace !== namespace ||
		metadata.name !== name ||
		!Array.isArray(spec?.domains) ||
		!spec.domains.some(value => normalizedDomain(value) === domain)
	)
		return;
	const policy = record(record(spec.client_side_defense)?.policy);
	const insertion = policy
		? ["js_insert_all_pages", "js_insert_all_pages_except", "js_insertion_rules", "disable_js_insert"].find(key =>
				Object.hasOwn(policy, key),
			)
		: undefined;
	return { name, insertion };
}

export async function inspectCsd(capture: NetworkCapture, settings: Settings | undefined, signal: AbortSignal) {
	const browser = browserCsdEvidence(capture);
	const domain = new URL(capture.origin).hostname;
	const observation = { startedAt: capture.startedAt, endedAt: capture.endedAt };
	const base = { domain, observation, browser, alertDelivery: "unverified" };
	const inconclusive = (reason: string) => ({ ...base, conclusion: "inconclusive", reason });
	if (!settings || !capture.endedAt)
		return inconclusive("An active XC login profile and a stopped capture are required.");
	const execution = captureXcshToolExecution(settings);
	const env = execution.environment;
	const apiUrl = env[XCSH_API_URL];
	const apiToken = env[XCSH_API_TOKEN];
	const namespace = env[XCSH_NAMESPACE];
	if (
		execution.authority !== "context" ||
		!apiUrl ||
		!apiToken ||
		!namespace ||
		(execution.delegatedAccess && !execution.delegatedTenant) ||
		!isUnchangedConsoleExecution(settings, execution)
	)
		return inconclusive("Select and verify a token-backed operating context or an authorized managed tenant.");
	const client = new XCSHApiClient({ apiUrl, apiToken, delegatedTenant: execution.delegatedTenant, maxRetries: 0 });
	const ns = await client.readNamespace(namespace, signal).catch(() => undefined);
	signal.throwIfAborted();
	if (!ns?.tenantId || (execution.delegatedTenant && ns.tenantId !== execution.delegatedTenant.tenantId))
		return inconclusive("XC did not verify the selected tenant and namespace.");

	const read = async (
		section: Parameters<XCSHApiClient["readClientSideDefense"]>[1],
		window?: { startTime: string; endTime: string },
	) => {
		signal.throwIfAborted();
		try {
			const result = await client.readClientSideDefense(namespace, section, signal, window);
			return {
				status: result.status,
				value: result.status === 200 && !result.invalidBody ? record(result.body) : undefined,
			};
		} catch {
			signal.throwIfAborted();
			return { status: undefined, value: undefined };
		}
	};
	const [protectedDomains, loadBalancer] = await Promise.all([
		read("protected_domains"),
		loadBalancerBinding(client, namespace, domain, signal),
	]);
	const registration = list(protectedDomains.value?.items)?.find(item => {
		const metadata = record(item?.metadata);
		const spec = record(item?.spec ?? item?.get_spec);
		const name = normalizedDomain(spec?.protected_domain || item?.name || metadata?.name);
		return name === domain && (item?.namespace || metadata?.namespace) === namespace;
	});
	if (!registration && !loadBalancer)
		return {
			...inconclusive("The selected hostname did not match an XC protected-domain registration in this namespace."),
			xc: { tenantId: ns.tenantId, namespace, protectedDomainsStatus: protectedDomains.status },
		};

	const startTime = String(Math.floor(Date.parse(capture.startedAt) / 1000));
	const endTime = String(Math.ceil(Date.parse(capture.endedAt) / 1000));
	const [status, js, detected, mitigated, inventory, alert] = await Promise.all([
		read("status"),
		read("js_configuration"),
		read("detected_domains"),
		read("mitigated_domains"),
		read("scripts", { startTime, endTime }),
		read("alert_policies"),
	]);
	signal.throwIfAborted();
	if (!isUnchangedConsoleExecution(settings, execution))
		return inconclusive("The /login changed during the XC reads.");
	const scriptHosts = new Set(
		capture.entries.filter(row => row.type === "Script").map(row => new URL(row.url).hostname),
	);
	const lastSeen = (raw: unknown): string | undefined => {
		if ((typeof raw !== "string" && typeof raw !== "number") || !/^\d{9,11}$/.test(String(raw))) return;
		return new Date(Number(raw) * 1000).toISOString();
	};
	const domains = list(detected.value?.domains_list)?.filter(item => scriptHosts.has(string(item?.domain)));
	const observedScripts = new Set(capture.entries.filter(row => row.type === "Script").map(row => row.url));
	const scripts = list(inventory.value?.scripts)?.flatMap(item => {
		const url = safeUrl(string(item?.script_name));
		if (!url || !observedScripts.has(url)) return [];
		const site = normalizedDomain(item?.protected_domain ?? item?.protectedDomain);
		return [{ url, risk: label(item?.risk_level), status: label(item?.status), domainMatched: site === domain }];
	});
	const mitigatedDomains = list(mitigated.value?.items)?.flatMap(item => {
		const name = string(item?.domain ?? item?.name ?? record(item?.metadata)?.name);
		return scriptHosts.has(name) ? [name] : [];
	});
	const latest = domains
		?.map(item => lastSeen(item?.latestSeenDate))
		.filter((date): date is string => Boolean(date))
		.sort()
		.at(-1);
	const inWindow = latest !== undefined && latest >= capture.startedAt && latest <= capture.endedAt;
	const complete = capture.state === "complete" && capture.omissions.size === 0;
	// Deployment verification confines Chrome to one origin and blocks beacon submissions.
	const browserCorrelated = capture.verificationScope
		? browser.httpsDocumentObserved && browser.instrumentation.loaded > 0
		: browser.beacons.acceptedByBrowser > 0;
	return {
		...base,
		conclusion:
			complete && registration && scripts?.some(script => script.domainMatched) && browserCorrelated
				? "browser-and-windowed-xc-inventory-observed"
				: "inconclusive",
		xc: {
			tenantId: ns.tenantId,
			namespace,
			protectedDomainRegistration: registration ? "verified" : "unverified",
			loadBalancerBinding: loadBalancer,
			readAt: new Date().toISOString(),
			policy: {
				configured: bool(status.value?.isConfigured),
				enabled: bool(status.value?.isEnabled),
				injectionTagConfigured: typeof js.value?.scriptTag === "string" ? Boolean(js.value.scriptTag) : undefined,
				mitigatedDomains: mitigatedDomains?.slice(0, 30),
			},
			telemetry: {
				scriptInventory: scripts?.slice(0, 30),
				scriptCount: scripts?.length,
				detectedScriptDomains: domains?.slice(0, 30).map(item => ({
					domain: item?.domain,
					status: label(item?.status),
					latestSeen: lastSeen(item?.latestSeenDate),
				})),
				latestNamespaceDomainTelemetry: latest,
				namespaceTelemetryInWindow: inWindow,
				propagation: "unverified",
			},
			alertConfiguration: { namespacePolicyCount: list(alert.value?.items)?.length, delivery: "unverified" },
			http: {
				status: status.status,
				protectedDomains: protectedDomains.status,
				instrumentation: js.status,
				detected: detected.status,
				mitigated: mitigated.status,
				scripts: inventory.status,
				alerts: alert.status,
			},
		},
	};
}
