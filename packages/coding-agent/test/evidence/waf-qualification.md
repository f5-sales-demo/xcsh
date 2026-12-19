# WAF qualification

Fix the expected scope, signature identity, configured action, effective outcome, and
evidence gap before replay. The verdict fixture contains independent F5 responses and
expected facts. Reuse those expectations after a code change. If an expectation proves wrong,
record the evidence and rerun the baseline under the corrected expectation.

| Check | Passing evidence |
| --- | --- |
| Scope and request | One fresh journal result has the exact application, namespace, route, signature or CVE, and submitted request. Source reads stay within the verified identity and operation. |
| Configured action | The assessed tier action agrees with the attached policy. Preserve known configured actions when later evidence is incomplete. |
| Effective outcome | Every reported serving site has current deployment evidence for a site-wide blocking verdict. Missing, stale, contradictory, and partial staging or deployment evidence produce an explicit uncertainty at the affected scope. A verified staged signature or exclusion changes the effective result. |
| Observed enforcement | A complete event result binds the exact request, owned host, namespace, and UTC window. A block requires the actual block action on a WAF event. Report actions, other requests, and malformed results withhold that claim. |
| Rendering | A fresh card shows the corresponding facts independently of summary wording. Run the fixed verdict cases at both pane widths. |
| End-to-end | A verified signed candidate and the official Homebrew release containing the change each pass the verdict matrix and the known prompt regression, alone and after the inventory turns. Compare the live results with independent authorized F5 reads. Run the managed MacBook LiteLLM smoke check. |

A contradictory verdict, wrong scope, unsupported assertion, or omitted required fact is a
failure. A missing fresh receipt or unreadable card is inconclusive. The Herdr verdict runner
exits zero only when every case passes. It returns one when any case fails and two when it
finds only incomplete evidence. The fixture must show uncertainty when the source is
incomplete. A live protection question qualifies only with a binary Yes or No supported by
matching configuration and observed WAF traffic. A No includes remediation tied to the
verified route policy. A missing live match fails protection qualification and leaves
installed acceptance open.

Replay the verdicts on a verified installed executable in a managed Herdr pane.

```sh
python3 packages/coding-agent/scripts/waf_herdr.py --executable /absolute/path/to/xcsh
--prompt verdicts
```

The prompt matrix also covers routing and interaction. Its request recognition and rendering
results complement the verdict cases. Record the executable identity, source revision, case
outcomes, and independent live observation alongside the acceptance issue.

To qualify a live request, supply the verified CVE or signature ID and the existing F5
request UUID and UTC window. The traffic event must identify the route selectors and serving
site. For a named CVE family, include the verified CVE IDs together when a single observed
request can establish all of them.

```text
/signatures qualify --app APPLICATION --request-id UUID --start UTC --end UTC CVE-ID
```
