# Routing and pause controls

Routing settings live in `line_routing`, with durable operation receipts and an audit trail. They are separate from saved voice profiles and published revisions. Saving these settings never calls a telephony API.

The existing business number can be recorded as forwarding all calls, missed calls or out-of-hours calls to the Switchboard number. Those modes are **manual carrier configuration**, not implemented carrier integrations. `setup_needed` means configure and call-test the business provider; `operator_confirmed` records the owner's report of that test, not independent verification. Editing a mode or number requires another confirmation. `direct` means callers dial the Switchboard number directly.

## Real pause behavior

Retell's [update phone number API](https://docs.retellai.com/api-references/update-phone-number) supports `fallback_number` and `inbound_fallback_enabled`. Enabling the latter forwards incoming calls to the fallback; disabling it restores normal inbound-agent routing. The fallback remains configured for Retell's concurrency overflow behavior. These controls do not disconnect active calls or guarantee fallback during a complete provider outage.

Switchboard requires a different E.164 direct fallback, rejects known Switchboard lines and the original forwarding business number, and asks the owner to confirm it will not forward back. External forwarding chains cannot be inspected. Retell itself rejects nested fallback numbers. This does not configure the original business carrier.

Pause/resume sends only those two fields; it never publishes an agent or changes `inbound_agents`. A fresh [GET phone number](https://docs.retellai.com/api-references/get-phone-number) checks the number's exact published agent/version before and after the change. Missing pause-state support, custom inbound webhooks, and unexpected assignments fail the preflight. A timed-out PATCH can still succeed: only readback determines success. An unconfirmed result remains `uncertain` and blocks further changes until checked.

## Server integration

Create one `new RoutingService({store, provider})` per server, using the same Store and RetellProvider. Every handler must authorize the line's company and require its owner for mutations and provider checks. The service itself is internal and does not replace HTTP authentication. Use the existing per-line server lock for save/check/pause and activation/rollback.

Implemented route contract:

| Route | Method | Service call |
| --- | --- | --- |
| `/api/lines/:id/routing` | GET | `routing.get(id)` |
| `/api/lines/:id/routing` | PUT | `routing.save(id, body, actor)` |
| `/api/lines/:id/routing/check` | POST | `await routing.check(id, actor)` |
| `/api/lines/:id/routing/pause` | POST | `await routing.setPaused(id, body, actor)` |
The GET routing response includes the latest 50 audit entries.

Save body:

```json
{"version":0,"mode":"missed_calls","businessNumber":"+442079460003","fallbackNumber":"+442079460002","carrierConfirmed":false}
```

Pause/resume body (use a new UUID for each user action; reuse the original request on a transport retry):

```json
{"version":1,"paused":true,"confirmed":true,"fallbackConfirmed":true,"operationId":"example-operation-123"}
```

All state mutations increment `version`; stale versions reject with 409. `operation.status` distinguishes `pending`, `verified`, `failed`, `uncertain` and `not_applied`. Do not equate a 200 response with verified success. A completed operation ID never sends another PATCH, even after an intervening resume. A replay includes its `receipt` plus current routing state, so an old successful pause cannot imply the line is currently paused.

`observed.paused` and `observed.checkedAt` are the last confirmed provider observation, not a permanent guarantee. Display last-check time, pending/uncertain state and `lastError` prominently. `check` reconciles a durable pending/uncertain operation after a restart; no automatic replay is attempted. A mismatch is labelled `not_applied` at the time of that read. If provider requests are still in flight, wait for them to settle before manual reconciliation.

The audit contains action, actor, version, timestamp and operation ID. It does not store provider errors or credentials. The API should only expose it to the appropriate company.

## Activation and limitations

Existing activation/rollback patches only `inbound_agents`, so it does not intentionally disable a pause or replace the fallback. Keep the same lock around both operations; refresh the routing observation after activation because the previous observation contains the old agent version. Never label an activated line as answering while the last observation says paused. Draft saves have no effect on either setting.

The provider has no conditional PATCH: do not edit routing concurrently in Retell's dashboard. This implementation expects one application process to own routing actions for a SQLite database; coordinate a distributed lock before scaling multiple server processes. The persistent receipts prevent duplicate retry writes, but cannot cancel an already in-flight provider request after a server crash.

Tests use in-memory SQLite and simulated provider responses; no real number has been modified. A live pilot still needs a deliberate pause, incoming call to the nominated destination, resume, and another incoming call to the AI. Verify carrier forwarding separately from the original business number.
