# Caller-requested emails

Each company connects its own sending mailbox in **Requested emails**. Email permission and encrypted refresh tokens are separate from Calendar. Google uses `gmail.send`; Microsoft uses delegated `Mail.Send` with offline access. Neither connector reads the inbox. Codex's Gmail connection for reviewing outreach is a separate connection and does not authorise the running Switchboard server.

Register these return URLs on the existing Google/Microsoft OAuth apps, replacing the host:

- Google: `https://YOUR_HOST/api/email/oauth/callback`
- Microsoft: `https://YOUR_HOST/api/email/oauth/microsoft/callback`

Enable Gmail API for Google, configure consent/test users as appropriate, and approve sending access with the company's intended mailbox. Existing `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `MICROSOFT_CLIENT_ID` and `MICROSOFT_CLIENT_SECRET` settings are reused. Company connections are private to that company; legacy operator lines share the legacy mailbox. Disconnect affects all lines using that company's same provider. It stops queued sends; messages already accepted by a provider cannot be recalled here.

## Call flow

1. Owner chooses Off, Demo previews or Send requested emails, and optionally supplies approved public information text.
2. Save settings, connect a mailbox for live mode, then prepare and activate the revised telephone agent.
3. Caller requests a summary, confirmed appointment details or approved information. The agent reads the address back and obtains explicit permission for that message type.
4. Signed `request_email` records one request for the ongoing incoming phone call. The model cannot supply arbitrary email content, attachments, extra recipients or sender accounts.
5. After analysed-call webhook delivery, Switchboard renders the message from approved text, restricted summary fields or the confirmed booking ledger. Unconfirmed bookings do not produce confirmation emails.
6. The durable outbox attempts sending once. Duplicate webhooks do not resend. An uncertain response or interrupted send requires manual mailbox review; there is no blind retry. Mailbox replacement invalidates queued requests.

The email log distinguishes requested, pending, simulated, accepted, failed, unknown, skipped and cancelled. **Accepted is not evidence of inbox delivery.** Demo mode generates a local preview without contacting a mail provider. Browser voice tests omit email actions. There are limits of 30 requests per line/hour and three per recipient/hour.

Requests waiting for call analysis expire after 30 minutes from the original request, including after a server restart. The worker marks them failed without sending; late analysis cannot revive them. This allows the configured ten-minute maximum call plus analysis time. Once analysis is available, the existing 15-minute deadline after call end still applies. Failed, skipped and uncertain messages appear in the owning line's failure alerts when its controls are refreshed, including requests whose call webhook never arrived. Alerts do not contain the email address or message body. Provider acceptance is a successful submission observation, not inbox delivery. These dashboard alerts do not send an external notification.

## Validation and limits

Automated tests cover signed HTTP request → analysed webhook → one simulated outbox item, company isolation, replayed/revoked/cross-purpose OAuth, token isolation, mailbox replacement, cancellation, malformed recipients, stale settings, uncertain sends and provider payloads. Privacy tests include linked email copies. These tests do not establish live Gmail or Microsoft delivery.

Local retention can delete eligible call-linked email records. External sent items, recipient copies and orphan requests without a call webhook require separate review. No inbox-reading, reply-processing, attachments, bulk outreach, invoice generation or emergency dispatch is implemented by this feature. Sensitive customer-record exports are intentionally not email message types.

Provider references: [Gmail sending](https://developers.google.com/workspace/gmail/api/guides/sending), [Microsoft sendMail](https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0).
