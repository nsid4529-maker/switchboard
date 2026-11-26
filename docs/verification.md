# Verification record

Status as of 26 November 2026. This is a portfolio evidence note, not an independent audit.

## Reproducible checks

Run `npm ci`, `npm run build` and `npm test` on Node 24+. The public snapshot passed all **307 tests** after a clean dependency install and browser build. The suite exercises the actual application handlers and provider adapters, with substituted external transports where needed. Cases include company isolation, signed requests, failed or expired verification, readable/writable field limits, optimistic concurrency, duplicate requests, calendar failures and account MFA.

`npm run demo` runs assertions through company onboarding, a withheld unverified read, registered-mobile link approval, a Zoho-adapter preference update and read-back, an exact retry with one external write, and a single simulated calendar event. Its `/__demo` page exposes only fictional evidence. It does not contact a live CRM, send a live SMS or start a real phone call.

## Live checks performed during development

- The owner tested browser audio and a telephone receptionist that replied conversationally, including longer exchanges. This was subjective acceptance testing, not a benchmark.
- A phone call and receipt of an SMS were reported by the owner. Some early texts were not application-generated summaries; that distinction was investigated rather than counted as proof of summary delivery.
- A hosted HVAC demo imported 500 fictional Excel records, updated a customer preference, created a linked request and booked an appointment in a dedicated authorised Google test calendar. The booking appeared in the application and Google Calendar.

## Not established

No live Salesforce/Zoho customer-account write, live Microsoft calendar connection, new handset test of the latest workspace workflow, independent penetration test, large-load/concurrency benchmark, paying customer deployment or production availability commitment is claimed. Security-sensitive implementation and provider behaviour need review before a real deployment. Automatic summary delivery should be retested with an authorised recipient.

The GIF shows the actual UI against fictional state; it is a silent sequence of screenshots, not proof of a live voice call. The repository intentionally excludes private logs, credentials, provider IDs and personal calendar screenshots used during development.
