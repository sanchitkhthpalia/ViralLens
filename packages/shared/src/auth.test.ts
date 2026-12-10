import { describe, expect, it } from 'vitest';
import { loginRequestSchema, signupRequestSchema, tooManyAttemptsMessage } from './auth';

describe('signupRequestSchema', () => {
  it('trims and lowercases the email', () => {
    const parsed = signupRequestSchema.parse({
      email: '  Ada@Example.COM ',
      password: 'correct horse',
    });
    expect(parsed.email).toBe('ada@example.com');
  });

  it('rejects a bad email, a short password and an oversized one', () => {
    expect(
      signupRequestSchema.safeParse({ email: 'nope', password: 'long enough pw' }).success,
    ).toBe(false);
    expect(signupRequestSchema.safeParse({ email: 'a@b.co', password: 'short' }).success).toBe(
      false,
    );
    expect(
      signupRequestSchema.safeParse({ email: 'a@b.co', password: 'x'.repeat(201) }).success,
    ).toBe(false);
  });

  it('rejects unexpected types', () => {
    expect(signupRequestSchema.safeParse({ email: ['a@b.co'], password: 1234567890 }).success).toBe(
      false,
    );
  });
});

describe('loginRequestSchema', () => {
  it('accepts any non-empty email string, so it gives no hint about format', () => {
    expect(loginRequestSchema.safeParse({ email: 'not-an-email', password: 'x' }).success).toBe(
      true,
    );
    expect(loginRequestSchema.safeParse({ email: '', password: 'x' }).success).toBe(false);
  });
});

describe('tooManyAttemptsMessage', () => {
  it('rounds up to whole minutes', () => {
    expect(tooManyAttemptsMessage(30)).toMatch(/wait 1 minute and/);
    expect(tooManyAttemptsMessage(61)).toMatch(/wait 2 minutes and/);
  });
});
