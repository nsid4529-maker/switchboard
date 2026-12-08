# In-app failure alerts

`src/operations.mjs` stores alerts, observation timestamps, replay keys and review history in the existing SQLite database. It does not send email or SMS, poll provider health, retry customer changes or place calls.

An alert names the failed capability and suggests a concrete next step. Raw provider errors, request arguments, phone numbers and message bodies are never accepted as alert text. Operation IDs are hashed before storage. A call can be linked only if it already belongs to that phone line.

## Integration

```js
const operations = new Operations({store});
operations.recordFailure(lineId, {
  code: 'calendar_uncertain',
  operationId: `${callId}:book_appointment`,
  // Optional; omit if the call_started webhook has not created the call yet.
  callId,
});
operations.recordSuccess(lineId, 'calendar');
```

Supported failure codes:

| Code | When to record |
| --- | --- |
| `calendar_failed` | An attempted calendar action fails before a confirmed result. |
| `calendar_uncertain` | A booking returns pending, unknown or needs review. Check for an existing event before retrying. |
| `crm_failed` | A customer source read/write fails. Ordinary validation conflicts are not provider outages. |
| `crm_uncertain` | A dispatched customer change returns an uncertain outcome. |
| `sms_failed` | A persisted SMS receipt reports failed delivery. |
| `sms_uncertain` | Sending/delivery could not be confirmed. |
| `routing_failed` | Routing preflight fails without changing the provider. |
| `routing_uncertain` | A routing mutation was attempted but readback could not confirm it. |
| `call_failed` | A provider call ends with a known technical failure; a normal hangup is not a failure. |

Use the same operation ID for retries of the same booking, record change, routing operation or webhook. Repeated delivery does not increment the alert or reopen a resolved incident. A distinct failed operation increments the occurrence count and reopens the alert. The in-app list groups by line and failure code; the call link identifies the latest linked occurrence.

Normal identity verification returns `pending` while waiting for caller approval. **That is not a CRM failure.** Only calendar pending outcomes represent an uncertain booking.

`refreshOutboxes(lineId)` reads persisted `sms_outbox`, `owner_alert_outbox` and `handoff_outbox` results. It joins to stored calls to enforce line scope, ignores skipped/pending receipts, and does not expose the recipient or text. A handoff without its corresponding call record cannot be scoped yet; it is picked up once the call exists. It makes no network request. A delivered receipt records its original timestamp rather than pretending a historical delivery succeeded just now. Opening the operations view refreshes these persisted failures; this is not an out-of-band alert service.

## Company boundaries and review

The server must authenticate and call `accounts.requireLine(principal, lineId)` before invoking the service. A line ID is a scope, not an authorization credential. Every alert read, update, history lookup and SMS scan also includes the line ID in its database query.

```js
operations.list(lineId); // Open and acknowledged alerts
operations.list(lineId, {includeResolved:true});
operations.update(lineId, alertId, {version, status:'acknowledged'}, accountId);
operations.update(lineId, alertId, {version, status:'resolved'}, accountId);
operations.history(lineId, alertId);
```

Use an opaque server-derived account ID (or `operator`), never a client-supplied identity or email. Changes require the current version. Acknowledgement means someone has seen the issue; resolution means they have reviewed it. Neither action retries the failed task. A successful later request does not silently clear a potentially duplicated booking or unconfirmed customer write.

## Connection status

`status(lineId, configuration)` accepts `phone`, `routing`, `calendar`, `customers` and `sms` entries with optional `configured` and `connected` booleans. It returns per-component observations and open alert counts:

| State | Meaning |
| --- | --- |
| `unconfigured` | Configuration explicitly says the capability is not set up. |
| `disconnected` | Configuration explicitly says its connection is absent. |
| `attention` | Unresolved observed failures need review. |
| `observed_ok` | An actual successful action was recorded in the last 15 minutes and is newer than the latest failure. Label this “Recent successful action”, not “Healthy”. |
| `unknown` | No sufficiently recent successful observation. This is not evidence of an outage. |

Configuration takes precedence over observations, but `openAlerts` remains visible. These indicators cannot detect an external outage before Switchboard attempts an action. They also do not prove a business's external call-forwarding arrangement works; test that by calling its published number.

## Verification

Run `node --test tests/failure-alerts.test.mjs`. Tests cover replay deduplication, review history and optimistic concurrency, cross-company isolation, provider-error/token redaction, honest status reporting, scoped SMS failures and persistence across a real SQLite close/reopen. Server integration tests should additionally exercise authentication, actual failed/uncertain tool results and webhook delivery; no unit test proves a live provider connection.

## Proactive delivery — 1 December local implementation

The opt-in background worker now discovers outbox failures without a dashboard visit and can notify the configured business mobile. See [proactive notifications](proactive-notifications.md) for deduplication, callback triage, delivery states, rate limits and unproven live acceptance. This is recorded-action monitoring, not independent uptime monitoring.
