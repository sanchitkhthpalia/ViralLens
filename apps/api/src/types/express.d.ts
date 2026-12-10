// Set by requireAuth. Read it with getAuth(req), which fails loudly if the
// route forgot requireAuth.
declare global {
  namespace Express {
    interface Request {
      auth?: { userId: string; tokenHash: Buffer };
    }
  }
}

export {};
