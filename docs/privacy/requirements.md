# Switchboard: UK GDPR readiness requirements

Research and source-code review: **26 November 2026**. Scope: a first UK small-business receptionist pilot handling ordinary customer enquiries, approved record changes and appointments. This is a readiness assessment, not a compliance certificate or a conclusion that the hosted service is ready for real customer data. New technical work must be checked against the deployed build before this checklist is signed off.

## What is required from us

Switchboard will usually be the **processor** for a client's caller/customer information: the client decides why it is used and instructs us to answer calls and complete agreed work. Switchboard is normally a **controller** for its own company-user administration, sales enquiries and business operations. These roles depend on actual decisions, not what the contract calls us. Reusing identifiable client conversations for our own model training, advertising or unrelated product development could create additional controller responsibilities and is not part of this pilot. [ICO: roles](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/controllers-and-processors/controllers-and-processors/what-are-controllers-and-processors/)

The Data (Use and Access) Act 2025 amends rather than replaces UK GDPR, the DPA 2018 and PECR. The ICO reports that its data-protection provisions are now in force. Use current guidance rather than a pre-2025 template. [ICO: DUAA changes](https://ico.org.uk/about-the-ico/what-we-do/legislation-we-cover/data-use-and-access-act-2025/the-data-use-and-access-act-2025-what-does-it-mean-for-organisations/)

| Requirement | Switchboard action and evidence | Owner / gate |
| --- | --- | --- |
| Identify the legal parties | The business is **not formed**. Choose the actual contracting person/entity and its address; a sole trader is possible but has not been selected. Do not sign as an invented limited company. Publish a real privacy contact. | Founder; before real contracts/data |
| Client processing agreement | Complete the [DPA draft](client-processing-agreement.md), including purposes, data, duration, instructions, subprocessors and security schedule. Obtain client agreement. | Founder + client; before client processing |
| Vendor contracts and data flows | Complete [the inventory](data-flow-inventory.md): legal entities, processing/support locations, retention, security evidence, contracts and approved onward processors. Account credentials alone do not establish these terms. | Founder; before enabling each provider |
| Lawful basis and transparency | Client selects and records its basis for each caller purpose; Switchboard does the same for its own controller activities. Supply the client with accurate technical facts and a caller notice. | Client + founder; before collection |
| Minimise information | Limit imported columns, spoken details, prompts, SMS and calendar descriptions. Keep private customer facts out of reusable caller-facing brain knowledge. | Product + client; before import/activation |
| Retention and deletion | Agree purpose-based periods for each data class and prove expiry, targeted erasure, provider follow-up and backup expiry. | Client + engineering; before real-data pilot |
| Security and access | Verify tenant separation, owner/operator permissions, MFA, secrets, hosting storage and backups; test loss/recovery and incident handling. | Engineering + founder; before real-data pilot |
| Rights and complaints | Staff must recognise access, correction, erasure, objection and complaint requests; route them to an accountable human with a deadline log. | Founder + client; before launch |
| Risk assessment | Record DPIA screening for the actual client, data and automation; complete a DPIA before likely high-risk processing. | Client as controller; Switchboard assists |
| Accountability | Maintain processing records, vendor review evidence, access approvals, retention decisions, training and incident records. | Founder; ongoing |

A processor contract must contain the Article 28 terms; clients also need sufficient assurance that we can perform them. A signed template does not substitute for the controls. [ICO: contracts](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/accountability-and-governance/guide-to-accountability-and-governance/contracts/)

## Decisions before a real pilot

1. **Legal identity and contact:** the contracting individual or company, service address, privacy mailbox, responsible person and cover when unavailable. Forming a limited company is not itself a GDPR requirement; identifying the actual accountable party is necessary.
2. **Client and scope:** select one business and ordinary enquiry/booking tasks. Keep council, healthcare, children-focused services, benefits, financial eligibility and other consequential decisions out of this initial scope. This is our recommended launch boundary, not a claim that those sectors can never use AI.
3. **Recording decision:** current source requests Retell `data_storage_setting: 'everything'` with 30-day provider retention. A no-audio-recording policy is **proposed only**; it has not been approved or applied to existing live agents. Even without retained audio, real-time audio processing, transcripts, summaries and customer records remain personal-data processing. Verify exactly what each provider retains before changing the caller disclosure.
4. **Retention:** client-approved periods and reasons, support for holds where legally justified, provider deletion procedures and backup expiry. There is no universal GDPR requirement to retain every record for 30 days, or six years. [ICO: storage limitation](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/data-protection-principles/a-guide-to-the-data-protection-principles/storage-limitation/)
5. **Fallback:** a usable human route for identity failures, disputed records, unexpected sensitive details and rights requests. Permission to receive a verification text is not blanket consent to every later use of the call.

## Lawful basis and caller information

An appointment requested by an individual may involve processing necessary for a contract or pre-contract steps. That does not automatically justify retaining full audio for training or monitoring. A business-contact account is not automatically covered by a contract with the individual employee. Assess each purpose; where ordinary legitimate interests is selected, document purpose, necessity and balancing. Consent is one possible basis, not a universal requirement or shortcut. [ICO: lawful basis](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/lawful-basis/a-guide-to-lawful-basis/)

The client's notice should identify the controller, explain AI involvement and any recording/transcription, purposes/bases, recipients, transfers, retention, rights and contact/complaint routes. Give a short disclosure at the start and an accessible full notice; a generic “calls may be recorded” line is insufficient for all of that information. The draft greeting must match actual settings. Imported customer files also require the client to consider the information duties for data obtained indirectly. [ICO: right to be informed](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/individual-rights/the-right-to-be-informed/what-privacy-information-should-we-provide/)

Keep service confirmations separate from promotional messages. Adding marketing creates a separate PECR assessment; do not treat an agreed booking or one summary-text opt-in as permission for marketing. [ICO: electronic mail marketing](https://ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/guide-to-pecr/electronic-and-telephone-marketing/electronic-mail-marketing/)

## Rights, complaints and incidents

For client-controlled records, promptly forward requests and assist the client with a scoped search/export/correction/deletion. Do not let the voice agent decide exemptions or disclose a whole account based on caller ID. Check identity proportionately, protect other people's information and use a secure delivery method. For our controller records, we own the response. Subject-access responses are normally due within one month, with limited extension/clarification rules; log and assess those rather than assuming every request resets the clock. [ICO: responding to access requests](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/individual-rights/right-of-access/what-should-we-consider-when-responding-to-a-request/)

**A data-protection complaints process is now required.** Provide a clear route, acknowledge within 30 days, investigate appropriately, keep the complainant informed and communicate the outcome without undue delay. This is separate from a one-month access-request deadline and from the security-incident process. [ICO: current complaints requirements](https://ico.org.uk/about-the-ico/media-centre/news-and-blogs/2026/06/new-data-protection-complaints-law-now-in-force/)

As processor, notify the affected client of a personal-data breach **without undue delay**. The controller assesses ICO reporting: a notifiable breach must be reported without undue delay and, where feasible, within 72 hours of awareness; high-risk breaches also require notification to affected people without undue delay. As controller for our own records, Switchboard performs that assessment itself. Record all breaches, including reasons for not reporting; do not wait for a complete investigation before the initial notification. [ICO: personal-data breaches](https://ico.org.uk/for-organisations/report-a-breach/personal-data-breach/personal-data-breaches-a-guide/)

## Transfer and risk decisions

A UK phone number or UK server does not prove UK-only processing. Confirm voice/model/SMS support access and downstream recipients. For a restricted transfer, identify the appropriate route, such as applicable UK adequacy coverage or safeguards using the IDTA/UK Addendum, with the required data-protection test/transfer-risk assessment. Obtain client authorisation for subprocessors and flow down equivalent obligations. Do not assume a provider's US certification or an EU-only clause automatically covers our UK transfer. [ICO: transfers](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/international-transfers/)

DPIA screening must address recording, AI errors, misidentification, excess disclosure, unauthorised updates, vulnerable callers and scale. AI combined with another high-risk criterion can require a DPIA; large-scale or likely-high-risk processing can do so independently. If high residual risk cannot be reduced, the controller must assess prior ICO consultation before starting. [ICO: DPIA triggers](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/accountability-and-governance/data-protection-impact-assessments-dpias/when-do-we-need-to-do-a-dpia/)

Health information can appear unexpectedly in HVAC accessibility or vulnerability notes. Article 6 alone is not sufficient for special-category processing: an applicable Article 9 condition is also needed, with DPA conditions where relevant. Avoid collecting it in the pilot, minimise accidental disclosures and use a human handling procedure. Criminal-offence information requires a separate Article 10 assessment. [ICO: special-category data](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/lawful-basis/a-guide-to-lawful-basis/special-category-data/)

## What is not automatically required

- **ICO fee:** run the [official assessment](https://ico.org.uk/for-organisations/data-protection-fee/data-protection-fee-self-assessment/) for the actual entity and controller activities; pay if required. Being small or a sole trader does not automatically exempt us. Payment is not compliance approval.
- **DPO:** assess the statutory criteria; a small ordinary enquiry pilot does not automatically require a formal DPO. Large-scale systematic monitoring or large-scale sensitive-data core activities can change that. Name a responsible privacy lead regardless, and record the assessment. [ICO: DPO criteria](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/accountability-and-governance/guide-to-accountability-and-governance/data-protection-officers/)
- **Processing records:** do not assume fewer than 250 staff means no records. Regular customer-call processing is not occasional; maintain controller and processor records appropriate to our roles. [ICO: documentation](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/accountability-and-governance/guide-to-accountability-and-governance/documentation/)
- **SOC 2 / ISO certification:** not general prerequisites to run this UK pilot. They may become buyer requirements. Do not display badges we have not earned.
- **EEA expansion:** separately assess EU GDPR territorial scope, representative obligations where applicable, transfers and local telecom/recording rules before targeting EEA clients; UK readiness is not a universal international approval.

## Ready-to-complete templates

Use [notices and rights](notices-and-rights.md) for the caller disclosure, full client notice, Switchboard account notice, request/complaint register and pilot DPIA screening. The alternatives must match actual recording settings; none is approved for publication while identity/contact/basis/retention placeholders remain.

## Release evidence folder

Before approval, retain privately: completed DPA and schedules; vendor DPAs and transfer evidence; actual deployed configuration/version; retention/deletion test; backup restore report; access/tenant/MFA test; caller notice and lawful-basis record; DPIA screening; rights/complaints tabletop; [incident contacts and exercise](incident-response.md); founder/client sign-off. Keep legal identities, customer data, signed contracts, credentials and sensitive security evidence out of this public repository. This repository holds templates and non-sensitive implementation documentation only.
