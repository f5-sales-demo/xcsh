# Model request recovery

xcsh keeps an active task alive when an eligible provider connection fails. The
working status becomes `Reconnecting... waiting for network`. Connection waits
are 5, 10, 20, 40, and then 60 seconds until the request succeeds or you interrupt
the task with the existing interrupt binding. Internal sessions and Amazon
Bedrock use bounded recovery.

Response stream failures show `Reconnecting... n/5`. Authentication, invalid
requests, account quota or spend limits, and terminal incomplete responses stop
with one error. A supported Codex WebSocket connection can fall back to HTTPS;
xcsh reports that change once. The first transient WebSocket stream retry is
quiet in production.

Recovery preserves the original input, confirmed assistant items, completed tool
results, and provider-native signed context. Unfinished text and tool arguments
are discarded before continuation. When a provider-side execution outcome cannot
be confirmed, recovery stops with a blocked outcome. Regeneration from confirmed
history can produce different text. Remote UI connections, voice, application
restarts, and recovery after exit have separate lifecycles.

## Settings

Unset settings use these defaults. Existing explicit values remain effective.

```yaml
retry:
  enabled: true
  maxRetries: 5
  requestMaxRetries: 4
  baseDelayMs: 200
  unboundedConnectionRetries: true
```

Request and stream allowances are independent and scoped to one sampling
operation, including recovery continuations. Bounded counts are capped at 100.
Bounded backoff doubles and includes ±10% jitter. Server retry deadlines remain
effective across continuation and transport or configured model fallback; a
fallback cannot reset the allowances. After exhaustion, the session does not
start another automatic retry cycle. `retry.enabled: false` disables adapter and
agent recovery. Drafts and queued input survive interruption.

Unset OpenAI stream idle and Codex WebSocket connection timeouts are 300 seconds
and 15 seconds. Existing environment overrides remain effective, including
watchdog disabling values.

## Integration and qualification

`recovery_status` carries the recovery identity, phase, layer, attempt, optional
limit and retry deadline, and a sanitized reason. `message_recovery` replaces an
unfinished attempt with its confirmed content without publishing a terminal
error. Session subscriptions and RPC retain these events. Proxy transport carries
the same identity and status, structured failures, and server deadlines. A proxy
server must echo the requested recovery identity so client and server share
allowances. Compatibility `auto_retry_start/end` events remain available for
bounded retries; their optional `recoveryId` identifies normalized recovery.

Reconnection fixtures independently pin Codex commit
`ec746e0366ab26dae37f3a24d46fc081238e4c05` in the interaction fixture manifest.
The existing interaction and question pins remain unchanged.

Run deterministic policy and adapter tests, then qualify a compiled CLI against a
disposable local provider:

```sh
bun test packages/ai/test/reconnection-policy.test.ts packages/ai/test/reconnection-adapters.test.ts
bun test packages/agent/test/reconnection.test.ts packages/coding-agent/test/reconnection-status.test.ts
bun packages/coding-agent/scripts/reconnection-uat.ts packages/coding-agent/dist/xcsh /private/task/qualification.json
```

The harness captures actual terminal cells for outage, stream recovery,
interruption with a draft, exhaustion, and subsequent successful turns. It
removes the disposable profile, server, PTY, and intermediate render files in its
cleanup path. The supplied report directory is task-owned: retain its receipt and
minimum captures for qualification review, then release them after acceptance
and merge. This is built-CLI acceptance; installation and physical acceptance
are separate.
