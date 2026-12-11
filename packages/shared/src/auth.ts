import { z } from 'zod';

export const PASSWORD_MIN_LENGTH = 10;
// argon2 accepts any length. The cap keeps a huge body from becoming a slow hash.
export const PASSWORD_MAX_LENGTH = 200;

export const signupRequestSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email().max(320)),
  password: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH),
});
export type SignupRequest = z.infer<typeof signupRequestSchema>;

// Login only checks shape and size. Any rule beyond that would hint at which
// part of the credentials was wrong.
export const loginRequestSchema = z.object({
  email: z.string().trim().toLowerCase().min(1).max(320),
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

/** Deleting an account asks for the password again. */
export const deleteAccountRequestSchema = z
  .object({ password: z.string().min(1).max(PASSWORD_MAX_LENGTH) })
  .strict();
export type DeleteAccountRequest = z.infer<typeof deleteAccountRequestSchema>;

export interface AuthUser {
  id: string;
  email: string;
}

export interface MeResponse {
  user: AuthUser;
}

export interface MessageResponse {
  message: string;
}

export interface ErrorResponse {
  /** A message the UI can show as-is. */
  error: string;
  /** Present when the UI may want to react to a specific case. */
  code?: string;
  /** For limits: when they reset (ISO 8601), so the UI can show it in local time. */
  resetAt?: string;
}

/** Messages the web app shows as they are. */
export const AUTH_MESSAGES = {
  signupAccepted:
    "Thanks. If that email wasn't already registered, your account is ready. Log in to continue.",
  signupInvalid: `Enter a valid email and a password of at least ${PASSWORD_MIN_LENGTH} characters.`,
  loginFailed: "That email and password don't match an account.",
  loginInvalid: 'Enter your email and password.',
  notLoggedIn: 'Please log in to continue.',
  crossOrigin: "This request didn't come from the DocChat app, so it was blocked.",
  accountDeletionNeedsPassword: 'Enter your password to delete your account.',
  accountDeletionWrongPassword: "That password isn't right, so your account was not deleted.",
} as const;

/** "Too many attempts" message with a reset time the user can act on. */
export function tooManyAttemptsMessage(retryAfterSeconds: number): string {
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return `Too many attempts. Please wait ${minutes} minute${minutes === 1 ? '' : 's'} and try again.`;
}

/** Shown when the global signup cap is reached. */
export function signupsPausedMessage(retryAfterSeconds: number): string {
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return `Sign-ups are paused for a short while because of high demand. Please try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
}
