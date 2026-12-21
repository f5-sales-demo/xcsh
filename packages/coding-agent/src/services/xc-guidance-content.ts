import type { GuidanceFamily, GuidanceGoal } from "./xc-guidance-intent";

interface GuidanceTopic {
	goal: string;
	feasibility: string;
	steps: readonly string[];
	fields: readonly string[];
	verify?: readonly string[];
	limitations?: readonly string[];
}

const tls13 = ["TLS_AES_128_GCM_SHA256", "TLS_AES_256_GCM_SHA384", "TLS_CHACHA20_POLY1305_SHA256"];
export const tls13Policy = {
	custom_security: { min_version: "TLSv1_3", max_version: "TLSv1_3", cipher_suites: tls13 },
};
export const defaultTlsPolicy = { default_security: {} };
export const pinnedGuidanceSchema = "https://github.com/f5-sales-demo/api-specs-enriched/releases/tag/v12.5.10";

const loadBalancer = "Multi-Cloud App Connect → Manage → Load Balancers → HTTP Load Balancers";
const originPool = "Multi-Cloud App Connect → Manage → Load Balancers → Origin Pools";
export const guidanceSections = {
	listener: {
		console: `${loadBalancer} → Basic Configuration → TLS Security Level`,
		sources: [
			"https://docs.f5.com/distributed-cloud/how-to/app-networking/http-load-balancer/",
			"https://docs.f5.com/distributed-cloud/reference/tls-reference/",
		],
		verify: [
			"Read back the selected HTTPS branch. Test the intended TLS versions on each configured authority with certificate and hostname verification.",
		],
	},
	origin: {
		console: `${originPool} → TLS`,
		sources: [
			"https://docs.f5.com/distributed-cloud/how-to/app-networking/origin-pools/",
			"https://docs.f5.com/distributed-cloud/reference/tls-reference/",
		],
		verify: [
			"Read back the pool and its route binding. Send a unique request through that route and match the ID at the intended origin. Check protocol, group, SNI, trust and resumption there as relevant.",
		],
	},
	health: {
		console: "Multi-Cloud App Connect → Manage → Load Balancers → Health Checks, then Origin Pools → Health Check",
		sources: ["https://docs.f5.com/distributed-cloud/how-to/app-networking/origin-pools/"],
		verify: [
			"Read back the pool attachment and check settings. Observe origin-side probes, XC endpoint health, and served traffic through healthy, failed and recovered transitions.",
		],
	},
	waf: {
		console:
			"Web App & API Protection → Manage → App Firewall. Attach it in the HTTP load balancer's Web Application Firewall or the route's Advanced Options.",
		sources: [
			"https://docs.f5.com/distributed-cloud/how-to/app-security/web-app-firewall/",
			"https://docs.f5.com/distributed-cloud/how-to/app-networking/http-load-balancer/",
		],
		verify: [
			"Read back the effective route policy and exclusions. On a disposable route, use an approved harmless test match and a clean control, then correlate the request ID with the security event's report or block action.",
		],
	},
	routing: {
		console: `${loadBalancer} → Routes or Default Origin Servers`,
		sources: ["https://docs.f5.com/distributed-cloud/how-to/app-networking/http-load-balancer/"],
		verify: [
			"Send matching and nonmatching requests with unique IDs. Match each response marker to an independent log entry at the expected origin and check the path and Host that arrived there.",
		],
	},
} satisfies Record<GuidanceFamily, { console: string; sources: string[]; verify: string[] }>;

const listenerPolicy =
	"spec.https_auto_cert.tls_config | spec.https.tls_parameters.tls_config | spec.https.tls_cert_params.tls_config";
const originPolicy = "spec.use_tls.tls_config";
const tlsBounds = "tls_config.custom_security.{min_version,max_version,cipher_suites}";
const tlsCompatibility =
	"TLS 1.3-only excludes TLS 1.2 peers. Test clients or origins that must keep working before tightening the bounds.";
const originProof = "An HTTP 503 by itself leaves the route, health, trust and handshake causes unresolved.";
const routingMatch = "spec.routes[].simple_route.{path,headers,http_method,origin_pools}";
const wafAttachment = [
	"spec.{app_firewall,disable_waf}",
	"spec.routes[].simple_route.advanced_options.{app_firewall,inherited_waf,disable_waf}",
];

const listener: Partial<Record<GuidanceGoal, GuidanceTopic>> = {
	"tls-policy": {
		goal: "Choose the client-facing TLS policy",
		feasibility: "XC exposes security presets and custom TLS versions and ciphers on the HTTPS listener.",
		steps: [
			"Edit only the TLS configuration under the existing automatic certificate, inline certificate or certificate reference branch.",
		],
		fields: [listenerPolicy, tlsBounds],
	},
	tls13: {
		goal: "Require TLS 1.3 from clients to the XC listener",
		feasibility: "Use the custom TLS profile with both version bounds set to TLSv1_3.",
		steps: [
			"Select Custom and set Minimum TLS Version and Maximum TLS Version to TLS 1.3. Use the documented set of three TLS 1.3 suites.",
		],
		fields: [listenerPolicy, tlsBounds],
		verify: [
			"Expect a certificate-verified TLS 1.3 connection and an HTTPS response. Repeat with a TLS 1.2-only client and expect a protocol rejection.",
		],
		limitations: [
			tlsCompatibility,
			"A TLS version or cipher restriction leaves the key exchange group unconstrained.",
		],
	},
	tls12: {
		goal: "Keep TLS 1.2 clients compatible",
		feasibility: "A listener can support both TLS 1.2 and TLS 1.3.",
		steps: [
			"Use High (the default security profile) if its cipher selection fits the clients. For a custom policy, use a TLS 1.2 minimum and a TLS 1.3 maximum with suites compatible with both versions and the certificate.",
		],
		fields: [listenerPolicy, "tls_config.default_security", tlsBounds],
		verify: ["Test a required TLS 1.2 client and a TLS 1.3 client against the same authority."],
		limitations: [
			"TLS 1.2 compatibility permits classical handshakes. Requiring a hybrid TLS 1.3 group excludes TLS 1.2 clients.",
		],
	},
	hybrid: {
		goal: "Allow automatic hybrid negotiation on the XC listener",
		feasibility: "An eligible HTTPS listener can negotiate a hybrid group with a compatible TLS 1.3 client.",
		steps: [
			"Keep a TLS 1.3-capable security profile and check the actual negotiation before changing a working listener.",
		],
		fields: [listenerPolicy, tlsBounds],
		verify: [
			"With one fixed TLS 1.3 cipher, compare hybrid-only, classical-only and mixed offers. Record the selected group and certificate-verified HTTPS outcome per authority.",
		],
		limitations: ["Automatic hybrid negotiation permits classical TLS 1.3 when the classical group is accepted."],
	},
	"hybrid-only": {
		goal: "Require hybrid key exchange from clients to the XC listener",
		feasibility:
			"The pinned XC HTTP listener schema has no key exchange group selector. There is no verified hybrid-only listener configuration.",
		steps: [
			"Keep TLS 1.3 enabled for automatic hybrid negotiation. A mandatory hybrid policy requires a termination point with an explicit group allowlist.",
		],
		fields: [listenerPolicy, tlsBounds],
		verify: [
			"Hold the TLS 1.3 cipher fixed. Require a certificate-verified hybrid-only success and a classical-only handshake rejection at the same termination point. Record the selected group for a mixed offer.",
		],
		limitations: [
			"The Regional Edge and Customer Edge lab listeners accepted a classical-only TLS 1.3 offer even with the cipher fixed.",
		],
	},
	certificate: {
		goal: "Choose an automatic or bring-your-own listener certificate",
		feasibility:
			"XC exposes separate automatic and custom HTTPS branches. Automatic issuance depends on VIP placement and DNS.",
		steps: [
			"Select HTTPS with an automatic certificate for eligible managed domains, or HTTPS with a custom certificate and select an inline certificate or a certificate reference.",
		],
		fields: [
			"spec.https_auto_cert",
			"spec.https.tls_parameters.tls_certificates",
			"spec.https.tls_cert_params.certificates",
		],
		verify: [
			"Check certificate issuance or the reference, then verify the returned chain and hostname on every configured authority.",
		],
	},
};

const origin: Partial<Record<GuidanceGoal, GuidanceTopic>> = {
	"tls-policy": {
		goal: "Encrypt traffic from XC to the origin",
		feasibility: "The origin pool selects TLS, trust and SNI independently of client-facing HTTPS.",
		steps: [
			"Select TLS for the intended pool, keep certificate verification enabled, use the matching trust source and set SNI to the intended backend identity.",
		],
		fields: [
			"spec.{no_tls,use_tls}",
			originPolicy,
			"spec.use_tls.{volterra_trusted_ca,use_server_verification,sni,use_host_header_as_sni,disable_sni}",
		],
		limitations: [originProof],
	},
	tls13: {
		goal: "Require TLS 1.3 from XC to the origin",
		feasibility: "A TLS-enabled origin pool supports custom TLS 1.3 version bounds.",
		steps: [
			"In the pool TLS profile, select Custom, set both bounds to TLS 1.3 and use the documented three suites. Preserve the current trust and SNI settings.",
		],
		fields: [originPolicy, tlsBounds],
		verify: ["Correlate TLS 1.3 success and a TLS 1.2-only negative control at the route and origin."],
		limitations: [tlsCompatibility, originProof],
	},
	tls12: {
		goal: "Keep XC-to-origin TLS 1.2 compatibility",
		feasibility: "High allows TLS 1.2 and TLS 1.3 with the preset's cipher policy.",
		steps: [
			"Use High if the origin supports its suites. For a custom policy, verify the origin's ciphers and keep the minimum at TLS 1.2.",
		],
		fields: [originPolicy, "tls_config.default_security", tlsBounds],
	},
	hybrid: {
		goal: "Allow automatic XC-to-origin hybrid negotiation",
		feasibility: "A compatible TLS 1.3 origin can negotiate a hybrid group with XC.",
		steps: ["Keep a TLS 1.3-capable profile and configure the origin to offer the hybrid group."],
		fields: [originPolicy, tlsBounds],
		verify: [
			"Compare hybrid-only, classical-only and mixed origin group settings on fresh connections, holding the cipher fixed.",
		],
	},
	"hybrid-only": {
		goal: "Require hybrid key exchange at the origin",
		feasibility:
			"The pinned origin pool schema has no group selector. A compatible origin can enforce a hybrid-only group allowlist at its own TLS endpoint.",
		steps: [
			"Use a TLS 1.3-capable pool and restrict the origin server to the required group. Check capacity for rollback and test fresh connections before broadening rollout.",
		],
		fields: [originPolicy, tlsBounds],
		verify: [
			"Correlate a successful routed request with a fresh hybrid origin handshake. Independently verify that a classical-only client is rejected at that same origin with the same TLS 1.3 cipher.",
		],
		limitations: [
			"The prior Regional and Customer Edge lab connected to both hybrid-only and classical-only test origins. A pool TLS 1.3 setting leaves the group selection open.",
			originProof,
		],
	},
	trust: {
		goal: "Verify the origin certificate with the correct trust chain",
		feasibility: "An origin pool supports F5 roots or a custom CA source.",
		steps: [
			"Choose the issuer that signs the origin certificate and configure the intended SNI. Keep verification enabled.",
		],
		fields: [
			"spec.use_tls.{volterra_trusted_ca,use_server_verification,skip_server_verification,sni}",
			"spec.use_tls.use_server_verification.{trusted_ca_url,trusted_ca}",
		],
		verify: [
			"Compare a trusted chain with a wrong-issuer control. Check hostname validation separately with a wrong-SAN control.",
		],
		limitations: [
			"In the tested custom CA and explicit-SNI setup, XC accepted a trusted leaf with a mismatched SAN. Establish hostname behavior for the chosen configuration.",
			originProof,
		],
	},
	sni: {
		goal: "Send the intended SNI to the origin",
		feasibility: "XC supports explicit SNI, Host-header-derived SNI, and disabled SNI on the origin pool.",
		steps: [
			"Use explicit SNI for a fixed backend name, or Host-header-derived SNI when the final Host value is intentional. Review any route Host rewrite.",
		],
		fields: [
			"spec.use_tls.{sni,use_host_header_as_sni,disable_sni}",
			"spec.routes[].simple_route.{host_rewrite,auto_host_rewrite,disable_host_rewrite}",
		],
		verify: ["Correlate a request through the selected route with the actual SNI and Host recorded at the origin."],
	},
	resumption: {
		goal: "Control upstream TLS session resumption",
		feasibility: "The pool can use default, disabled, or custom session key caching.",
		steps: ["Select disabled caching when the requirement is a fresh TLS session on each new connection."],
		fields: ["spec.use_tls.{default_session_key_caching,disable_session_key_caching,max_session_keys}"],
		verify: [
			"Force distinct upstream sockets and compare the server-side resumed flag with caching enabled and disabled.",
		],
		limitations: [
			"Connection reuse can avoid a handshake entirely. Changing session caching can increase handshake overhead.",
		],
	},
};

export const unattachedHealthSection = {
	console: "Multi-Cloud App Connect → Manage → Load Balancers → Health Checks",
	sources: guidanceSections.health.sources,
	verify: [],
};

const health: Partial<Record<GuidanceGoal, GuidanceTopic>> = {
	"unattached-http-health": {
		goal: "Plan an unattached HTTP health check",
		feasibility: "An HTTP health check can be created as its own object in the selected namespace.",
		steps: [
			"Specify the health check name, HTTP path, accepted status codes, interval, timeout and healthy and unhealthy thresholds. Keep the check unattached.",
		],
		fields: [
			"spec.http_health_check.{path,host_header,expected_status_codes}",
			"spec.{interval,timeout,healthy_threshold,unhealthy_threshold}",
		],
		verify: [
			"After creation, read the named health check in the selected namespace. Compare its HTTP settings, timing and thresholds with the plan, and verify that it has no referring objects.",
		],
		limitations: ["Object readback verifies configuration. Operational probe results require an attachment."],
	},
	"http-health": {
		goal: "Check application readiness on the origin pool",
		feasibility:
			"Use an HTTP health check with the readiness path and accepted status codes, attached to the intended pool.",
		steps: [
			"Confirm that the pool references the intended health check. Set the probe path, Host and accepted responses to match the application. Use the endpoint port or set an explicit Health Check Port. For HTTPS, verify the pool TLS settings and the actual probe protocol.",
		],
		fields: [
			"Origin pool spec.{healthcheck,health_check_port,same_as_endpoint_port,use_tls}",
			"Health check spec.http_health_check.{path,host_header,use_origin_server_name,expected_status_codes}",
		],
		verify: [
			"Deliberately fail the checked readiness condition and restore it. Correlate health check path, port, status and endpoint transitions with independent origin observations.",
		],
		limitations: ["A TCP check can pass when application readiness fails."],
	},
	"tcp-health": {
		goal: "Check TCP reachability on the origin pool",
		feasibility: "A TCP check can establish transport availability and optionally match an expected payload.",
		steps: [
			"Select TCP Health Check, attach it to the pool, then use the service port or set the Health Check Port explicitly.",
		],
		fields: [
			"Origin pool spec.{healthcheck,health_check_port,same_as_endpoint_port}",
			"Health check spec.tcp_health_check.{send_payload,expected_response}",
		],
		limitations: ["A successful TCP check leaves HTTP readiness unverified."],
	},
	"udp-health": {
		goal: "Check UDP service reachability with UDP/ICMP",
		feasibility:
			"The health check schema exposes UDP/ICMP. Confirm support for the selected resource and placement before relying on it.",
		steps: ["Select UDP/ICMP on a supported fixture and configure the probe port on the pool."],
		fields: [
			"Health check spec.udp_icmp_health_check",
			"Origin pool spec.{healthcheck,health_check_port,same_as_endpoint_port}",
		],
		verify: [
			"Observe UDP and ICMP behavior at the target and check whether the endpoint transitions correctly when the service stops and recovers.",
		],
		limitations: ["A configuration read cannot establish deployment support or UDP application readiness."],
	},
	thresholds: {
		goal: "Tune how quickly origin health changes",
		feasibility: "Health check intervals, timeout and consecutive-failure and success thresholds are configurable.",
		steps: [
			"Set the probe interval and timeout for the service, then choose unhealthy and recovery thresholds. Change one setting at a time when comparing timing.",
		],
		fields: [
			"Health check spec.{interval,timeout,healthy_threshold,unhealthy_threshold,default_jitter,jitter_percent}",
		],
		verify: [
			"Compare timestamps for observed probes and XC health transitions. Check startup and a readiness HTTP 503 separately from ordinary failures.",
		],
		limitations: [
			"The pinned contract documents special handling for initial success and an HTTP 503 response. Test the deployed behavior before promising a transition time.",
		],
	},
};

const waf: Partial<Record<GuidanceGoal, GuidanceTopic>> = {
	attachment: {
		goal: "Apply the intended WAF policy to the HTTP route",
		feasibility: "Attach an app firewall at the load balancer or use a route-level policy or inheritance.",
		steps: [
			"Read the route's Advanced Options and the load balancer's WAF setting. Attach or inherit the intended policy and check how exclusions are scoped.",
		],
		fields: wafAttachment,
	},
	blocking: {
		goal: "Move the effective WAF policy from monitoring to blocking",
		feasibility: "Change the app firewall's Enforcement Mode to Blocking after verifying the route uses that policy.",
		steps: [
			"Identify the effective policy and check other routes that share it. Change only the mode, or use a dedicated policy when the change must affect only one route. Review staged and excluded matches before rollout.",
		],
		fields: [...wafAttachment, "App firewall spec.{blocking,monitoring,detection_settings}"],
		limitations: [
			"Configured Blocking leaves request enforcement unverified until a matching event records a block.",
		],
	},
	monitoring: {
		goal: "Observe WAF matches in monitoring mode",
		feasibility: "An attached app firewall can report matches in Monitoring mode.",
		steps: [
			"Select Monitoring on the intended policy and verify the route attachment. Check other routes sharing the policy before changing it.",
		],
		fields: [...wafAttachment, "App firewall spec.{monitoring,blocking}"],
	},
	staging: {
		goal: "Review staged WAF signatures before enforcement",
		feasibility: "Staging is configured in App Firewall Detection Settings.",
		steps: [
			"Read the effective policy's staging selection, selected signatures and exclusions. Use observed events to identify affected requests before changing staging or enforcement.",
		],
		fields: [
			"App firewall spec.detection_settings.{stage_new_signatures,stage_new_and_updated_signatures,disable_staging,signature_selection_setting}",
		],
	},
	exclusions: {
		goal: "Scope a WAF exclusion to the intended traffic",
		feasibility: "XC supports load balancer exclusions and route-level exclusion policies.",
		steps: [
			"Identify the effective exclusion scope and narrow it to the intended route and match. Review an otherwise matching request outside the exclusion as a control.",
		],
		fields: [
			"spec.waf_exclusion",
			"spec.routes[].simple_route.advanced_options.{waf_exclusion_policy,inherited_waf_exclusion}",
		],
	},
};

const routing: Partial<Record<GuidanceGoal, GuidanceTopic>> = {
	match: {
		goal: "Select the intended origin pool for a specific request",
		feasibility:
			"An HTTP route can match path, method and headers. The load balancer's Domains select the virtual host.",
		steps: [
			"Use an exact path for a single endpoint, a prefix for a subtree, or regex when necessary. Set the method or header matches and select the intended origin pool.",
		],
		fields: [
			"spec.domains",
			routingMatch,
			"spec.routes[].simple_route.path.{path,prefix,regex}",
			"spec.routes[].simple_route.headers[].{name,exact,regex,presence}",
		],
	},
	fallback: {
		goal: "Select the default origin when no explicit route handles the request",
		feasibility:
			"Default Origin Servers supplies the default pool selection; explicit and catch-all routes can handle a request first.",
		steps: [
			"Set the intended default pool and review enabled routes for broad matches. Send an unmatched control through the same host.",
		],
		fields: ["spec.default_route_pools[].{pool,weight}", "spec.routes", routingMatch],
	},
	precedence: {
		goal: "Determine which origin wins when HTTP rules overlap",
		feasibility:
			"A configuration read shows candidates. Proving the winner requires the same host, method, path and headers as the overlapping request.",
		steps: [
			"Review enabled route order, match predicates and any configured priority. Prefer disjoint matches where possible. Test overlap and each individual rule before changing precedence.",
		],
		fields: [
			routingMatch,
			"spec.routes[].{route_state_enabled,route_state_disabled}",
			"spec.routes[].simple_route.advanced_options.priority",
		],
		verify: [
			"Use distinct response markers for the candidate pools and a unique request ID for the overlapping case. Correlate the winning marker with the origin log.",
		],
	},
	rewrite: {
		goal: "Rewrite the request path or Host sent to the origin",
		feasibility: "Use the selected route's path rewrite or Host rewrite settings.",
		steps: [
			"Select the explicit route, then apply a prefix or regex rewrite to the intended path. Set Host Rewrite only when the origin requires a different authority. Review Host-header-derived SNI separately.",
		],
		fields: [
			"spec.routes[].simple_route.advanced_options.{prefix_rewrite,regex_rewrite,disable_prefix_rewrite}",
			"spec.routes[].simple_route.{host_rewrite,auto_host_rewrite,disable_host_rewrite}",
		],
		verify: [
			"Correlate the original request and actual rewritten path and Host at the origin. Include a nonmatching control.",
		],
	},
};

export const guidanceTopics = { listener, origin, health, waf, routing };
