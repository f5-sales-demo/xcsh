import type { TlsAuditReport } from "../../src/services/tls-audit";
import type { InventoryTarget } from "../../src/services/tls-audit-inventory";

export const targets: InventoryTarget[] = Array.from({ length: 20 }, (_, index) => ({
	name: ["edge", "api", "portal"][index % 3]!,
	endpoint: `https://listener-${index}.regional.example.test`,
	kind: "http_loadbalancer",
	protocol: "https",
	publicVip: true,
}));

export const report: TlsAuditReport = {
	schemaVersion: 1,
	inventory: {
		namespace: "demo-app",
		coverage: "observed",
		gaps: [],
		entries: ["edge", "api", "portal"].map(name => ({
			name,
			kind: "http_loadbalancer",
			listener: "https_auto_cert",
			policy: "High",
			tls13: "permitted",
			authorities: targets.filter(target => target.name === name),
		})),
	},
	inventoryBatch: { publicOnly: false, targets: targets.slice(0, 19), remaining: targets.slice(19), gaps: [] },
	configurationScope: { tenant: "example-corp", tenantWide: false, namespaces: ["demo-app"] },
	configurationRequests: [{ path: "/api/config/namespaces/demo-app/http_loadbalancers", status: 200 }],
	live: targets.slice(0, 19).map((target, index) => {
		const response = index === 0 ? 400 : index === 1 ? 404 : 200;
		return {
			scope: "Client to listener",
			target: new URL(target.endpoint).hostname,
			resource: target.name,
			resourceKind: target.kind,
			coverage: index === 18 ? "unavailable" : "observed",
			resolved: index === 18 ? 0 : 1,
			gaps: index === 18 ? ["DNS returned no usable addresses"] : [],
			addresses:
				index === 18
					? []
					: [
							{
								address: "192.0.2.1",
								client: "Synthetic",
								handshakes: [
									{
										offer: "Authenticated HTTPS request",
										status: "negotiated",
										protocol: "TLSv1.3",
										group: "X25519MLKEM768",
										certificateValidation: "verified",
										clientCertificate: "not requested",
										certificateRequested: false,
										httpsStatus: response,
									},
								],
								request: { status: "observed", httpsStatus: response, hsts: false, redirect: "not checked" },
							},
						],
		};
	}),
	findings: [],
	references: [],
};

export const namedReport: TlsAuditReport = {
	schemaVersion: 1,
	evidenceMode: "configuration",
	checks: { headers: true },
	upstreamTelemetry: { scope: "XC to origin", coverage: "unverified", reason: "No correlated origin event." },
	configurationScope: report.configurationScope,
	configurationRequests: [{ path: "/api/config/namespaces/demo-app/http_loadbalancers/edge", status: 200 }],
	configuration: {
		scope: "XC configuration",
		target: "demo-app/edge",
		coverage: "observed",
		schemaVersion: "fixture",
		pools: [],
		gaps: [],
		policyEvidence: {
			path: "spec.https_auto_cert.tls_config.default_security",
			value: "High · TLS 1.2 and TLS 1.3",
			selection: "configured",
			reference: "https://docs.example.test/configuration/http-load-balancer/tls-security-policies/high",
		},
		listener: [
			{ path: "spec.https_auto_cert.add_hsts", value: "Enabled" },
			{ path: "spec.https_auto_cert.http_redirect", value: "Disabled" },
		],
	},
	live: [],
	findings: [],
	references: [],
};
