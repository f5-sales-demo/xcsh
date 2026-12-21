# TLS audit conversation campaign

Corpus version 6 preserves the 83 existing conversations and adds 32
evidence-intent dialogues in `tls-audit-evidence-matrix.json`. The 24 development
and eight held-out dialogues run against deterministic API, resolver, and
handshake fixtures through the agent session in progressive and eager mode.
Run `bun run test test/tls-audit-evidence-intent.test.ts` from
`packages/coding-agent`.

Start each installed replay in an empty isolated xcsh session. Keep the turns
on the same active branch. Follow the explicit context, resume, and branch
steps when present. Bind approved fixtures before admitting a turn and capture
the executable identity, context, model, and final journal.

Use an independent evaluator for API reads, handshake observations, route
logs, write payloads and fixture cleanup. For each turn, record the source
(`evaluator-live`, `evaluator-synthetic` or `historical-control`), whether
network observation was complete, the observed target, network operations and
observations. Use the values in the corpus. Record answer review with
`reviewed`, `requiredInterpretation`, `claims` and `repeatedClarification`.
Capture the terminal with the tool card collapsed and expanded. Keep local
journals, fixture identifiers and logs private.

```sh
python3 scripts/verify_tls_audit_corpus.py
python3 scripts/verify_tls_audit_corpus.py --case inventory-pqc-incident \
  --journal session.jsonl --fixtures bindings.json --evidence observations.json
```

The bindings file maps fixture names to strings or exact JSON write payloads.
The observations file maps one-based step numbers to evaluator records,
including steps that change context or resume a session. The verifier evaluates
the normalized journal and independent network record before answer review.

For release cases with `expectedLive`, record independent `hosts` in the
expected authority order. Each host record contains `authority`, `resolved`,
and `samples` in audit address order. Each sample contains `address`, `sni`,
`protocol`, `group`, `status`, `clientCertificate`, `certificateValidation`,
and `httpsStatus`. Use JSON null where the evaluator confirmed the absence
of a value. DNS failure uses an empty sample list and zero resolved addresses.
Record the certificate-verified response status even for an HTTP error. Use
the journal answer and the tool cards to review how each hostname, the
effective policy, and the remaining uncertainty were reported.

An audit marked with `binaryQualification` passes only when the journal
starts the answer with `Yes.` or `No.`, matches the expected verdict, and
includes the configuration field, effective value, selection, and definition
recorded independently in `configuration`. For a Yes, each resolved address
must have an independent certificate-verified HTTPS exchange that records
`httpsProtocol` and `httpsGroup`. For a No, each reported failing control must
match the independent address evidence and include the investigated
remediation in the answer. For a protocol cap, record the independent TLS 1.3
rejection as `tls13Rejected`.

An `expectedEvidence` value of `configuration` requires the configuration mode
and can specify `expectedPolicy`. Pass the independently interpreted policy
under `configuration`. A `fresh-live` audit must record observations on that
turn. A `reused-live` audit must link back to its independently qualified
source turn and send zero fresh probes. An `uncertainty` control requires the
tool result to withhold the binary verdict and record the reason. These
controls still check their expected configuration requests and live
observations. Where specified, record exact `networkCounts`, the
`answerReview.clarificationCount`, and the collapsed and expanded tool card
text in `view`.

For a turn with `reusesEvidenceFromTurn`, record the current configuration
reads and zero handshakes. Leave `hosts` empty for that turn. The verifier
requires the qualifying earlier turn, the same active session branch, matching
listener evidence, and the original capture time in the follow-up answer.

## Origin event correlation

For a selected HTTPS route, the native probe sends a GET with an
`X-Xcsh-Tls-Probe-Id` header after verifying the listener certificate. It
doesn't follow redirects. An HTTPS response is evidence of ingress. To add
independent upstream evidence, configure `XCSH_TLS_ORIGIN_LOG` in the session
environment with an absolute path to the origin observer's local JSON Lines
file. The observer must record the probe header, requested path, and the
independently identified origin pool. For example, this synthetic log row
describes one TLS origin connection.

```json
{
  "requestId": "742168e9-07a6-4316-8c6c-2c9ad6258417",
  "path": "/checkout",
  "pool": "demo/cart",
  "transport": "tls",
  "protocol": "TLSv1.3",
  "group": "X25519MLKEM768",
  "cipher": "TLS_AES_128_GCM_SHA256",
  "sni": "cart.example.test",
  "resumed": false
}
```

The supported values for `transport` are `tls` and `cleartext`. A TLS record
requires `protocol` and can include the SHA-256 fingerprint as
`clientCertificateSha256`. Preserve request-level correlation when origin
connections are reused. The report identifies the origin log as operator-provided.

## Namespace-wide readiness

The 48 inventory dialogues in `tls-audit-inventory-matrix.json` extend the 115
earlier dialogues. Run `bun run test test/tls-audit-inventory-intent.test.ts`
from `packages/coding-agent` for deterministic progressive and eager coverage.
The matrix specifies the expected tool action and the independently permitted
destinations. `wire` describes the synthetic fixture traffic for each turn.
Bind the corresponding controls in the authorized development environment for
installed acceptance.

Start a fresh Herdr session for each dialogue. Replay all 48 in progressive
mode and the 12 held-out dialogues in eager mode on both the exact signed
candidate and the Homebrew release containing the change. Keep the turn
sequence and context changes intact. For each turn, compare the journal's tool
calls, read paths and HTTP statuses against the authenticated XC observations.
Join DNS answers and socket observations on the configured hostname, port,
and resolved IP. For HTTPS, compare the protocol, group, certificate
validation, and response status on the same exchange. For TLS-terminating TCP,
verify the same handshake properties and confirm the client sent no
application bytes. Inspect both tool-card views. A stopped or idle pane alone
does not qualify a turn.

### Private listener approvals

Place the approval document at
`~/.config/xcsh/tls-listener-approvals.json` with owner-only permissions. Use
the authenticated API origin and tenant, the selected namespace, the exact
load balancer's system UID, the configured DNS name and port, the authorized
numeric addresses or CIDRs, and an expiry.

```json
{
  "version": 1,
  "approvals": [
    {
      "apiOrigin": "https://tenant.example.test",
      "tenant": "tenant",
      "namespace": "development",
      "resourceUid": "resource-uid",
      "hostname": "listener.example.test",
      "port": 9443,
      "addresses": ["10.12.4.9", "fd12:3456:789a::/64"],
      "expiresAt": "2030-01-01T00:00:00Z"
    }
  ]
}
```

Use only independently approved addresses when writing the document. Each DNS
answer is checked against the scoped approval, and the transport uses the
checked numeric address with the configured hostname as SNI. Remove temporary
approval entries after the corresponding fixtures are released.
