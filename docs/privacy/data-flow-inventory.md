# Switchboard data-flow and provider inventory

Source review: **26 November 2026**. This is an engineering inventory, not a completed vendor due-diligence register. No live provider account, contract, hosting region, subprocessor list or backup setting was inspected. The contracted Switchboard legal entity is **not yet selected/formed**. Record completed details in a private operational register, never in this public repository.

## Core flow

```text
Caller → business telephone/forwarding provider → Retell voice agent
                                                ↕ approved business knowledge + model processing
                                                ↕ signed tool calls
                                      Switchboard server / SQLite
                                        ↕                 ↕
                              selected CRM/Sheets    Google/Microsoft calendar
                                        ↓
                         Twilio verification / optional summaries / team alerts

Retell → signed call webhooks → transcripts, summaries, requests and audit records
Company owner → authenticated workspace → imports, approved rules, records and reviews
```

The diagram shows possible configured routes. An individual client need not use every provider. Real identity verification, backend authorisation and approved tool execution must remain separate from conversational persuasion.

## Inventory

| Component / source | Data and purpose seen in source | Destination / copies | Evidence and unresolved checks |
| --- | --- | --- | --- |
| Company login and invitations | Owner email, company name, password hash, invitations, sessions and rate-limit keys; account administration | Switchboard SQLite; HTTP session cookies | `src/accounts.mjs`, `src/mfa.mjs`. Passwords use scrypt; MFA secrets are encrypted when a separate key is configured. Check actual admin access, MFA enrolment/enforcement and account removal. |
| CSV/JSON/Excel import | Selected customer columns, stable reference and mobile; service records and verification | Parsed on server; customer fields stored in SQLite. Original user file remains wherever the client holds it | `src/customers.mjs`, `src/connectors/spreadsheets.mjs`. No object-storage upload is established by this code. Confirm reverse proxy logs, temporary-file behaviour and hosted configuration. |
| Client brain | Approved caller-facing notes, business FAQs and selected website URLs | SQLite snapshots; approved caller knowledge sent to Retell knowledge base on preparation | `src/brain.mjs`, `src/retell.mjs`. Private team notes are excluded by snapshot logic. Staff must prevent customer facts from being approved into reusable caller knowledge. Existing provider snapshots need their own deletion review. |
| Phone carrier / forwarding | Caller and destination numbers, audio and routing metadata | Business carrier, Retell and any configured telephony infrastructure | Code cannot inventory a client's carrier or forwarding chain. List the actual contracting entities, service locations, recording behaviour and retention. A UK number is not a residency guarantee. |
| Retell runtime and underlying models | Conversation audio/text, approved knowledge, tool results and necessary customer facts; dialogue, transcription/synthesis and call analysis | Retell and its applicable downstream voice/model providers; call webhooks return transcript, summary and analysis to Switchboard | `src/retell.mjs`, `src/conversation.mjs`. Code selects conversation model `gpt-4.1`, analysis `gpt-4.1-mini`; verify Retell's actual processor chain and terms rather than assuming a direct OpenAI contract. Voice/STT provider depends on actual configuration. |
| Retell stored call data | Payload currently requests `data_storage_setting: 'everything'`, `data_storage_retention_days: 30`, signed URLs and disabled provider contact memory | Provider-controlled retained data; separate local webhook copies | `src/conversation.mjs:buildAgentPayload`. These are requested settings, not live-account evidence. Proposed no-audio retention is not yet approved or applied. Do not infer local deletion after 30 days. |
| Browser voice tests | Microphone audio and session metadata for a real test conversation | Browser to Retell's configured media transport and downstream processing | A workspace voice test is real provider processing. The `/welcome` scripted website demo is separate and does not start a Retell call. |
| Local call/workflow store | Phone numbers, transcript, summary, extracted details, escalation, review notes, callback owner/due/outcome, customer link and change receipts | Switchboard SQLite; authorised browser responses; exported files when requested | `src/store.mjs`, `src/workspace.mjs`, `src/customers.mjs`, `src/connections.mjs`. Check new retention/deletion implementation and deployed job schedule separately; baseline modules did not expire complete call histories. |
| Twilio verification SMS | Registered/new caller mobile and a time-limited private approval link | Twilio, delivery network, recipient handset; local `customer_access` proof/rate-limit metadata | `src/customers.mjs`. Link validity expires in minutes; expiry does not delete the row. Retained metadata includes call/agent/reference/phone hashes and, for new users, the phone in the stored value. SMS content/provider logs have separate retention. Link control verifies access to a mobile, not legal identity. Do not include sensitive record contents in verification messages. |
| Twilio summaries / team alerts | Optional caller summary, verified booking outcome, caller/team numbers; owner/handoff request details | Twilio, handset, local durable outbox | `src/sms.mjs`. Safe-summary restrictions exist, but team alerts can contain personal details. Confirm opt-in/necessary-service basis, recipient ownership, provider retention and phone access. An automatic test-number exception exists; keep it out of general client rollout. |
| Google Calendar | Calendar list, free/busy, confirmed event details including name, phone, reference, intake details; appointment execution | Client Google account, Switchboard booking ledger and relevant call tool result | `src/google-auth.mjs`, `src/calendar.mjs`. Scopes include event read/write, free/busy and calendar-list read. Event deletion/retention must be coordinated; local erasure does not delete calendar events. |
| Microsoft calendar | Delegated calendar access and booking data | Client Microsoft account, Graph, local receipt/booking records | `src/google-auth.mjs`, `src/microsoft-calendar.mjs`. `Calendars.ReadWrite` plus offline access; permission scope is broader than a single UI-selected calendar. Verify tenant policies and live consent. |
| Requested email (added 29 November 2026) | Caller-confirmed address, selected message type, restricted summary or approved information, and confirmed appointment details | Company Gmail/Google Workspace or Microsoft mailbox, recipient mailbox and local `email_outbox` | `src/email.mjs`; separate send-only OAuth grant and company-scoped encrypted token. Provider acceptance is not delivery. Local call-linked retention includes the outbox; external copies and orphan requests need separate review. Live delivery and provider contracts remain to be verified. |
| HubSpot / Zoho / Salesforce | Selected customer fields, source IDs, versions, read/write receipts; verified reads and approved routine updates | Client CRM plus local imported/confirmed snapshots and tool output | `src/connectors/crm.mjs`, `src/connectors/salesforce.mjs`, `src/connections.mjs`. Existence of adapter is not evidence of a live connection. Region/instance depends on chosen provider/account. Customer source deletion is a separate instruction. |
| Google Sheets | Worksheet range `A1:AE2002`, including effective/user-entered/formatted cell values, is fetched before configured fields are selected | Client Google Sheets account; range enters server memory, selected customer data enters local snapshot/receipts | `src/connectors/spreadsheets.mjs`. Use a dedicated minimal worksheet: field selection does not prevent other cells in the fetched range entering server memory. Separate Sheets credentials; Calendar consent does not grant Sheets access. Confirm ownership and permitted scope. |
| Runtime hosting / backups | Whole database, application secrets, HTTP metadata and possible operational logs | Actual deployed host, storage, backup target and support access | Historical deployment used Railway, but this source review does not establish current account, region, encryption, log retention, backups or contracts. Confirm each in the private register. |
| Optional encrypted backup tool | Consistent whole-SQLite snapshot, including retained customer and authentication data | Operator-selected AES-256-GCM archive; separately held encryption key | `src/backup.mjs`, `scripts/backup.mjs`; see [backup and recovery](backup-recovery.md). Synthetic restore/tamper tests pass. Production scheduling, off-site storage, access, key escrow and expiry are not configured or verified. |
| Developer support / exports | Diagnostic evidence, customer CSV downloads, potential manual support access | Authorised team devices or explicit approved support systems only | Do not copy real customer data, secrets or transcripts to GitHub, AI coding chats, public demos or screenshots. Pseudonymous IDs may still be personal data. |

## Encryption statements that the code supports

Calendar refresh tokens use AES-256-GCM under a key derived from the server OAuth secret and tenant/provider scope (`src/google-auth.mjs`). CRM connector secrets use an encryption key (`src/connections.mjs`). MFA secrets use a separate configured key (`src/mfa.mjs`). Password hashing is not reversible encryption.

These facts **do not prove that the entire SQLite database, call transcripts, provider recordings, snapshots or backups are encrypted at rest**. Full-disk/storage encryption, TLS configuration, key custody, backups and disaster recovery require deployed-environment evidence. Do not advertise an organisation-wide encryption claim from token encryption alone.

The reviewed core application does not console-log customer request bodies, but hosting, reverse-proxy and vendor logging remain unverified. The approval token is absent from the initial URL request because it is in a fragment, then reaches `/api/identity/approval` in a JSON request body. Check that body capture, diagnostics and monitoring do not retain this secret.

## Private vendor register: fill one row per actual recipient

| Field | Required evidence |
| --- | --- |
| Legal entity / service / account owner | Contracting entity, DPA version/date, service plan, client whose data is processed |
| Role and authorisation | Processor/subprocessor or other role; documented client approval; onward-processor change notice mechanism |
| Data and purpose | Exact fields/content shared, necessity, prohibited uses and any model-training terms |
| Geography | Primary processing/storage, backup, support/remote-access locations and relevant onward locations |
| Transfer route | Whether a restricted transfer occurs; applicable adequacy scope or contractual safeguards and assessment |
| Retention and deletion | Account settings, contract terms, logs/backup periods, deletion mechanism and verification evidence |
| Security | Access controls, encryption coverage/key custody, incident notice arrangements, recent assurance evidence |
| Operational owner | Named reviewer, last review, next review, contract expiry/change triggers, unresolved issues |

Obtain the client's subprocessor authorisation and equivalent downstream contractual protections before using a provider for its records. Merely linking a vendor's security webpage is insufficient. [ICO: processor transfer responsibilities](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/international-transfers/a-guide-to-international-transfers/what-are-our-other-key-uk-gdpr-obligations-in-the-context-of-international-transfers/)

## Open decisions and boundaries

- Actual legal operator, privacy contact, client and approved processing instructions: **not complete**.
- Actual hosted location/encryption/backups and provider contracts: **not verified**.
- No-audio policy: **proposal only**. Transcription and summaries still require a documented purpose, notice and retention.
- Retell's 30-day requested retention does not cover Twilio, calendar, CRM, local SQLite, backups, exports or knowledge-base copies.
- Do not send all 500 demo-style customer records into the general brain. Import only needed columns; fetch only the verified record/fields needed for the current task.
- Keep the initial real pilot to ordinary service enquiries/booking. Sensitive-data processing, voice biometrics, payment card capture and consequential eligibility decisions need a separate design and legal assessment.

## Operational additions verified 1 December 2026

- **UptimeRobot:** public Switchboard health URL and authorised business operator email supplied for independent five-minute uptime checks and email alerts. No customer records, call contents or application credentials are part of this monitor. Europe is the observed check region; it does not establish residency of UptimeRobot account/notification data. Provider terms, account retention, subprocessor/transfer review remain human due-diligence tasks.
- **Proactive operational SMS:** current saved business alert recipient, generic failure/overdue/test text, opaque line/incident/request IDs and delivery metadata flow through Twilio and the local `operation_notification_outbox`. These texts omit customer facts. Manual test receipts are not call-linked and need a separate retention decision. The HVAC test carrier receipt was observed as delivered; this does not prove human receipt or response.
- **Manual encrypted backup:** a production snapshot was downloaded into the restricted local operations directory and verified by authenticated restore/integrity check. The local archive and separate key are private operational material, never repository content. Temporary SSH access was removed. Scheduled off-site copies, key escrow, backup expiry and recovery of application secrets remain open.
