type ReportFixture = {
	spec: Record<string, unknown>;
	markers: string[];
};

export function remainingSharedReportFixtures(
	namespace: string,
	tenant: string,
	secret: string,
): Record<string, ReportFixture> {
	const reference = { name: "fixture-target", namespace, tenant };
	return {
		advertise_policy: {
			spec: { protocol: "TCP", port: 8443, ipv4: {}, where: { site: { ref: [reference] } } },
			markers: ["Address family", "fixture-target"],
		},
		alert_policy: {
			spec: {
				receivers: [reference],
				routes: [
					{ alertname: "SERVICE_UNAVAILABLE", send: {} },
					{ alertname_regex: secret, dont_send: {} },
				],
			},
			markers: ["Alert routes", "Suppress"],
		},
		alert_receiver: {
			spec: { slack: { channel: secret, url: `https://alerts.example.test/${secret}` } },
			markers: ["Delivery channel", "Slack"],
		},
		api_definition: {
			spec: {
				strict_schema_origin: {},
				swagger_specs: [`https://schemas.example.test/${secret}`],
				api_groups: [{ name: "fixture-api", elements: [] }],
			},
			markers: ["OpenAPI specifications", "fixture-api"],
		},
		cdn_cache_rule: {
			spec: { cache_rules: { eligible_for_cache: {}, rule_expression_list: [{ cache_rule_expression: secret }] } },
			markers: ["Cache action", "Eligible"],
		},
		report_config: {
			spec: {
				waap: { weekly: {}, namespaces: { namespaces: ["shared"] } },
				report_recipients: { user_groups: [reference] },
			},
			markers: ["Generation frequency", "Weekly"],
		},
		ticket_tracking_system: {
			spec: {
				jira_config: {
					adhoc_rest_api: {
						api_token: secret,
						account_email: secret,
						organization_domain: "tickets.example.test",
					},
				},
			},
			markers: ["API mode", "Ad hoc REST API"],
		},
		forward_proxy_policy: {
			spec: {
				network_connector: reference,
				rule_list: { rules: [{ metadata: { name: "fixture-rule" }, action: "ALLOW" }] },
			},
			markers: ["Ordered proxy rules", "ALLOW"],
		},
		authorization_server: {
			spec: {
				last_fetch_status: "STATUS_SUCCEEDED",
				last_successful_fetch: "2030-01-01T00:00:00Z",
				issuer: `https://auth.example.test/identity/${secret}`,
				jwks_uri: `https://auth.example.test/keys?access_token=${secret}`,
			},
			markers: ["Last JWKS fetch status", "STATUS_SUCCEEDED"],
		},
		kms_key: {
			spec: {
				max_cache_age: "420s",
				sensitivity: "SENSITIVITY_HIGH",
				policies: [
					{ ...reference, name: "fixture-kms-policy" },
					{ ...reference, name: "foreign-kms-reference", tenant: "foreign-tenant" },
				],
				key_material: secret,
			},
			markers: ["Maximum cache age", "420s", "SENSITIVITY_HIGH"],
		},
		kms_policy: {
			spec: {
				rules: [
					{ ...reference, name: "fixture-kms-rule" },
					{ ...reference, name: "foreign-kms-reference", tenant: "foreign-tenant" },
				],
			},
			markers: ["Policy rules", "fixture-kms-rule"],
		},
		kms_policy_rule: {
			spec: {
				action: "NEXT_POLICY",
				operation: { operation: ["OperSign", "OperGet", secret] },
				client_name: secret,
				client_name_matcher: { exact_values: [secret], regex_values: [secret] },
				client_selector: { expressions: [secret] },
				label_matcher: { keys: [secret] },
			},
			markers: ["Action", "NEXT_POLICY", "OperSign"],
		},
		bgp_asn_set: {
			spec: { as_numbers: [64512, 64520] },
			markers: ["ASN entries", "64512"],
		},
		ip_prefix_set: {
			spec: { ipv4_prefixes: [{ ipv4_prefix: "192.0.2.0/24", description: secret }] },
			markers: ["IPv4 prefix entries", "192.0.2.0/24"],
		},
		rate_limiter: {
			spec: { limits: [{ total_number: 45, period_multiplier: 2, unit: "MINUTE", token_bucket: {} }] },
			markers: ["Configured limits", "Token bucket"],
		},
		user_identification: {
			spec: { rules: [{ http_header_name: secret }, { client_ip: {} }] },
			markers: ["Identification sources", "HTTP header"],
		},
		waf_exclusion_policy: {
			spec: {
				waf_exclusion_rules: [
					{
						metadata: { name: "fixture-rule" },
						methods: ["GET"],
						path_regex: secret,
						app_firewall_detection_control: {},
					},
				],
			},
			markers: ["Exclusion rules", "fixture-rule"],
		},
	};
}
