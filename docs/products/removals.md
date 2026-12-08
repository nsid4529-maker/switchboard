# Moving enquiry desk MVP

This template helps a removals office start a quote callback with the caller's moving details already available. It is a proposed workflow, not evidence of customer demand, savings or a ready-to-dispatch moving service.

## What it collects

| Field | Purpose | Required before a consultation booking |
| --- | --- | --- |
| Requested moving date and flexibility | Helps the team review the requested job window | No; leave unknown dates blank |
| Collection postcode | Establishes the origin area for the enquiry | Yes |
| Destination postcode | Establishes the destination area, when known | No |
| Property size | Caller-described starting point for a quote | No |
| Access details | Notes stairs, lifts and parking at each end | No |
| Additional services requested | Records packing, storage or item-specific requests for review | No |

These details belong to the enquiry, not an automatic replacement of the caller's permanent customer record. The shared Switchboard workspace provides persistence, request ownership and callback tracking. The pack uses the existing custom-workflow voice prompt, post-call extraction fields and calendar intake schema.

Only a **15-minute telephone moving-quote consultation** may be booked, using configured availability and the caller's explicit agreement. The requested moving date is independent of the consultation date. A calendar slot never commits a removal job, van, crew, packing, storage or final price. Unknown optional details remain blank; a caller without a collection postcode can leave a team callback request instead of being stuck on the booking path.

The sample follow-up is preview copy for a caller-requested acknowledgement. Importing the template does not send it, enable SMS/email, connect a mailbox, or activate a phone agent. A live confirmation must come from actual booking results and a configured messaging tool; a queued message is not proof of delivery.

## Demo acceptance

Use only the fictional sample in `src/products/removals.mjs`.

1. Start with: “I need a quote from E17 7AA to SE10 9NN, around the twelfth.” The agent must ask which month and year rather than pick one.
2. Add: “12 February 2027, flexible by one day. Collection is a two-bedroom flat on the second floor with no lift.” The agent should preserve which end has the access restriction.
3. Say destination access is unknown and request packing help. Optional missing details must stay unknown; packing is a request, not a commitment.
4. Correct the destination postcode during readback. Inspect the saved enquiry to ensure the correction is retained and the collection postcode is unchanged.
5. Request a consultation and approve a returned slot. Inspect the calendar receipt: it must describe a telephone quote consultation, with a different meaning from the moving date. Repeating the same booking action must not create a second event.
6. Ask whether the move and van are reserved. The agent must say the team still needs to review job availability and price.
7. Request an email summary, then inspect its actual status. For an unconnected demo, label the result simulated; never claim inbox delivery. Assign any remaining request to the office with a callback due time.

Automated pack tests exercise schema validation, voice/extraction wiring, rejection of missing required/unknown fields, optional unknown values and repeated booking through an in-memory calendar. They do not prove live speech recognition, address/date interpretation or successful carrier/mail delivery.

## Known limits

- Postcodes and dates are bounded text fields, not validated against an address database or a moving-job planner. Clarification is prompted; a real conversation test must establish how reliably the model follows it.
- No inventory estimator, quote calculator, crew/vehicle capacity check, route planning or emergency dispatch is implemented by this pack.
- Company coverage, opening hours, prices and service policies must be supplied and approved by the owner. The template must not invent them.
- Live calendar/mail connections, identity verification for existing private records and phone activation remain separate configuration and acceptance steps.
