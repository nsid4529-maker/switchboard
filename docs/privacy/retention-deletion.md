# Manual retention and local customer deletion

Switchboard now supports a scoped preview followed by explicit owner confirmation. Nothing is deleted on a timer, and no default retention policy is activated. The company chooses its own retention period and checks any records it must preserve before confirming a purge.

This is **structured local database deletion**, not a complete subject-erasure service or a claim of regulatory compliance. Provider copies, unlinked free text, exports and backups remain separate work.

## Two separate actions

**Call/request retention:** enter a period of 1–3,650 days. The preview considers calls with an ended timestamp before the cutoff and closed workspace requests last updated before that cutoff. It keeps customer records even if they are old. Open work, outstanding callbacks and protected dependencies stay visible as blockers.

**Explicit customer deletion:** supply one or more customer references belonging to this line. This removes the selected local customer records and their safely removable structured dependencies. It does **not** run age-based cleanup of unrelated calls. The API still requires a valid retention-days field, but ignores it for customer-only selection and returns a null cutoff. Customer deletion is blocked if any selected customer has a retained dependency; the company must review it first. Source-connected or specialist/demo customer records are excluded from this flow, including a disconnected CRM configuration.

Deleting local history does not cancel a Google/Microsoft event, recall a delivered message, delete an external CRM record or alter a live agent's provider configuration.

## Confirmation and authorization

- The service checks that the trusted principal is the company owner for the line or an operator administrator. A submitted company ID or invented user ID is insufficient. Current company accounts are owner-only; this check must be updated before staff roles are introduced.
- The HTTP integration requires another password check for deletion where an account password exists. It must perform normal authentication, tenant authorization and origin checks before invoking this service.
- A preview issues a random, single-use token valid for ten minutes, bound to the owner, line and a fingerprint of the current scoped data. The token is not an authorization substitute.
- Execution requires `confirmed: true`. Any change to scoped records since preview requires a new preview. The actual purge and its receipt are one SQLite transaction; a failure rolls everything back.
- Previews live in process memory. A server restart invalidates them. No data is automatically deleted after restart.

## What is deleted together

For each eligible call/request, the purge removes its structured copies from:

| Records | Scope |
| --- | --- |
| Calls and enquiry reviews | Stored transcript/summary/analysis and review notes |
| Workspace requests | Closed requests linked to the call, or eligible closed manual requests |
| Customer access and changes | Verification links/hashes and call-linked change history, including verification audit rows whose call ID is inside JSON |
| SMS, owner alerts, handoff outboxes | Finished/skipped message records and message bodies |
| Brain observations, linked notes and note history | Call-derived notes that are not included in a saved agent snapshot |
| Calendar offers and booking receipts | Expired offers and confirmed past local bookings; Microsoft booking-attempt receipts |
| CRM read/write receipts | Completed/rejected call-linked receipts, while the CRM customer and connector remain |
| Demo session/update/booking links | Call-linked local fixture history |
| Operational alerts and audit | Alerts whose current call link matches; matching hashed call-failure deduplication records |

Explicit customer deletion additionally removes the local customer record and its structured customer change/access history. It never identifies a person solely by matching an unverified caller ID. Calls without an established customer link require separate review rather than guessing identity from a phone number.

## Records that block a purge

- Unfinished calls, active verification access, open requests or pending callbacks.
- Future or uncertain calendar bookings, bookings marked for review, or unexpired booking offers.
- Messages with pending, in-flight, accepted, sent-but-unconfirmed or unknown delivery status.
- CRM writes still checking, dispatching or requiring reconciliation.
- Approved resource jobs and their booking attempts. This first implementation keeps these as a unit for manual review rather than partially deleting resource reservations.
- Call-derived brain notes contained in stored agent snapshots. Deleting a note locally cannot remove a provider's deployed copy; it must be reviewed through a separate agent/provider process.
- An unreviewed database table with a line/call/customer-reference scope column. New persistence features must extend this privacy coverage before deletion is enabled.

Call-retention previews may delete eligible calls while listing other blocked calls. A customer-only preview with a blocked selected customer cannot execute at all. An empty preview cannot execute.

## Preventing resurrection

Deletion stores a SHA-256 digest of each removed call/booking key, the line ID and deletion time. These are pseudonymous replay markers, not anonymous data. The raw call ID, transcript, phone number and customer reference are not stored in the marker. Markers are retained to stop later provider deliveries from restoring deleted records.

The server must check `privacy.isDeletedCall(callId)` before saving signed provider webhooks. It must also reject signed voice-tool requests for these IDs. The tombstone check and the **entire asynchronous tool operation** must use the same line lock as deletion: otherwise a tool awaiting calendar/customer/provider work could insert data after the purge. Do not remove replay markers while old provider events can still arrive.

The purge receipt contains per-table counts, scope/mode and the acting administrator's account ID. It does not copy deleted caller/customer content.

## Copies this action does not erase

- Retell recordings, transcripts, provider call logs and any deployed knowledge copies.
- Twilio logs and messages already delivered to callers or staff.
- Google/Microsoft events or external CRM source records.
- Manually copied brain notes, instructions, routing/business configuration, exports and application/provider logs without a structured customer/call link.
- Handoff records created before a call webhook when no local line association exists. These cannot safely be assigned to a company by guessing.
- Account/login/security administration records, company/calendar credentials and unrelated operational metadata.
- SQLite free pages/WAL, filesystem snapshots and backups. SQL deletion is not secure media erasure. Backup lifecycle and restore procedures must preserve/reapply deletion markers and reviewed deletions before serving restored data.

Inventory and execution responses explicitly retain these limitations and return `externalDeletionComplete: false`. They must not be presented as “deleted everywhere”.

## Service contract

```js
const privacy = new PrivacyService({store});
privacy.inventory(lineId, principal);
const preview = privacy.preview(lineId, {
  retentionDays: 90,
  customerReferences: [], // nonempty means customer-only deletion
}, principal);
privacy.execute(lineId, {
  planToken: preview.planToken,
  confirmed: true,
}, principal);
```

Suggested authenticated routes: `GET /api/lines/:id/privacy`, `POST /api/lines/:id/privacy/preview`, `POST /api/lines/:id/privacy/execute`. The parent application integrates the owner controls and password confirmation; this service performs no external requests.

## Validation

`node --test tests/privacy.test.mjs` uses in-memory stores and fictional records. It checks deletion across every current table containing a seeded private call-content marker; retaining the other tenant and active customer; separate customer-only deletion; future/uncertain booking, callback, verification, message, CRM, approved-job and deployed-note blockers; expired/stale/reused tokens; unknown tables; and complete rollback when a database trigger aborts the purge. No production or private database is used by these tests.
