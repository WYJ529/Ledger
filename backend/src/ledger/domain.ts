import { dateProblem } from '../dates';
import { CURRENCIES, isSupportedCurrencyCode, type Currency } from '../currencies';
import { formatMinor, LedgerValidationError, parseMinor } from './transactionAmounts';

export { CURRENCIES, type Currency };
export { convertMinor, currencyDecimals, formatMinor, LedgerValidationError, parseMinor } from './transactionAmounts';
export const CATEGORIES = [
  'Food', 'Transport', 'Shopping', 'Housing', 'Health', 'Entertainment', 'Salary', 'Other',
] as const;
export type Category = typeof CATEGORIES[number];
export type TransactionKind = 'expense' | 'income';

export interface TransactionInput {
  kind: TransactionKind;
  amount: string;
  currency: string;
  date: string;
  merchant: string;
  category: string;
  notes: string;
}

export interface NormalizedTransaction extends TransactionInput {
  currency: Currency;
  category: Category;
  amountMinor: number;
}

const INPUT_FIELDS = new Set(['kind', 'amount', 'currency', 'date', 'merchant', 'category', 'notes']);

export function validateInput(value: unknown, today: Date = new Date()): NormalizedTransaction {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new LedgerValidationError({ transaction: 'A transaction must be an object.' });
  }
  const input = value as Record<string, unknown>;
  const issues: Record<string, string> = {};
  const unexpected = Object.keys(input).filter(key => !INPUT_FIELDS.has(key));
  if (unexpected.length > 0) issues.fields = `Unsupported transaction fields: ${unexpected.join(', ')}.`;

  function readString(raw: unknown, field: keyof TransactionInput, optional = false): string {
    if (raw === undefined && optional) return '';
    if (typeof raw !== 'string') {
      Object.assign(issues, { [field]: `${field} must be text.` });
      return '';
    }
    return raw.trim();
  }

  const kind = readString(input.kind, 'kind').toLowerCase();
  const amount = readString(input.amount, 'amount');
  const currency = readString(input.currency, 'currency').toUpperCase();
  const date = readString(input.date, 'date');
  const merchant = readString(input.merchant, 'merchant').replace(/\s+/gu, ' ');
  const rawCategory = readString(input.category, 'category');
  const notes = readString(input.notes, 'notes', true);
  const category = CATEGORIES.find(candidate => candidate.toLowerCase() === rawCategory.toLowerCase());

  if (kind !== 'expense' && kind !== 'income') issues.kind = 'Kind must be expense or income.';
  if (!isSupportedCurrencyCode(currency)) issues.currency = `Currency must be one of ${CURRENCIES.join(', ')}.`;
  if (!category) issues.category = `Category must be one of ${CATEGORIES.join(', ')}.`;
  if (merchant.length > 120) issues.merchant = 'Merchant must be at most 120 characters.';
  if (notes.length > 1000) issues.notes = 'Notes must contain at most 1000 characters.';

  const problem = dateProblem(date, today);
  if (problem) issues.date = problem;

  let amountMinor = 0;
  if (isSupportedCurrencyCode(currency)) {
    try {
      amountMinor = parseMinor(amount, currency);
    } catch (error) {
      if (!(error instanceof LedgerValidationError)) throw error;
      Object.assign(issues, error.issues);
    }
  }
  if (Object.keys(issues).length > 0 || !isSupportedCurrencyCode(currency) || !category || (kind !== 'expense' && kind !== 'income')) {
    throw new LedgerValidationError(issues);
  }
  return { kind, amount: formatMinor(amountMinor, currency), amountMinor, currency, date, merchant, category, notes };
}
