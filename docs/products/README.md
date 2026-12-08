# Three focused Switchboard MVPs

Built 3 December 2026. These are workflows on the existing Switchboard application, not three independent SaaS systems. Demand is unvalidated; slow replies were not treated as purchase commitments.

| Workflow | Captured details | Bookable action |
| --- | --- | --- |
| [Survey enquiry desk](surveying.md) | Property address, requested survey/help, deadline, callback window | 15-minute telephone consultation |
| [Moving enquiry desk](removals.md) | Moving date, collection/destination postcodes, property size, access, additional services | 15-minute quote telephone consultation |
| [Accounting consultation intake](accounting.md) | Business type, help needed, caller-stated deadline, callback window | 30-minute introductory telephone consultation |

Required details are enforced before booking. Optional unknown details stay blank. Neither a survey inspection, moving crew nor professional advice is promised by a calendar reservation.

## Try the local MVP

```sh
npm run preview:products
```

Open http://127.0.0.1:4350 and choose **Customers & requests**. Select a demo line on the left, then its sample request. Edit a detail, save, find a future appointment, confirm agreement and book. Preview the follow-up draft. Assign a callback, record no answer or reached, and complete it only after the caller is reached or declines.

The preview uses an in-memory database, obviously synthetic people, separate simulated calendars, and disabled live phone/message providers. It does not load `.env`. All changes disappear when the preview stops. The standard UI labels calendar confirmations as Google confirmations, but this isolated preview substitutes an in-memory calendar: no Google event is created. Do not use real data in this local demo.

For a repeatable provider-free acceptance rehearsal:

```sh
npm run demo:products
node scripts/product-demo.mjs surveying
node --test tests/product-*.test.mjs tests/products-workspace.test.mjs
```

The rehearsal drives actual authenticated and signed request handlers with substituted providers. Each workflow verifies a synthetic caller, saves intake from post-call analysis, books once, prepares one simulated requested email and completes an owned callback. Duplicate tool/webhook replay leaves one event, email and request; the customer record is unchanged.

## Use a workflow in an existing installation

Create a new empty draft line, open Customers & requests, choose a workflow starter and explicitly confirm application. Templates cannot replace prepared/live agents or lines containing customers/requests. Update company facts and service limits, add/import customers, connect the company's calendar, and review the draft before separately preparing/activating voice. Template application disables booking until configured; it grants no new provider access.

Captured intake is stored with each request's field definitions. Later draft edits cannot silently change those requirements. Older requests without a snapshot remain without intake requirements. New receptionist-only calls ignore unused custom questions retained in the draft. Staff may save incomplete enquiries; required missing answers prevent booking. Availability and booking require the displayed request version, and the UI blocks booking with unsaved edits.

Follow-up has two distinct paths: the office can preview a factual message from a saved request (nothing is sent), while the existing caller-requested email tool uses its configured mailbox and durable outbox. The rehearsal tests that email path in simulated mode. Callback statuses record human work; they do not place outbound calls. No unsolicited reminder sequence was added.

## Evidence and remaining limits

- Three product agents supplied templates and focused tests; a separate pass reviewed the shared implementation.
- 404 automated tests passed after fixing missing-agent callback handling; production asset build and whitespace checks passed.
- Browser acceptance: corrected survey address persisted, simulated consultation confirmed, reached callback completed, saved follow-up preview contained the corrected address and booking; removals and accounting render their own fields.
- No new live Retell agent, handset conversation, Google/Microsoft event or email delivery was tested for these product configurations. Existing project live evidence does not establish acceptance of these new templates.
- Intake extraction and clarification are model instructions, not deterministic proof that a caller's address/date is accurate. A fresh real-model and handset test is required before enabling a paying client's number.
- No address/postcode validation service, price estimation, document upload, professional advice, resource dispatch or payment collection. Existing calendar edits outside Switchboard are not synchronised; review the calendar before sending a later confirmation.
- No deployment, publication or new paid subscription. Existing unrelated working-tree changes were preserved; no broad commit was made.
