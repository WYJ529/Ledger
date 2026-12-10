import { Router, type Response } from 'express';
import { hashPassword, rejectUnknownPassword, verifyPassword } from './password';
import { accountRateLimit } from './rateLimit';
import { publicUser, requireSession, startSession, type AuthenticatedLocals } from './session';
import { DuplicateAccountError, type SessionStore, type UserStore } from './userStore';
import { matchesPasswordConfirmation, normalizeUsername, PASSWORD_MAX_LENGTH, passwordProblem } from './validation';

function credentials(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}
const USERNAME_TAKEN = 'This username is already taken. Choose another username.';

export async function registerAccount(value: unknown, users: UserStore, res: Response, googleId?: string) {
  const body = credentials(value);
  const username = normalizeUsername(body.username);
  const password = body.password;
  const problem = passwordProblem(password);
  if (!username) { res.status(400).json({ error: 'Use 3-30 letters, numbers, dots, hyphens or underscores for your username.' }); return; }
  if (typeof password !== 'string' || problem) { res.status(400).json({ error: problem }); return; }
  if (!matchesPasswordConfirmation(password, body.confirmPassword)) {
    res.status(400).json({ error: 'Passwords do not match.' }); return;
  }
  if (await users.findByUsername(username)) { res.status(409).json({ error: USERNAME_TAKEN }); return; }
  try {
    return await users.create({ username, displayName: username, passwordHash: await hashPassword(password), ...(googleId ? { googleId } : {}) });
  } catch (error) {
    if (!(error instanceof DuplicateAccountError)) throw error;
    res.status(409).json({ error: USERNAME_TAKEN });
    return;
  }
}

export async function passwordAccount(value: unknown, users: UserStore, res: Response) {
  const body = credentials(value);
  const username = normalizeUsername(body.username);
  const password = body.password;
  if (!username || typeof password !== 'string' || !password || password.length > PASSWORD_MAX_LENGTH) {
    res.status(400).json({ error: 'Enter your username and password.' }); return;
  }
  const user = await users.findByUsername(username);
  const valid = user?.passwordHash ? await verifyPassword(password, user.passwordHash) : await rejectUnknownPassword(password);
  if (!user?.passwordHash || !valid) { res.status(401).json({ error: 'Incorrect username or password.' }); return; }
  return { ...user, passwordHash: user.passwordHash };
}

/** Username/password accounts and session logout, mounted at /api/auth. */
export function accountAuthRouter(users: UserStore, sessions: SessionStore): Router {
  const router = Router();
  router.post('/register', accountRateLimit(30), async (req, res) => {
    const user = await registerAccount(req.body, users, res);
    if (user) res.status(201).json(await startSession(sessions, user));
  });

  router.post('/login', accountRateLimit(60), async (req, res) => {
    const user = await passwordAccount(req.body, users, res);
    if (user) res.json(await startSession(sessions, user));
  });

  router.post('/logout', requireSession(users, sessions), async (_req, res) => {
    await sessions.delete((res.locals as AuthenticatedLocals).tokenHash);
    res.status(204).end();
  });

  return router;
}

/** Signed-in account information, mounted at /api/users. */
export function userRouter(users: UserStore, sessions: SessionStore): Router {
  const router = Router();
  router.get('/me', requireSession(users, sessions), (_req, res) => {
    res.json({ user: publicUser((res.locals as AuthenticatedLocals).user) });
  });
  return router;
}
