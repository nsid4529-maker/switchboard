# Switchboard incident and privacy-complaint procedure

Draft operational procedure, **26 November 2026**. Owner: [privacy/security lead]. Deputy: [name]. Client emergency contacts: [private register]. It is not operational until contacts, access and cover have been assigned. Do not store private incident evidence or contacts in this public repository.

## Detection and first actions

Treat a suspected cross-company disclosure, stolen credential, unintended CRM update, exposed transcript, misdirected message or missing database as an incident. An ordinary failed booking is not automatically a personal-data breach; assess confidentiality, integrity and availability rather than relying on the app alert label.

1. Record discovery and awareness times in UTC, reporter, affected client/line, system and known facts. Assign an incident owner immediately. Keep assumptions separate from evidence.
2. Stop the affected processing proportionately. Disable the relevant tool/connection or route new calls to a previously tested human fallback. Preserve a safe service path. The AI pause control alone does not revoke database access or stop every background job.
3. Preserve minimal evidence in a restricted incident location: relevant timestamps, request IDs, deployed revision, access records and protected snapshots if necessary. Do not paste credentials, raw recordings or customer records into public issues or AI coding chats. Restrict rather than destroy evidence needed for investigation.
4. Revoke compromised sessions/credentials and review recipients/scopes. Coordinate credential replacement; avoid losing encryption keys needed for legitimate recovery. Preserve lawful records of actions taken.
5. Determine which controller(s) and people/data are affected, likely consequences, whether exposure continues, and containment effectiveness. A tenant-isolation problem may affect more than the initially reporting company.

## Notifications and deadlines

For client data, Switchboard as processor informs the affected controller **without undue delay**; it must not wait 72 hours or for a finished investigation. The controller decides regulatory/data-subject reporting with our assistance. For our own controller data, we make that decision. UK GDPR Article 33 sets the notifiable-controller-breach deadline at no later than 72 hours after awareness where feasible; Article 34 addresses high-risk notification to affected people. Record why any notification is or is not required, and reasons for delay. [UK GDPR Articles 33–34](https://www.legislation.gov.uk/eur/2016/679/chapter/IV/section/2)

The first client notice should contain known incident scope/time, data and people affected or provisional estimates, likely consequences, containment, open questions, incident contact and next update time. Send phased updates when needed. Use the agreed secure route and authorised contacts; do not expose one client's details to another. Only an authorised human sends client, regulator or public notifications.

## Recovery and closure

- Fix the underlying cause and test it with fictional data, including tenant separation and the original failure path.
- Restore only into an isolated environment first. Confirm integrity, required keys and access settings; reapply erasure/retention decisions before returning restored data to service.
- Reconcile uncertain calendar/CRM/SMS actions before retrying to avoid duplicates or inaccurate promises.
- Obtain operational sign-off before enabling affected live workflows. Confirm the phone fallback and normal route deliberately.
- Record impact, timeline, evidence, decisions, notifications, corrective actions, owners and deadlines. Review whether notices, DPIA, contracts or training need changes.

## Data-protection complaints are a separate workflow

Publish a clear complaint route. Log receipt, acknowledge within 30 days, investigate and keep the person informed, then explain the outcome without undue delay. A complaint can also contain a rights request or reveal an incident: open the relevant parallel workflow and track its own deadlines. Do not substitute the 30-day complaint acknowledgement for a subject-access response deadline. [ICO complaint handling](https://ico.org.uk/for-organisations/how-to-deal-with-data-protection-complaints/what-do-we-do-when-we-receive-a-complaint/)

## Synthetic tabletop checklist

**Scenario:** an owner reports seeing another fictional company's caller summary. Use synthetic company A/B, invented IDs and no real telephone/SMS account.

| Exercise step | Evidence required to pass |
| --- | --- |
| Triage | Named incident lead/deputy can be reached; initial record captures time and affected scope |
| Containment | Operator identifies the exact access/routing action; demo test confirms affected access blocked and safe fallback available |
| Preservation | Restricted evidence location and minimum evidence checklist are usable |
| Assessment | Team distinguishes processor notice from controller reporting; explains risk and uncertainty |
| Notification | Draft client update prepared with invented data, clearly marked TEST; no message actually sent |
| Recovery | Fictional backup restored and checked; erased records do not silently reappear; tenant tests pass |
| Closure | Corrective actions assigned, policy changes logged and release decision recorded |

**Status:** scenario prepared; no staffed incident exercise, live containment or external notification has been performed by creating this file. Record an exercise date, participants, timings, failures and remediation in the private register. Rerun after material architecture/provider changes.
