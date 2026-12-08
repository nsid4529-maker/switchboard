import { AppError } from './validation.mjs';

const enrollmentRoutes = new Set([
  'GET /api/status',
  'POST /api/logout',
  'GET /api/account/security',
  'POST /api/account/security/setup',
  'POST /api/account/security/confirm',
]);

// This gate follows session authentication; it never replaces tenant authorization.
export function createAccessPolicy({env = {}, mfa, subjectFor}) {
  const flag = env.REQUIRE_MFA;
  if (flag !== undefined && !['', 'true', 'false'].includes(flag))
    throw new Error('REQUIRE_MFA must be true or false.');
  const required = flag === 'true';
  if (required && (typeof env.ACCOUNT_ENCRYPTION_KEY !== 'string' || !/^[a-f0-9]{64}$/i.test(env.ACCOUNT_ENCRYPTION_KEY)))
    throw new Error('REQUIRE_MFA requires ACCOUNT_ENCRYPTION_KEY to contain 64 hexadecimal characters.');
  if (required && (typeof env.ADMIN_PASSWORD !== 'string' || env.ADMIN_PASSWORD.length < 16 || env.ADMIN_PASSWORD.length > 256))
    throw new Error('REQUIRE_MFA requires ADMIN_PASSWORD to contain 16–256 characters.');

  function status(principal) {
    const subject = principal && ['admin', 'company'].includes(principal.role) ? subjectFor(principal) : null;
    return {mfaEnforced:required, enrollmentRequired:Boolean(required && subject && !mfa.status(subject).enabled)};
  }
  function assertRequest(principal, method, path) {
    if (!required) return;
    if (!principal || !['admin', 'company'].includes(principal.role) || !subjectFor(principal))
      throw new AppError(401, 'Sign in to manage your company.');
    if (status(principal).enrollmentRequired && !enrollmentRoutes.has(`${method} ${path}`))
      throw new AppError(403, 'Set up Microsoft Authenticator in Account security before accessing company data.');
  }
  return Object.freeze({required, status, assertRequest});
}
