import { randomBytes } from 'node:crypto';
import { argon2id, hash, needsRehash, verify } from 'argon2';

// argon2id with OWASP's minimum: 19 MiB memory, 2 passes, 1 lane. About
// 20 ms per hash, and small enough for the 512 MB host.
const OPTIONS = { type: argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  /** False for a wrong password or a malformed stored hash. */
  verify(storedHash: string, password: string): Promise<boolean>;
  /** True when the stored hash used weaker parameters than OPTIONS. */
  needsRehash(storedHash: string): boolean;
  /**
   * Does the same work as verify against a hash no password matches. Login
   * calls it for an unknown email, so the response takes as long as a wrong
   * password and doesn't reveal whether the email exists.
   */
  verifyDummy(password: string): Promise<void>;
  /** Computes the dummy hash up front, so the first unknown-email login isn't slower. */
  warmUp(): Promise<void>;
}

export function createPasswordHasher(): PasswordHasher {
  let dummyHash: Promise<string> | undefined;
  const getDummyHash = () => {
    dummyHash ??= hash(randomBytes(32).toString('base64url'), OPTIONS);
    return dummyHash;
  };

  return {
    hash: (password) => hash(password, OPTIONS),
    async verify(storedHash, password) {
      try {
        return await verify(storedHash, password);
      } catch {
        return false;
      }
    },
    needsRehash: (storedHash) => needsRehash(storedHash, OPTIONS),
    async verifyDummy(password) {
      await verify(await getDummyHash(), password).catch(() => false);
    },
    async warmUp() {
      await getDummyHash();
    },
  };
}
