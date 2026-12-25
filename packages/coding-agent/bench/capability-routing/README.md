# Capability routing development prompts

`development.json` covers each routable native tool and each first-party catalog plugin.
The test in `test/capability-classification.test.ts` checks bounded candidate retrieval from the
compiled native inventory and read-only marketplace catalog. ARTEX contributes one inert
refusal prompt. Dedicated test cases exercise compound clauses, scoped catalog selection and
explanations. The shared session and marketplace tests cover dispatch and lifecycle.

Qualify model decisions separately with independently written prompts. Record the source and
catalog commits, candidate build ID, provider family and tier, accepted decisions, and any
wrong-scope operation, incorrect install review or execution before approval. Preserve the first
score. Require at least 95% accepted decisions and zero such errors before promoting the release.
