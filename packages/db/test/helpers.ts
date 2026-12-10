import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Db } from '../src/db';
import { insertUser } from '../src/repositories/users';

export interface TestUser {
  id: string;
  email: string;
}

/** Signs up a fresh user through withUser, as the app does. */
export async function createTestUser(db: Db): Promise<TestUser> {
  const id = randomUUID();
  const email = `${id}@example.test`;
  await db.withUser(id, (tx) => insertUser(tx, { email, passwordHash: 'test-hash' }));
  return { id, email };
}

export function newTokenHash(): Buffer {
  return createHash('sha256').update(randomBytes(32)).digest();
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
