import { Router } from 'express';
import { googleCredential, type TokenVerifier } from './googleAuth';
import { hashPassword, verifyPassword } from './password';
import { publicUser, requireSession, type AuthenticatedLocals } from './session';
import { DuplicateAccountError, type AccountUpdate, type SessionStore, type UserRecord, type UserStore } from './userStore';
import { normalizeDisplayName, normalizeEmail, PASSWORD_MAX_LENGTH, passwordProblem } from './validation';

const FIELDS = new Set(['displayName', 'email', 'phoneNumber', 'avatarDataUrl', 'newPassword', 'currentPassword', 'googleIdToken']);

function phoneNumber(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Enter a valid phone number.');
  const phone = value.trim();
  const digits = phone.replace(/\D/g, '');
  if (phone && (phone.length > 32 || !/^\+?[0-9 ()-]+$/.test(phone) || !/^\d{7,15}$/.test(digits))) {
    throw new Error('Use a phone number with 7-15 digits, including the country code.');
  }
  return phone;
}

const JPEG_START = Buffer.from([0xff, 0xd8]);
const JPEG_END = Buffer.from([0xff, 0xd9]);

function avatarDataUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 180000) throw new Error('Choose a smaller profile photo.');
  if (value === '') return '';
  const encoded = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/.exec(value)?.[1];
  if (!encoded) throw new Error('Choose a JPEG profile photo.');
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.subarray(0, 2).equals(JPEG_START) || !bytes.subarray(-2).equals(JPEG_END) || bytes.toString('base64') !== encoded) {
    throw new Error('Choose a valid JPEG profile photo.');
  }
  return value;
}

function parseSettings(value: unknown) {
  const body = (value ?? {}) as Record<string, unknown>;
  // A JSON array can only contribute numeric keys; an empty object or array has no edits.
  const keys = Object.keys(body);
  if (!keys.length || keys.some(key => !FIELDS.has(key))) throw new Error('Provide valid account settings.');
  const changes: AccountUpdate = {};
  if ('displayName' in body) {
    const name = normalizeDisplayName(body.displayName);
    if (!name) throw new Error('Enter a name of 1-60 characters.');
    changes.displayName = name;
  }
  if ('email' in body) {
    const email = typeof body.email === 'string' && !body.email.trim() ? '' : normalizeEmail(body.email);
    if (email === undefined) throw new Error('Enter a valid email address.');
    changes.email = email;
  }
  if ('phoneNumber' in body) changes.phoneNumber = phoneNumber(body.phoneNumber);
  if ('avatarDataUrl' in body) changes.avatarDataUrl = avatarDataUrl(body.avatarDataUrl);
  if ('newPassword' in body) {
    const problem = passwordProblem(body.newPassword);
    if (problem) throw new Error(problem);
  } else if (!Object.keys(changes).length) {
    throw new Error('Provide settings to update.');
  }
  return { body, changes };
}

async function confirmIdentity(user: UserRecord, body: Record<string, unknown>, verify: TokenVerifier): Promise<boolean> {
  if (user.passwordHash) {
    return typeof body.currentPassword === 'string' && body.currentPassword.length <= PASSWORD_MAX_LENGTH &&
      await verifyPassword(body.currentPassword, user.passwordHash);
  }
  if (!user.googleId) return false;
  const result = await googleCredential(body.googleIdToken, verify);
  return result.payload?.sub === user.googleId;
}

/** Updates only the authenticated user's editable profile; credential changes require reauthentication. */
export function accountSettingsRouter(users: UserStore, sessions: SessionStore, verify: TokenVerifier): Router {
  const router = Router();
  router.delete('/me', requireSession(users, sessions), async (_req, res) => {
    const { user } = res.locals as AuthenticatedLocals;
    await users.deleteAccount(user.id);
    res.status(204).end();
  });
  router.patch('/me', requireSession(users, sessions), async (req, res) => {
    const { user, tokenHash } = res.locals as AuthenticatedLocals;
    let settings: ReturnType<typeof parseSettings>;
    try { settings = parseSettings(req.body); }
    catch (error) { res.status(400).json({ error: (error as Error).message }); return; }
    const { body, changes } = settings;
    const sensitive = (changes.email ?? user.email) !== user.email || 'newPassword' in body;
    if (sensitive && !await confirmIdentity(user, body, verify)) {
      res.status(403).json({ error: user.passwordHash ? 'Your current password is incorrect.' : 'Confirm your identity with the Google account linked to Ledger.' }); return;
    }
    if (typeof body.newPassword === 'string') changes.passwordHash = await hashPassword(body.newPassword);
    try {
      const updated = await users.update(user.id, changes, sensitive ? tokenHash : undefined);
      if (!updated) { res.status(401).json({ error: 'Your session has expired. Please sign in again.' }); return; }
      res.json({ user: publicUser(updated) });
    } catch (error) {
      if (!(error instanceof DuplicateAccountError)) throw error;
      res.status(409).json({ error: 'This email address is already in use.' });
    }
  });
  return router;
}
