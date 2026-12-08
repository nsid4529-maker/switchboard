# Five-minute HVAC demo

**1 December 2026 — synthetic workflow rehearsal, not live telephone acceptance.**

Use this narrow story: an existing customer changes contact preference from Phone to Email, books a 30-minute telephone assessment and requests an appointment email. It uses the small-business customer workspace, not a connected external CRM. It does not dispatch an engineer.

## Repeatable local check

From the repository root, run:

```sh
npm run demo:hvac
node --test tests/hvac-demo.test.mjs
```

The script creates a fresh company and customer in an in-memory database, exercises the real authenticated application request handlers and signed telephone tools, and discards the database on completion or failure. Requests invoke the application handler in memory with account cookies and signed tool payloads; this does not exercise real HTTP transport or telephone audio. It opens no port and loads no `.env` file. The harness enables all weekdays with zero minimum notice to keep offers deterministic; live business hours, weekdays and notice remain the company-approved settings. SMS, calendar and email are captured/simulated; no live provider is contacted. The test runs the whole story twice with a network tripwire to prove isolation. It can be repeated without resetting the hosted HVAC pilot or deleting any real records.

`PASS` includes assertions for:

- Private records withheld before approval; opening an SMS link does not itself verify the caller.
- SMS approval sent only to the fictional registered mobile, then explicitly approved.
- Exactly one customer change: `preference: Phone → Email`; name, email, address, service request, access notes, verification mobile and stable customer key unchanged. A fresh read verifies the saved value.
- Retried save returns the same receipt with one change record; retried booking leaves one calendar event linked to the verified customer.
- Email is requested during the call and generated after analysis, using the stored confirmed appointment reference. Its status remains **simulated**, never “delivered”.
- Duplicate analysed webhook produces one email and one workspace request; hangup revokes customer access.

The output contains fictional before/after fields and booking/email receipts. It does not print the private approval token. Nonzero exit status or an assertion failure means the rehearsal failed; do not present it as a successful demo.

## Five-minute live presentation script

Before presenting, use a dedicated fictional customer and calendar, with a verification mobile and email inbox controlled by the tester. Record the actual reference and selected line privately. Confirm that the deployed revision contains the reviewed changes, that the calendar/mailbox are authorised for this company, and that the permitted writable field is only Contact preference. Reset the fictional preference to Phone through the workspace, then record a before snapshot. Do not replace the registered mobile through a caller update or silently reuse a real customer's record.

| Time | Caller says / does | Presenter checks |
| --- | --- | --- |
| 0:00–0:30 | “Hi, can you help me book a telephone assessment?” | Natural response, correct business and appointment type. |
| 0:30–1:30 | “My customer reference is [demo reference]. Yes, send the verification text to my registered mobile.” Open the text and explicitly approve. | Private details remain withheld before approval. A summary text is not a verification receipt. If no text arrives, stop the success story and use the recovery scenario. |
| 1:30–2:30 | “Please change **only my contact preference to email**. Keep my email address and everything else the same.” After explicit readback: “Yes, that's correct.” | Agent reads the current record, saves only `preference`, and reads the saved record back. Check version +1, one change receipt and unchanged unrelated fields. |
| 2:30–3:30 | “What telephone assessment times do you have on [date within the booking window]?” Then: “Yes, book [offered time].” | Real provider event exists in the selected company calendar; date, London timezone, duration and customer linkage match. Verbal confirmation alone is insufficient. |
| 3:30–4:15 | “Please email the appointment confirmation to [tester-controlled inbox].” Confirm the agent's address/type readback. | Agent records permission and says the email will be attempted after the call; it must not claim delivery yet. |
| 4:15–5:00 | “That's everything, thank you. Goodbye.” Let the agent disconnect itself, then inspect receipts. | Call ends with `agent_hangup`; customer access expires; one request links to the customer and booking; email outbox records the outcome; check the actual inbox separately. If the agent leaves the call running, hang up manually and record natural termination as failed or unverified. Allow extra time if analysis/delivery is delayed and record that delay honestly. |

## Live evidence and cleanup

Keep the call ID, deployed revision, before/after record, change receipt, calendar/event ID, workspace request and email outcome in the restricted test register. Inspect the destination inbox: provider acceptance is not delivery. Mark each step `passed`, `failed`, `unknown` or `not tested`; a synthetic PASS does not fill these in.

After the demo, restore only the fictional record's intended preference through an audited workspace edit. Remove only the known test calendar event using the calendar's normal controls, and note its cancellation; marking a workspace request Done does not remove the event. Retain or delete demo call records according to the configured retention policy. Do not use a broad database reset on the hosted app.

Live acceptance still needs the handset, real SMS approval, conversational clarification, real calendar readback and independently observed email delivery.
