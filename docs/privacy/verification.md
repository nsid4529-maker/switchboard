# Privacy and operations verification — 26 November 2026

Scope: the public-source checkout, fictional fixtures and local browser demos. No live phone routing, actual customer deletion, production backup, deployment or external notification was performed.

This paragraph describes the earlier local verification pass. Later hosted checks are recorded privately.

## Automated checks

`npm test`: **337 tests passed, 0 failed**. `npm run build` passed for the voice bundle and React/Tailwind website. `git diff --check` passed. `npm audit --omit=dev` reported zero known production dependency advisories at this check; it is not a security audit of the application.

New coverage includes:

- Routing readback, explicit pause/resume, stale revisions, replay receipts and provider uncertainty.
- Failure deduplication, tenant scoping, acknowledgement/resolution and historical receipt timestamps.
- Callback due dates, outcomes, timezone summaries and preservation of verification boundaries.
- Required-MFA enrolment before private HTTP data; public website/sign-in remain accessible. Existing enrolled MFA still requires its second factor.
- Line/owner-scoped deletion previews, expiry, stale plans, full rollback, dependent records and preservation of another tenant.
- In-flight calendar lookup prevents deletion; a stale deletion plan cannot later remove the resulting protected offers.
- Deleted-call webhooks and signed customer/calendar/handoff tool replays cannot recreate data.
- Encrypted SQLite snapshots include committed WAL data; authenticated restore passes integrity checking. Wrong keys, tampering, truncation and existing output paths fail safely.

## Browser checks

- Routing: provider check, cancel confirmation, simulated resume and readback.
- Alerts: acknowledgement and explicit resolution.
- Callback: assigned and completed a fictional callback; overdue count changed from 1 to 0 without marking work or a booking complete.
- Privacy: inventory, 30-day preview and cancellation; the fictional call remained. Deletion execution is covered by automated tests.
- Mandatory MFA: password-only session opened the enrolment screen; customer navigation was blocked; sign-out worked. Full enrolment/second-factor verification is covered by automated HTTP and unit tests.
- Website: desktop and 390px mobile layout, mobile navigation, scripted callback playback through completion, request filters and empty state.

Screenshots: [website](../website-desktop.jpg), [mobile](../website-mobile.jpg), [callback](../callback-demo.jpg), [privacy preview](privacy-preview.jpg), [required MFA](mfa-required.jpg).

## Not established by these checks

No independent penetration test, live carrier fallback test, live provider-copy deletion, hosted-storage encryption audit, off-site backup schedule or staffed incident-response exercise has been completed. Browser narration is device-generated and has not been judged for voice quality; it is not a recording of the Retell receptionist.

The company legal identity, recording decision, retention periods, vendor contracts/transfers, privacy contacts and operational ownership remain open. Follow [requirements](requirements.md) before using real customer data.
