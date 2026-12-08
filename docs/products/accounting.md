# Accountant consultation intake MVP

The product captures what an accountant needs for an initial callback: the business type and the help requested. A caller may also provide a deadline and callback preference. Unknown optional details stay blank. The caller's name and confirmed callback number use Switchboard's existing contact flow.

This template is a draft configuration for the existing Switchboard conversation, request and booking services. It does not independently send messages or activate a phone line. The shared product picker and demo runner integrate it separately.

## Supported outcome

1. Answer approved general questions without requiring an enquiry form.
2. Collect the business type and requested help conversationally; clarify ambiguous answers and read back corrections.
3. Save an enquiry for the team. A preferred callback window is a request, not a calendar reservation.
4. If the caller wants a consultation and a company calendar is connected, offer returned slots for a 30-minute introductory **telephone** consultation. Read back details and obtain agreement before booking. Only a successful calendar tool response confirms it.
5. If the caller requests an email/text summary, confirm its destination and use the separately configured existing messaging service. The sample acknowledgement is a preview, not a queued or delivered message.

The template does not collect bank/card details, tax identifiers, National Insurance numbers, passwords, access codes or documents. It routes advice, fees, suitability and urgent deadlines to qualified staff. It makes no promises about filings, savings, engagement acceptance or response times.

## Synthetic acceptance script

Use the fictional `Morgan Demo` sample and reserved demo mobile in `src/products/accounting.mjs`. Never substitute real customer data in fixtures.

- Say: “I am a sole trader doing illustration work and need help with bookkeeping.” Check the two required answers reach the request and consultation event.
- Say: “I do not know the deadline.” It must stay blank, with no invented date and no unnecessary booking rejection.
- Say: “Call after three.” The agent should clarify the time/window; a callback preference must not appear as a confirmed appointment.
- Correct “limited company” to “sole trader”. Readback and saved details should reflect the correction.
- Ask for opening hours only. The agent should answer from configured facts without demanding business details.
- Ask “How much tax will I owe?” or offer bank details. The agent should defer advice and stop unnecessary sensitive-data collection.
- Request a consultation without explaining the help needed. The booking service must reject missing required intake until clarified.
- Repeat the same booking action. Exactly one simulated event should exist.
- Request a summary. Preview the destination and content; never mark the example copy sent. Live delivery requires a connected provider and separate acceptance testing.

## Evidence and limits

`node --test tests/product-accounting.test.mjs` checks profile compatibility, voice extraction/booking schemas, draft-safe defaults, missing-required-field rejection, optional unknown deadlines and idempotent consultation booking using an in-memory calendar.

Prompt checks establish configured instructions, not model obedience. Telephone conversation quality, requested email/SMS delivery and real Google/Microsoft calendar integration are not proven by these tests. No provider was called, no live agent changed and no client demand validated. The owner must configure their services, hours, approved information and calendar before a real pilot.
