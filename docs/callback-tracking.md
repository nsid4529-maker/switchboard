# Callback tracking

Small-company workspaces can assign a request to a person or team label, set a callback due time and record the last contact outcome. Labels are plain text; they do not create staff accounts or grant access.

## Workflow

1. Open **Customer workspace → Manage request**.
2. Choose **Pending**, enter an owner and a due time. Empty due times remain visible as unscheduled callbacks.
3. After trying the call, record **No answer** or **Voicemail** and leave it pending; set another due time if appropriate.
4. Mark the callback **Completed** only when the caller was reached or declined further contact. Completion is timestamped by the server.
5. The work can remain open after the callback. Completing the work or callback does not confirm, change or cancel a calendar booking.

An outstanding callback must be completed or marked not required before work can be marked done. New manual requests default to no callback required. Analysed inbound calls that need follow-up, have an urgent escalation, or have an unknown outcome enter the pending queue. Resolved/spam calls do not. This is a review queue, not a promise to the caller about timing.

The queue does not automatically place calls or send digest emails. A caller-supplied callback number is contact information, not identity verification. An unverified request can be assigned, scheduled and closed without exposing a linked customer record or allowing an appointment. Existing staff-controlled customer linking still requires the company's identity-check process.

## Daily summary

The workspace shows all pending, overdue, due-today, unscheduled and unassigned counts. It refreshes when the workspace loads or **Refresh customers & requests** is clicked. “Today” uses the company's timezone; due-today and overdue can overlap. All pending requests contribute to the counts, including ones outside the latest 100 requests. The detail list is limited to 100 and says when it is truncated.

Due times are stored as UTC instants. The browser entry field explicitly uses the device timezone, rejects nonexistent clock-change times, and converts to UTC. Lists display the company's timezone. During a repeated clock-change hour, a newly entered ambiguous local time follows the browser's earlier-offset convention; the API accepts an explicit offset to choose the other occurrence. Editing unrelated fields preserves an existing instant.

## API

The existing request POST/PUT accepts these additional optional fields:

| Field | Values |
| --- | --- |
| `assignee` | Plain label, maximum 80 characters |
| `callbackStatus` | `not_required`, `pending`, `completed` |
| `callbackDueAt` | Empty string, or valid ISO datetime with seconds and explicit `Z`/numeric offset |
| `callbackOutcome` | Empty, `reached`, `no_answer`, `voicemail`, `declined` |

Existing version checks remain mandatory. Omitted fields preserve existing callback metadata, so older clients can still edit requests. A completed callback requires `reached` or `declined`. Changing to `not_required` clears the due time and outcome. Reopening a callback clears its completion timestamp. Reads add `callbackCompletedAt` and a freshly computed `callbackOverdue`; clients cannot set these fields.

`GET /api/lines/:id/workspace/requests` includes `callbackSummary`. `workspace.callbackSummary(lineId, now)` provides the same company-timezone aggregate for operational alert integration. Summary items omit customer records and callback phone numbers. Alerts can use request ID and due instant as deduplication inputs; the summary itself causes no outbound delivery.

All operations retain existing workspace tenant authorization and external-CRM exclusion. A line using Salesforce or another external source must continue using Connections. Webhook redelivery uses the existing unique call key and cannot duplicate or reopen a request already triaged by staff. Older stored requests without callback fields read as `not_required`; they are not retroactively converted into callbacks.

## Checks

`node --test tests/workspace.test.mjs` covers offset normalization, impossible or missing-timezone dates, company-timezone daily counts, counts beyond the latest 100 requests, old-client metadata preservation, stale versions, callback versus booking state, unverified triage, webhook redelivery and tenant/CRM boundaries.

## Optional automatic triage — 1 December

[Proactive notifications](proactive-notifications.md) adds opt-in default ownership/deadlines for untriaged telephone callbacks and one overdue SMS per due instant. Existing staff decisions remain unchanged. The deadline is elapsed time, including closed hours; agree coverage before enabling it.
