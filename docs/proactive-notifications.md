# Proactive failure notifications and callback escalation

Deployed on 1 December 2026. The labelled test notification passed through the live worker and Twilio reported delivery. Independent uptime monitoring is active; see live acceptance below.

## Configure

Open **Routing & alerts → Proactive notifications**. This is off by default on every line. Set the business owner alert mobile in Agent studio, connect the existing SMS sender, then enable notifications and choose a default team label and an internal callback deadline (5–1440 elapsed minutes). The recipient is the currently saved owner alert mobile, not a caller-supplied number. These operational settings apply without republishing the voice agent. Existing unresolved incidents are included when enabling.

A team label assigns responsibility in the queue; it does not create a staff account or grant access. The deadline runs outside opening hours too: it is an internal target, not a promise of an appointment, engineer dispatch or staffed emergency response.

## Behaviour

- A background worker checks existing failure outboxes and callback state every 15 seconds without a dashboard visit. Discovery still runs when notifications are disabled or the SMS sender is absent.
- One generic SMS is queued per unresolved failure incident. Further occurrences stay counted on the dashboard. Resolving an incident and then observing a genuinely new failure starts a new notification episode; webhook replays do not.
- New untriaged telephone callbacks in the local workspace get the configured owner and deadline. A linked unresolved failure can require a callback even when model analysis says resolved. Unverified callers remain unlinked to private customer records.
- Provisional requests get a two-minute analysis grace period. If analysis is still absent, automated triage gives them an owner and deadline. Late analysis does not overwrite that triage. Staff-edited, completed and manually created requests are preserved.
- One reminder is queued per overdue callback and due instant. Completing, cancelling or rescheduling it cancels a queued reminder on the next send attempt. A newly chosen deadline can produce a new reminder if it also becomes overdue.
- Per line, at most three notification send attempts occur in any 15-minute window. Additional texts wait. Queued notifications expire after one hour instead of producing a stale burst; skipped notifications remain visible. This limit applies to these operational texts, not existing caller summaries/owner handoff messages.
- Provider results distinguish pending, accepted, sent, delivered, failed, unknown and skipped. Acceptance does not prove handset delivery. Failed/unknown sends are not automatically retried. An interrupted sending claim becomes unknown on restart.
- Disabling notifications, changing the recipient or saving a new configuration cancels old queued sends at preflight. A send already dispatched cannot be recalled. Acknowledged/resolved incidents no longer send pending notices.

No callback calls, customer updates, booking retries, email resends or CRM writes are performed by this worker. No emergency dispatch is added.

## Data boundaries

SMS bodies contain only a generic issue, the opaque line reference and the configured workspace origin. They omit customer names, caller numbers, transcripts, notes, approval links, tokens and provider errors. The destination comes from the owned line. GET/PUT/POST `/api/lines/:id/operations/notifications` uses existing session/MFA and line-ownership enforcement, plus version-checked settings updates.

The durable notification outbox stores the business recipient, generic body, opaque incident/request IDs and delivery metadata. Privacy inventory includes it; retention removes receipts linked to removed alerts/requests, while an in-flight linked send blocks deletion. Settings remain until separately reviewed as line configuration. Twilio/recipient copies and backups are separate from local deletion. This does not add tenant envelope encryption.

## Evidence

- Complete suite: **390 passed, 0 failed**.
- Build passed. The isolated HVAC verification/update/booking/email rehearsal passed.
- Regression coverage: background verification failure discovery, disabled defaults, per-company boundaries, HTTP authorization and stale settings, replay/incident deduplication, restart uncertainty, failed sends, changed recipients, cancellation, callback ownership, overdue deadlines, burst limits, scan-failure isolation and privacy deletion.
- Browser: fictional operations demo saves settings and reports simulated failure/overdue SMS receipts. No real telephone calls, texts, customer updates or appointments were made.

Run `npm run demo:operations` for the fictional local UI. Its SMS provider is a stub; “delivered” there is simulated. Run `node --test tests/operation-notifications.test.mjs tests/controls.test.mjs tests/privacy.test.mjs` for focused checks.

## Live acceptance — 1 December 2026

- The Railway deployment succeeded. Public liveness returned HTTP 200; unauthenticated notification access returned 401; background scans reported no failure.
- Only the authorised HVAC test line was enabled. Its previously saved test mobile is the business recipient. Default callback ownership is the operator, with a 60-minute elapsed-time internal target. Other eight line configurations and the existing HVAC voice binding were compared and remained unchanged.
- **Send test alert SMS** queues fixed, clearly labelled text through the same durable worker, recipient/version checks, throttling and delivery polling. It creates no incident, customer request or booking. Replaying the same request is idempotent; a second distinct test is rejected within 15 minutes. Provider-reported delivery was observed at 13:38 UTC. This is a carrier receipt, not independent confirmation that a person read it.
- An UptimeRobot monitor checks the public `/health` URL every five minutes from Europe and reports Up. Its TEST down/up emails were observed in the authorised business inbox at 13:37 UTC. This is independent of Switchboard's process and Twilio. No real outage was induced.
- An encrypted production snapshot was downloaded privately and passed authenticated restore plus SQLite integrity checks. Temporary Railway SSH access was revoked immediately afterwards. This is a manual snapshot, not scheduled off-site backup or a full disaster-recovery rehearsal.

Still required: a fresh controlled handset failure to prove the complete live incident → callback → notification chain, live pause/fallback calls, and a staffed response policy. Deduplication, overdue handling, cancellation and tenant rejection passed automated synthetic tests; those tests are not real handset evidence.

Blunt limits: the in-process worker cannot alert when the entire app is down. SMS notifications cannot bypass a Twilio/carrier outage. The independent liveness monitor does not detect a Twilio failure while the app remains healthy; provider-specific alerting remains a gap. Missing call webhooks can prevent request creation and call-specific failure linkage. There is no polling for later verification-SMS carrier rejection in this change. External CRM/specialist lines receive failure notices but do not gain local-workspace callbacks. Manual test receipts are not linked to a call and therefore are not removed by call-retention sweeps; review their separate retention before wider rollout. All open incidents are visible even if a notice expires, but a person must review the queue. No production capacity or live delivery claim follows from mock tests.
