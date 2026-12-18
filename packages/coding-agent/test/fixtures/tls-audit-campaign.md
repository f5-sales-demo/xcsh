# TLS audit conversation campaign

Corpus version 2 combines the 19 cases in `tls-audit-prompt-matrix.json` and
the 42 cases in `tls-audit-conversation-matrix.json`. Start each case in an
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
