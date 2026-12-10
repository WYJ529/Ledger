import type { Express } from 'express';
import request from 'supertest';
import { createApp } from '../../src/app';
import { SessionModel, UserModel } from '../../src/userStore';
import { useIsolatedMongo } from './isolatedMongo';

/** Fails at the fixture lookup when an expected row, event or response field is missing. */
export function required<T>(value: T): NonNullable<T> {
  if (value == null) throw new Error('Expected the test fixture to contain a value.');
  return value;
}

export function requiredString(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Expected a string in the test response.');
  return value;
}

/** MongoDB query operators and an array, each sent where a plain submission ID string is expected. */
export function operatorShapedIds(validId: string) {
  return [{ requestId: { $ne: null } }, { requestId: { $gt: '' } }, { requestId: [validId] }];
}

// Password/confirmation pairs shared by POST /api/auth/register and POST /api/auth/google/register.
// Each row: label, password, confirmPassword, expected status code.
export const passwordConfirmationCases: [string, string, unknown, number][] = [
  ['missing', 'long password', undefined, 400],
  ['null', 'long password', null, 400],
  ['number', 'long password', 123, 400],
  ['array', 'long password', ['long password'], 400],
  ['object', 'long password', { value: 'long password' }, 400],
  ['shorter', 'long password', 'long passwor', 400],
  ['longer', 'long password', 'long password!', 400],
  ['oversized', 'long password', 'x'.repeat(129), 400],
  ['same-length mismatch', 'long password', 'long passworD', 400],
  ['trailing null', 'long password', 'long password\u0000', 400],
  ['different UTF-8 byte lengths', 'passworda', 'passwordé', 400],
  ['normalization-equivalent', 'passwordＡ', 'passwordA', 400],
  ['distinct unpaired surrogates', 'password\ud800', 'password\ud801', 400],
  ['replacement character', 'password\ud800', 'password\ufffd', 400],
  ['matching Unicode', '密码🔐秘密口令', '密码🔐秘密口令', 201],
  ['maximum length', 'x'.repeat(128), 'x'.repeat(128), 201],
];

export function registerAccount(app: Express, account: { username: string; password: string }): request.Test {
  return request(app).post('/api/auth/register').send({ ...account, confirmPassword: account.password });
}

/** A username account used by the account tests that run against MongoDB. */
export const patAccount = { username: 'pat_kim', password: 'a long passphrase', confirmPassword: 'a long passphrase' };

/** Real MongoDB user and session stores with a fresh app for every test; users and sessions are removed after each. */
export function useAccountDatabase(databaseName: string) {
  const { uri } = useIsolatedMongo(databaseName, [UserModel, SessionModel]);
  const context = { app: createApp(), uri };
  beforeEach(() => { context.app = createApp(); });
  return context;
}
