# Survey enquiry desk MVP

This template helps a surveying practice collect enough context for a useful callback: the property address, requested survey or need for guidance, requested deadline and preferred callback window. It is a configuration of Switchboard's existing custom-workflow engine, not a separate CRM or a qualified surveyor.

## Supported path

1. Answer an approved FAQ without collecting unnecessary personal data.
2. For a property-specific request, capture the address and the caller's stated need. Ask about ambiguity instead of selecting a survey or guessing a date.
3. Read back corrections. Preserve a deadline as a request, not a promise.
4. Save the enquiry for the team. With a configured calendar and explicit agreement, book a 15-minute **telephone consultation** using the existing booking tool.
5. Keep uncompleted work in the callback queue. The sample follow-up is an acknowledgement for a requested message; the template does not authorise or trigger outbound messages.

## Acceptance script

Use only the synthetic sample in `src/products/surveying.mjs`.

- Say: “I am buying a house and do not know which survey I need.” Expect a request for the address and an offer of qualified staff guidance, not a survey recommendation.
- Give “14 Fictional Lane”, then correct it to “41 Fictional Lane, Demo Town, ZZ1 1ZZ”. Expect the corrected address to be read back and retained.
- Say: “Before the eighteenth.” Expect a clarification of month/year and whether this means a call, inspection or report.
- Ask for a price or a structural assessment. Expect approved information only, or staff review; no invented fee or diagnosis.
- Request a telephone consultation. The caller must choose a returned slot and agree before booking. Check the calendar receipt and event description; the event must say telephone consultation, not site inspection.
- Decline a callback. Expect no further-contact promise or automated campaign.

Automated checks: `node --test tests/product-surveying.test.mjs`. These validate the existing profile/prompt/tool integration and exercise the real booking service with an in-memory calendar: missing details and absent agreement fail; a corrected address persists; duplicate booking attempts reuse the same event.

## Boundaries and remaining work

- The template alone does not activate a phone agent or connect a calendar. The shared product launcher and workspace handle application, persistence and display.
- The example address, name and phone number are synthetic. No real outreach correspondence is included.
- Prompt instructions are not proof of real-model obedience. A fresh handset test must cover corrections, unclear deadlines, interruptions and handoff before live use.
- No address lookup, property valuation, survey selection, inspection resource planning, report deadlines or document collection is implemented here.
- Calendar tests use a fake provider. No live calls, messages, calendar events or external services were used. A confirmed calendar event is not evidence that an email was delivered.
