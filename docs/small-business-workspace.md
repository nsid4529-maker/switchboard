# Small-business customer workspace

Choose **Customers & requests** for a company that wants Switchboard to hold its customer list. This is separate from the **Connection** route for companies retaining a CRM or live Google Sheets source. A connected line, even after disconnecting, cannot be edited through the local workspace. Imported records prevent attaching a CRM to that same line.

## Team workflow

1. Start an empty customer list, or upload a values-only Excel workbook, CSV or flat JSON file. Review the reference, verification mobile and readable/editable columns before confirming the import.
2. Search customers and edit their records. Stable customer keys survive edits. A stale record version is rejected; existing mobiles cannot be changed in this interface because they are used for caller verification.
3. Create a request linked to a customer. Track Open, In progress or Done independently from its calendar booking.
4. Choose Google Calendar or Microsoft 365 / Outlook and a writable appointment calendar. Set service, duration and hours; weekday, notice and time-zone rules are in Agent studio.
5. Find an available time, obtain the customer's agreement, and confirm. The calendar event must be read back successfully before Switchboard labels it confirmed. Customer history and the request retain the booking outcome.

Excel imports are snapshots, not a live workbook connection. Changes remain in Switchboard. CSV export is for review in spreadsheet software; formula-like prefixes, including international telephone plus signs, are escaped with an apostrophe. It is not a lossless re-import format. CSV/JSON uploads are limited to 180 KB, Excel to 2 MB / 500 customer rows per upload, and a line to 2,000 customers. The source workbook must have unique headers in row 1, no formulas, macros or external links.

## Telephone workflow

Signed incoming call tools use the existing mobile-approval verification flow. Only configured fields are readable or writable; a caller must agree to the update. A reference alone is not verification. After call analysis, Switchboard creates one request per call and links it to a customer only if the call had verified access. Unverified calls remain unlinked for the team to review. An authorised team member may link the reference after following the company's identity process.

The team workspace is available immediately. Changes to voice settings still require separate review, testing and activation. Browser voice practice does not gain customer or booking tools. Mobile approval proves control of a phone, not legal identity, and is appropriate only for the existing routine service workflow.

## Calendar providers

Google uses the existing per-company OAuth connection. Microsoft uses an independent, encrypted refresh grant and Microsoft Graph. Configure `MICROSOFT_CLIENT_ID` and `MICROSOFT_CLIENT_SECRET`, a web redirect of `PUBLIC_BASE_URL/api/calendar/oauth/microsoft/callback`, delegated `Calendars.ReadWrite`, and `offline_access`. Register the intended personal and/or organisational account audience in Microsoft Entra. Some organisations require administrator approval. Never paste credentials into a customer record or browser source.

The same availability rules and booking ledger serve both providers. Microsoft expands recurring events with calendarView, requests UTC event times, treats non-free events as busy, pins pagination to Graph, rotates refresh tokens, and checks access revocation before dispatch. Microsoft calendar identifiers are namespaced to avoid collisions with Google identifiers. Provider changes cannot move an existing request's booking.

A durable Microsoft dispatch receipt prevents a repeated POST after an uncertain response or restart. Exact retries query for the event's stored binding. If the result cannot be verified, the team must check the calendar; do not create a replacement request to retry. Booking tools add no attendees and send no invitation emails. SMS is a separate feature.

## Limits and validation

This prototype has one server and a persistent SQLite volume. It does not provide a continuously synchronised calendar mirror, automatic cancellation/rescheduling, job dispatch, invoicing, or two-way Excel editing. Marking a request Done does not cancel its appointment. Stored confirmation describes the last provider readback; later edits outside Switchboard need checking in the calendar.

Automated tests cover company isolation, stale writes, immutable verification mobiles, source boundaries, verified-call linking, duplicate delivery, customer history and booking retries. Microsoft provider tests use simulated HTTP responses, including lost write responses, restart recovery, encrypted grants, token rotation, unsafe pagination and revocation. Live Microsoft account consent remains separate from these tests.
