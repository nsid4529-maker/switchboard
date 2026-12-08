# Switchboard

A prototype for bespoke AI voice agents for small businesses, connected to each company's own knowledge, customer records and calendar. A caller can ask a business question, verify access to their customer record, confirm an allowed change and book an appointment. The business controls the knowledge, fields and actions available to its agent.

**Portfolio project by Siddarth Nair.** Built with substantial coding-agent assistance. This is a working prototype with live prototype checks and simulated integration tests, not a claim of a production-ready autonomous contact centre.

![Switchboard local demo: company workspace, customer information and workflow evidence](docs/assets/demo.gif)

*Silent walkthrough of the actual application with fictional Northstar HVAC data. CRM, SMS and calendar transports are simulated; this is not a recording of a live telephone call.*

## Why it exists

A voice provider can answer a call. A useful business agent also needs the right company's information, caller verification, permission to change specific fields, calendar availability and a record of what happened. Switchboard supplies that application layer; Retell supplies the managed voice conversation and telephone integration.

Small companies can use an Excel/CSV/JSON customer workspace. Companies with an existing CRM can connect a supported adapter. These are separate modes: importing a spreadsheet does not silently overwrite a connected CRM.

## Try it without credentials

Requires **Node.js 24 or newer** and npm.

```sh
git clone https://github.com/nsid4529-maker/switchboard.git
cd switchboard
npm ci
npm run build
npm run demo
```

Open **http://127.0.0.1:4344/__demo** for the verification/update/booking evidence, or **http://127.0.0.1:4344/** for the workspace.

Demo login: `owner@northstar-hvac.example` / `fictional demo company passphrase`.

The harness starts the real application against an in-memory database and substituted external transports. Its assertions exercise an unverified read being withheld, private-link approval, a confirmed Zoho-adapter update, an idempotent retry and one calendar booking. Restarting resets the fictional state. It binds only to loopback, cannot start live calls and sends no real SMS. Do not expose this demo harness to the internet.

```sh
npm test                 # application, permissions and provider-contract tests
npm run build            # browser voice SDK bundle
```

## What works, and what was actually tested

| Area | Implementation and evidence | Boundary |
| --- | --- | --- |
| Voice agent | Retell browser and telephone integration; owner tested two-way conversations and a verified customer workflow by phone | Qualitative prototype feedback, not a latency or call-volume benchmark |
| Company workspace | Separate accounts, per-line rules, customer/request screens, CSV/JSON/Excel imports | Single Node process and SQLite database |
| Client brain | Draft/internal/approved notes and frozen prepared revisions | Curated knowledge, not a self-training model or local vector database |
| Caller access and updates | Signed tool requests, call-bound approval via the registered mobile, permitted fields, version checks and receipts | Mobile possession is not proof of legal identity; higher-risk actions need stronger verification |
| CRM adapters | HubSpot, Zoho and Salesforce reads; guarded Zoho write path exercised through the real adapter and simulated transport | No claim of a live customer CRM write; write capability varies by adapter |
| Appointments | Availability, confirmation, duplicate protection and request/customer links | Google tested live; Microsoft Graph tested with simulated responses |
| After-call work | Call inbox, request creation, SMS summary and job/audit records | No claim of distributed job processing or exactly-once external delivery |
| Administrator security | Password plus TOTP compatible with Microsoft Authenticator; recovery codes | Two factors, not three; enrollment is a separate action |

On 26 November 2026, the HVAC workspace check imported **500 fictional customers from Excel**, changed a customer preference, linked a request and confirmed a real appointment in a dedicated Google test calendar.

On 30 November 2026, I tested the workflow by phone, calling as a fictional HVAC customer:

- **First full call: three of four steps worked.** The agent verified me by SMS link, booked an appointment in the Google test calendar and emailed the confirmation, which reached my inbox. The customer-record update failed: the agent also sent blank fields, and the server rejected the whole change.
- **Later call, after a fix: the record update was saved.** The agent now sends only the fields being changed. Unrelated fields and the existing appointment were unchanged.

I have no record of a single call completing all four steps. These were my own test calls, not customer use, and features added since then have not all been tested by phone.

The **404 automated tests** cover company isolation, failed verification, forbidden fields, stale writes, retries and calendar/provider failures. See [verification notes](docs/verification.md).

## Architecture

```mermaid
flowchart LR
  Caller[Caller] --> Voice[Retell voice and telephony]
  Voice -->|signed tool requests| App[Node application]
  Owner[Company owner UI] --> App
  App --> Auth[Company scope and caller verification]
  Auth --> Brain[Approved company knowledge]
  Auth --> Workspace[Customer and request workspace]
  Auth --> CRM[CRM adapters]
  Auth --> Calendar[Google or Microsoft calendar]
  App --> DB[(SQLite: state, receipts and jobs)]
  App --> SMS[Twilio SMS]
```

Read [the architecture note](docs/architecture.md) for trust boundaries, action sequencing and trade-offs.

## Built with agents; here's what I decided

I used coding agents extensively to implement, test, debug and document this project. I do not claim to have handwritten every module or independently audited every security decision.

My product decisions were to:

- Prioritise a natural telephone conversation first, and personally try the voice experience before expanding workflows.
- Build a voice agent that can complete an agreed task, rather than stop at routing a call or collecting a message.
- Give each client its own knowledge, rules and customer boundaries.
- Require caller verification before personal-record access or changes.
- Provide a simple spreadsheet-based workspace for small firms, separately from the CRM integration path for larger firms.
- Support both Google and Microsoft ecosystems, proving Google live first and keeping Microsoft clearly labelled as simulated testing.
- Use password plus Microsoft Authenticator instead of describing ordinary two-factor authentication as “3FA”.

The agents proposed and wrote much of the Node/SQLite implementation, provider adapters, automated tests, deployment changes and documentation. I directed priorities, chose the workflows and tested the conversational experience. The architecture and its limitations are documented so a reviewer can inspect the work instead of relying on authorship claims.

A concrete debugging example: the local Excel import worked, but the hosted image was missing its parser dependency. The Docker build was corrected to retain production dependencies, then the 500-record import and Google booking were checked on the hosted app. A passing local test was not treated as proof of deployment success.

## Running a configured instance

```sh
cp .env.example .env
# Set your own credentials and persistent encryption keys in .env.
npm start
```

Start on loopback. External hosting needs HTTPS, a persistent data volume, a strong administrator password and provider credentials. The example environment file lists the settings. Configure Google/Microsoft OAuth redirect URLs for your own host and authorise each company's calendar. Preparing or saving a draft is separate from activating a phone agent. Retell/Twilio usage can incur charges; `npm run demo` uses neither live service.

See [workspace setup](docs/small-business-workspace.md), [customer connections](docs/customer-connections.md), [CRM adapters](docs/crm-connectors.md), [spreadsheet adapters](docs/spreadsheet-connectors.md) and [client brains](docs/client-brain.md).

## Limits and next work

This release does not establish production readiness, regulatory compliance, independent security certification, high availability or performance for hundreds of concurrent calls. Local records are not protected by whole-database encryption. Encrypted backup/restore tools, manual retention/deletion previews and optional mandatory MFA are implemented and tested with fictional data; production scheduling, provider-copy deletion, deployment encryption and recovery still need configuration and acceptance testing. Stronger identity for sensitive operations and independent monitoring remain deployment-specific. Payment processing, general ERP automation and universal CRM write-back are not implemented.

The next useful step is a measured pilot: complete a real verified caller workflow against an authorised test CRM, exercise calendar changes and failures, and measure completion rate and human handoffs.

## Tools and provenance

[Provenance notes](docs/references.md) distinguish code dependencies from ideas reviewed. Ponytail guided development choices; it is not a runtime service. Oban influenced job/outbox thinking, but this Node project does not embed the Elixir Oban library. No research speech models from the referenced repositories are bundled.

All included example companies and customers are fictional and synthetic. The public snapshot excludes live credentials, databases, call logs and private operational exports. Dependencies retain their own licences. The code is released under the [MIT licence](LICENSE).

## Routing, alerts and callback queue

Caller-requested summaries, confirmed appointment details and approved public information can use a separate company Gmail/Google Workspace or Outlook/Microsoft 365 sending connection. Sending is off by default; simulated previews and provider/HTTP tests are available. See [requested email setup and limits](docs/requested-emails.md). A Codex Gmail connection does not connect the application's sender.

Open **Routing & alerts** to save an existing-number forwarding plan, check the provider, and explicitly pause/resume new AI calls to a tested direct fallback. Carrier forwarding is set up with the business phone provider; saving the plan does not configure it. Uncertain changes block further routing mutations until checked.

The same screen lists observed calendar, customer-system, SMS, routing and call failures with acknowledgement/resolution controls. These are in-app observations, not an independent uptime monitor or email alert service. **Customers & requests** adds callback ownership labels, due times, outcomes and an overdue summary.

Run `node scripts/operations-demo.mjs` and open `http://localhost:4345` for an isolated, fictional HVAC walkthrough. Its phone and calendar providers are in memory: pause/resume, alert resolution and callback edits never affect a real customer. Data resets when the script restarts.

Details: [routing](docs/routing.md), [failure alerts](docs/failure-alerts.md), [callback tracking](docs/callback-tracking.md). Live acceptance still requires a controlled incoming call, fallback test and resume test against the real provider.

## Website and privacy readiness

Open `/welcome` for the React/Tailwind/Lucide website and a scripted fictional phone-call walkthrough. Browser narration is optional; it is not a live Retell call. [Website implementation](docs/website.md).

The workspace’s **Data privacy** screen inventories the selected line and previews a manual cleanup. Deletion requires a fresh server-side plan, explicit confirmation and the current password in protected workspaces. Active or unresolved work is retained. Provider, exported and backup copies are separate; the screen never claims complete erasure.

Set `REQUIRE_MFA=true` only after configuring the persistent authenticator key and testing enrolment; company owners and the operator must then enrol before accessing private workspace data. Voice tools retain their separate signature and caller-verification controls. The policy is not enabled on an existing deployment by editing this repository.

[UK GDPR requirements](docs/privacy/requirements.md) · [DPA draft](docs/privacy/client-processing-agreement.md) · [Data flows](docs/privacy/data-flow-inventory.md) · [Retention/deletion](docs/privacy/retention-deletion.md) · [Backup/restore](docs/privacy/backup-recovery.md) · [Access controls](docs/privacy/access-controls.md) · [Incident response](docs/privacy/incident-response.md) · [Notices and rights](docs/privacy/notices-and-rights.md) · [Verification evidence](docs/privacy/verification.md).

The legal entity is not formed. Legal identities, contacts, recording/retention choices, vendor agreements and deployed security evidence must be completed before a real-data pilot. These documents are templates and implementation evidence, not a certification or legal sign-off.


## Focused product MVPs

Survey enquiry capture, moving-quote intake and accounting consultation intake share the existing request, calendar and follow-up backend. Run `npm run preview:products` for a synthetic local workspace or `npm run demo:products` for provider-free acceptance rehearsals. See [scope, tests and limitations](docs/products/README.md). These workflows have not been activated on a live number.
