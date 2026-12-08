# Account access controls

This is an implementation review and deployment checklist, not an independent penetration test or a claim of GDPR compliance. It covers human workspace access; callers use a separate, call-bound customer verification flow.

## Optional mandatory authenticator enrollment

`src/access-policy.mjs` adds an explicit `REQUIRE_MFA=true` policy. The default remains off so local demonstrations and existing deployments are not silently changed. A configured authenticator is already required on later logins even when mandatory enrollment is off.

Required mode refuses to start without both:

- `ACCOUNT_ENCRYPTION_KEY`: exactly 64 hexadecimal characters, representing a 32-byte key.
- `ADMIN_PASSWORD`: a 16–256-character passphrase.

The flag accepts the strings `true` or `false`; missing or empty means off. Other values fail startup. Keep secrets in the deployment's secret configuration, outside source control. Replacing the encryption key without migrating stored authenticator secrets prevents those accounts from completing TOTP login; retain the configured key securely.

With required mode enabled, a correct password creates a restricted session for an unenrolled company owner or operator. That session can inspect Account security, begin enrollment, prove a code, and sign out. Private business APIs return HTTP 403 until enrollment succeeds. Authenticator setup supports Microsoft's standard six-digit TOTP mode and a manual setup key; it does not require scanning a QR code. Enrollment returns one-time recovery codes for the account holder to save.

## Server integration contract

```js
const accessPolicy = createAccessPolicy({env, mfa, subjectFor});
```

Create the policy once during application startup. After existing session authentication, and before any private API route is handled:

```js
const principal = principalFor(sessionToken(req));
if (path.startsWith('/api/')) accessPolicy.assertRequest(principal, req.method, path);
```

Use the URL's parsed pathname. Do not replace `principalFor` with a direct `accounts.session` lookup: `principalFor` rejects password-only sessions belonging to accounts that already have an authenticator. The enrollment policy adds a different check: an account may not remain unenrolled indefinitely.

Merge `accessPolicy.status(principal)` into authenticated login/status responses. It returns `mfaEnforced` and `enrollmentRequired`. When enrollment is required, the browser should open Account security and avoid loading lines, calls or customer data. Omit private operational details such as the operator webhook URL from that restricted status response. The server gate is the enforcement boundary; hiding navigation alone is insufficient.

The exact restricted-session allowlist is:

| Method | Path |
| --- | --- |
| GET | `/api/status` |
| POST | `/api/logout` |
| GET | `/api/account/security` |
| POST | `/api/account/security/setup` |
| POST | `/api/account/security/confirm` |

Public password login, MFA challenge completion and invitation redemption retain their existing validation before this gate. Signed provider webhooks and voice-tool endpoints use their own signature and call/customer authorization, not a human session or this enrollment allowlist. Never exempt private business endpoints merely because their path starts with `/api/account/security`.

After enrollment, the existing confirmation endpoint revokes that user's other sessions (or clears operator sessions), then issues a new session marked MFA-verified. Existing MFA challenges expire after five minutes; setup expires after ten minutes. Recovery codes and TOTP steps are single-use. Company and operator sessions expire after twelve hours.

## Actual access model and evidence

| Area | Current boundary | Evidence |
| --- | --- | --- |
| Mandatory enrollment | Opt-in gate applies equally to company owners and the operator; exact route/method allowlist | `tests/access-policy.test.mjs`: deployment validation, private-route denial and enrollment tests |
| Company ownership | An owner sees lines whose stored `companyId` matches the session; another company's or legacy unowned line returns 404 | `Accounts.requireLine` / `visibleLines`; ownership test in `tests/access-policy.test.mjs` |
| Private API isolation | Server applies ownership checks to line paths, line query parameters and job ownership; company-wide call/job reads require a selected line | `tests/onboarding.test.mjs`: “company authentication scopes every line resource, job, call and administrative action” |
| Operator privilege | `role:admin` deliberately has access to all company and legacy lines and can issue/reset owner invitations | `Accounts.canAccess`; operator assertions in the ownership test |
| Invitations and passwords | Invitations are hashed, expire and are single-use; passwords use scrypt; password reset revokes company sessions | `tests/accounts.test.mjs`: invitation, concurrent redemption and password-reset race tests |
| Authenticator storage | AES-256-GCM with subject-bound additional data; recovery codes and challenge tokens are hashed | `tests/mfa.test.mjs`: encrypted session-bound enrollment and replay tests |
| Calendar scope | Calendar connections derive from the authenticated company or an authorized line; revoked OAuth sessions cannot finish | `tests/onboarding.test.mjs`: OAuth scope and revoked-flow test |
| Voice caller access | Human workspace MFA does not authorize callers; records require separate caller verification and approved writable fields | `tests/connections.test.mjs`: verified reads, scoped write tokens, expiry and revocation tests |
| Alert/callback scope | Access is through an authorized line; the underlying ledgers also scope queries by line | `tests/controls.test.mjs`, `tests/failure-alerts.test.mjs`, `tests/workspace.test.mjs` |

This change adds five policy tests and runs them with the three existing authenticator tests and four account tests: all twelve pass. The other suites above are existing review evidence, not a claim that this isolated task reran every HTTP or provider test. The parent integration must test that a password-authenticated, unenrolled account receives 403 from real business endpoints, can enroll and sign out, and receives access only after confirmation. An already-enrolled account must still complete its second-factor challenge.

## Remaining limits and operational decisions

- Each company currently has one owner account. There are no staff, read-only, billing-only or department roles. Do not share the owner login to imitate those roles.
- The operator is a broad privileged account, not a restricted support role. MFA reduces account takeover risk but does not limit what an authenticated operator can read. Restrict who receives that account; add individual support identities and audited, time-limited access before multiple people administer production customers.
- Signing out revokes the current session. `Accounts.revokeUser(userId)` supports revoking all company sessions internally and is already used by enrollment. There is no dedicated account-suspension/offboarding UI. A future owner “sign out all sessions” endpoint should recheck the password, revoke by the session's own user ID, and require fresh login. An operator offboarding endpoint additionally needs an explicit target company, permission check and audit record; merely deleting browser cookies is insufficient.
- MFA recovery codes do not reset the password. There is no automated authenticator-removal endpoint in this change. Establish a verified recovery procedure before relying on operator-assisted account recovery.
- Business APIs remain protected by both authentication and company authorization. The policy helper assumes it receives the server's authenticated principal, never a JSON body supplied by a client.
- Workspace MFA is separate from encryption of customer datasets, infrastructure access, data retention, provider permissions and contracts. Those require their own review.

No live secret, deployment setting or customer account was changed by this implementation.
