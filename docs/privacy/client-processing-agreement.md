# Client data-processing agreement — draft for review

**Template, 26 November 2026. Not executed.** The Switchboard business has not been formed and no contracting legal person has been selected. Complete every bracketed item and validate the actual controls before signing or using this with real customer data. This is a starting draft for a UK lawyer/client review, not a certification or substitute for the main commercial agreement.

## Parties and scope

**Client/controller:** [full legal name, address, registration details if applicable, privacy contact].

**Supplier/processor trading as Switchboard:** [actual individual or legal entity, address, registration details if applicable, privacy contact]. Do not enter an unformed limited company. If the founder elects to contract as a sole trader, use that actual identity and obtain advice on the implications.

**Main agreement / effective date / service period:** [references and dates].

This agreement governs personal information the Supplier processes on the Client's behalf through the specified Switchboard service. The Client determines its purposes and lawful instructions. Separate Supplier-controller processing, such as its own account administration, must be described in a separate privacy notice and must not be used to expand this service scope.

## Processing terms

1. **Instructions.** The Supplier processes the information only on the Client's documented instructions in this agreement and its schedules, including transfer instructions. If UK law requires other processing, the Supplier informs the Client beforehand unless that law prohibits notice. It promptly flags instructions it considers to breach applicable data-protection law and seeks clarification.
2. **Confidentiality and security.** Only authorised people subject to confidentiality duties may access the information. The Supplier applies appropriate technical and organisational measures addressing the processing risk, as specified in Schedule B, and does not materially reduce the agreed protection without review.
3. **Other processors.** Only the entities and purposes approved in Schedule C may be used. Under [specific authorisation / general written authorisation — choose one], the Supplier [obtains prior written approval / gives at least [X] days' advance notice and a meaningful objection process] before adding or replacing a subprocessor. Equivalent applicable obligations are imposed by contract; the Supplier remains responsible to the Client for the subprocessor's performance of those obligations.
4. **People's rights.** Taking account of the processing, the Supplier assists the Client with appropriate measures to handle rights requests. It promptly forwards requests concerning Client data and does not decide exemptions or respond substantively except on documented instruction or legal obligation.
5. **Assistance and incidents.** Taking account of the processing and information available, the Supplier assists with security duties, personal-data breaches, DPIAs and required regulator consultation. It notifies the Client of a personal-data breach without undue delay, supplies available facts and updates as facts become known. A contractual target of [X hours] may supplement, not replace, that duty. Investigation does not suspend notice.
6. **Return and deletion.** On service end, the Supplier, at the Client's choice, returns or deletes the information and deletes copies unless applicable law requires storage. Schedule D defines export, deletion, backup handling and evidence. Restricted legally retained material is identified, protected and used only for that obligation.
7. **Evidence and audit.** The Supplier provides information necessary to demonstrate these obligations and permits/contributes to the Client's or its mandated auditor's audits and inspections. Practical notice and confidentiality arrangements must not defeat the Client's statutory rights.
8. **Transfers.** A restricted international transfer occurs only within documented instructions and an applicable lawful transfer route. Schedule C identifies the recipients, locations, safeguards and assessment evidence. Subprocessor authorisation alone does not satisfy transfer requirements.

These clauses address the required subject matter and duties described in [ICO contract guidance](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/accountability-and-governance/guide-to-accountability-and-governance/contracts/), [ICO required terms](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/accountability-and-governance/contracts-and-liabilities-between-controllers-and-processors-multi/what-needs-to-be-included-in-the-contract/) and [UK GDPR Article 28](https://www.legislation.gov.uk/eur/2016/679/article/28). They must be completed and reconciled with the commercial agreement; mandatory statutory duties and applicable transfer clauses take precedence over inconsistent terms.

## Schedule A — agreed processing instructions

| Item | Complete for this client |
| --- | --- |
| Service / subject matter | [Inbound receptionist, approved FAQs, verified customer lookup, permitted routine updates, appointment booking, human callback tracking; select actual features] |
| Purpose and operations | [Answer requests; collect minimum details; retrieve selected customer fields; execute authorised tools; retain agreed evidence; no unrelated use] |
| People | [Callers, customers, authorised representatives and relevant client staff] |
| Data | [Name, contact number, customer reference, agreed service fields, appointment details, necessary transcript/summary, verification and action records; list exact imported columns] |
| Audio / transcription | [What is processed in real time, what is retained, purpose, provider settings and notice. Current code requests full Retell storage for 30 days; do not substitute an untested no-recording promise.] |
| Duration | [Service dates; category-specific retention in Schedule D] |
| Client obligations/rights | Lawful purposes/bases and collection; accurate notices; minimised and lawfully supplied data; approved instructions and recipient authority; rights/complaints decisions; security of its users and source accounts; instructions, evidence and audit rights under this agreement |
| Prohibited pilot uses | No payment-card capture, voice biometric identification, special-category/criminal-offence workflows or consequential eligibility decisions without a separately agreed assessment and safeguards. No identifiable Client-data model training, advertising or cross-client knowledge reuse. |
| Human review | [Transfer/callback destination; verification fallback; review of uncertain writes/bookings; disputed records; rights/complaints escalation] |

## Schedule B — security measures and evidence

Attach a **dated, deployment-specific** security schedule. Mark each item implemented/verified, planned or not applicable; planned items are not promises already met.

- Company/line authorisation, named owner/operator access, least-privilege scopes and MFA policy.
- Caller verification limitations, readable/writable field allowlists, explicit confirmation and update/version controls.
- HTTPS and provider authentication; actual storage/backup encryption coverage and key management.
- Access logging, safe application logs, incident detection, vulnerability/dependency management and staff confidentiality.
- Tested backup/restore, recovery targets and retention/erasure evidence.
- Subprocessor due diligence, export controls and separation of fictional test data from production.

The reviewed source contains some access and credential protections. Full hosting encryption, backup operation and third-party contract performance have **not** been verified by this template.

## Schedule C — authorised recipients and transfers

Complete a row for every actual hosting, telephony, voice/model, messaging and other recipient. A CRM/calendar contracted directly by the Client may have a different contractual relationship; record it accurately rather than automatically calling every integration our subprocessor.

| Legal entity / service | Purpose and data | Locations including support/backups | Contract / authorisation | Transfer route and evidence | Retention/deletion |
| --- | --- | --- | --- | --- | --- |
| [Complete privately] | [Complete] | [Verify] | [Date/version] | [Assessment reference] | [Verify] |

Use the [data-flow inventory](data-flow-inventory.md) to find relevant services. Provider brand names without the actual entity, terms and locations do not complete this schedule.

## Schedule D — retention, exit and operational contacts

| Matter | Agreed instruction |
| --- | --- |
| Raw audio, transcripts, summaries, customer records, action logs | [Separate period/trigger and purpose for each; do not assume one period covers all] |
| Return/export | [Format, secure recipient, scope and time after request/termination] |
| Live-data deletion | [Deadline, responsible person and evidence; coordinate provider and source-system copies] |
| Backup expiry and restore | [Maximum expiry, restricted access and reapplication of erasure on restore] |
| Legal holds | [Authorisation, lawful reason, narrow scope, review/expiry and notice where permitted] |
| Rights requests / complaints | [Named contacts and secure route; assistance response target supporting Client deadlines] |
| Incident contacts | [Primary and backup contacts; out-of-hours route; notification target] |

**Client signatory:** [name, authority, date, signature].

**Supplier signatory:** [name, authority, date, signature].

Do not upload signed copies, personal addresses or contact lists to the public repository.
