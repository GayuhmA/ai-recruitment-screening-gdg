import jwt from 'jsonwebtoken';
import { randomBytes } from 'node:crypto';

const ISSUER = 'ai-recruitment-api';
export const TOKEN_TTL_SECONDS = 8 * 60 * 60; // keep in step with the web app's session maxAge

function jwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error('JWT_SECRET must be set to at least 32 characters');
  }
  return secret;
}

/** Fail at boot, not on the first login, when the secret is missing. */
export function assertAuthConfig(): void {
  jwtSecret();
}

export function signAccessToken(userId: string): string {
  return jwt.sign({}, jwtSecret(), {
    algorithm: 'HS256',
    subject: userId,
    issuer: ISSUER,
    audience: ISSUER,
    expiresIn: TOKEN_TTL_SECONDS,
  });
}

/** The user id of a valid, unexpired token signed by this server; otherwise null. */
export function verifyAccessToken(token: string): string | null {
  try {
    const payload = jwt.verify(token, jwtSecret(), {
      algorithms: ['HS256'],
      issuer: ISSUER,
      audience: ISSUER,
    });
    return typeof payload === 'object' && typeof payload.sub === 'string'
      ? payload.sub
      : null;
  } catch {
    return null;
  }
}

export function randomPassword(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Checks a Google ID token with Google and returns its verified email.
 * Null when Google sign-in is not configured or the token is not valid for this app.
 */
export async function verifyGoogleIdToken(
  idToken: string,
): Promise<{ email: string; name: string } | null> {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId) return null;

  const res = await fetch(
    `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`,
    { signal: AbortSignal.timeout(5000) },
  );
  if (!res.ok) return null;

  const claims = (await res.json()) as Record<string, string | undefined>;
  const issuerOk =
    claims.iss === 'accounts.google.com' ||
    claims.iss === 'https://accounts.google.com';
  if (
    claims.aud !== clientId ||
    !issuerOk ||
    claims.email_verified !== 'true' ||
    !claims.email ||
    Number(claims.exp) * 1000 < Date.now()
  ) {
    return null;
  }
  return { email: claims.email.toLowerCase(), name: claims.name || claims.email };
}
