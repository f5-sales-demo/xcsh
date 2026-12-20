# TLS audit conversation campaign

Corpus version 5 preserves the 61 earlier cases and includes 22 release
regressions in `tls-audit-conversation-matrix.json`. Start each case in an
empty xcsh session in Herdr. Keep its turns on the same active branch. Resume
that branch only for an explicit resume case. Bind fixtures before admitting a
turn and capture the executable identity, context, model and final journal.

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
rejection as `tls13Rejected`. A missing, ambiguous, or unavailable result
stays failed, including a control that correctly withholds a verdict.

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
