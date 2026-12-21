# Guide XC configuration changes

Ask xcsh how to configure listener TLS, origin TLS, origin health checks, WAF enforcement, or HTTP
routes. An exact XC object name lets xcsh read its current settings. Use `namespace/name` when the
resource is outside the active namespace. Ask for a preview to show a supported field-level change
on the selected configuration. API examples show the relevant schema fragment.

A guidance turn sends exact configuration GETs for the selected objects and supported references.
You can use the steps under **Verify** to run the independent traffic checks. Technical fields,
observed configuration, and read outcomes are available when you expand the tool result.

## Listener and origin TLS

The XC HTTP listener and origin pool have independent security profiles. The pinned schema exposes
custom minimum and maximum TLS versions and cipher suites. A TLS 1.3-only policy can reject TLS 1.2
peers. The schema leaves key exchange groups unconfigured on both legs.

Controlled Regional Edge and Customer Edge tests held the TLS 1.3 cipher constant. Hybrid-only
client offers negotiated `X25519MLKEM768`, classical-only offers negotiated `X25519`, and mixed
offers selected the hybrid group. Each accepted offer used certificate-verified HTTPS. These results
apply to the test listeners and their placement. Exact client and origin group behavior requires
testing the relevant termination point.

In the origin tests, XC connected to hybrid-only and classical-only origins in separate controls.
The test servers recorded the selected group, TLS version, SNI, and request ID. An origin TLS
endpoint with an explicit group allowlist can enforce the requirement at that endpoint. Test hybrid
success through the XC route and independently test classical rejection at the same origin. A 503 on
the XC route has several potential causes.

[XC TLS reference](https://docs.f5.com/distributed-cloud/reference/tls-reference/) · [Origin pools](https://docs.f5.com/distributed-cloud/how-to/app-networking/origin-pools/) · [Pinned XC API schema](https://github.com/f5-sales-demo/api-specs-enriched/releases/tag/v12.5.10)

## Routing, health, and WAF

A Regional Edge fixture with two origins verified 12 matching and nonmatching HTTP requests against
their response markers and origin logs. These controls covered default fallback, exact, prefix and
regex paths, method and header predicates, one route overlap, and path and Host rewrites. In the
tested overlap, the earlier prefix route won over the later exact route. A request to an
unconfigured host returned 404. Treat order, priority, and the full request as inputs when
establishing a winner for another configuration.

A health check definition and its pool reference establish the configured probe. In the Regional
Edge HTTP readiness test, the origin logged readiness responses of 503, the routed control returned
503, and both recovered to 200. In separate TCP and HTTP liveness controls, the readiness path still
returned 503 while both routes served traffic. The API accepted the UDP/ICMP check and its pool
reference. Its route returned 503 and datagram behavior remains unverified.

To qualify WAF enforcement, read the route's attached policy, mode and exclusions, then match a
harmless test request to its reported or blocked security event.

[HTTP load balancers](https://docs.f5.com/distributed-cloud/how-to/app-networking/http-load-balancer/) · [Web App Firewall](https://docs.f5.com/distributed-cloud/how-to/app-security/web-app-firewall/) · [Qualification record](https://github.com/f5-sales-demo/xcsh/issues/6285)
