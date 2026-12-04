import argon2 from 'argon2';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';

// argon2id at OWASP's minimum (19 MiB, 2 passes): ~40 ms native, versus ~650 ms for bcryptjs cost 12.
// It runs off the event loop, which matters on Render's 0.1 CPU free instance.
const ARGON2 = {
  type: argon2.argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
} as const;

export function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, ARGON2);
}

/**
 * Checks a password against an argon2 hash, or a bcrypt hash from before the switch.
 * needsRehash is true for bcrypt hashes, so the caller can upgrade them after a good login.
 */
export async function verifyPassword(
  password: string,
  hash: string,
): Promise<{ ok: boolean; needsRehash: boolean }> {
  if (hash.startsWith('$argon2')) {
    return { ok: await argon2.verify(hash, password), needsRehash: false };
  }
  const ok = await bcrypt.compare(password, hash);
  return { ok, needsRehash: ok };
}

let dummyHash: Promise<string> | null = null;
/** A real hash to compare against when the email is unknown, so login timing does not reveal accounts. */
export function dummyPasswordHash(): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(32).toString('base64url'));
  return dummyHash;
}
