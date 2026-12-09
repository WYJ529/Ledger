import { randomUUID } from 'node:crypto';
import type { TransactionInput } from './domain';
import { LedgerServiceError, type Extraction, type ReceiptDetail } from './providers';
import { object } from './providerUtils';

/** Match explicit card repayment labels, never a merchant merely containing "payment". */
function isCardRepayment(description: string): boolean {
  return /\b(?:payment\s+(?:thank\s*you|received)|(?:mobile|online|autopay|automatic|internet)\s+payment|payment\s*[-–]\s*thank\s*you)\b/i.test(description);
}

function boundedList(value: unknown, maximum: number, problem: string): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) throw new LedgerServiceError(502, problem);
  return value;
}

function textField(value: unknown, maximum: number, problem: string): string {
  if (typeof value !== 'string' || value.length > maximum) throw new LedgerServiceError(502, problem);
  return value;
}

function warnings(value: unknown): string[] {
  const problem = 'The recognition service returned invalid warnings. Please retry.';
  return boundedList(value, 30, problem).map(item => textField(item, 500, problem));
}

function receiptDetail(value: unknown): ReceiptDetail | undefined {
  if (value == null) return undefined;
  const receipt = object(value);
  const problem = 'Recognition returned an invalid receipt. Please retry.';
  const items = boundedList(receipt.items, 100, problem).map(raw => {
    const item = object(raw);
    return { name: textField(item.name, 100, problem), quantity: textField(item.quantity, 32, problem),
      unitPrice: textField(item.unitPrice, 32, problem) };
  });
  return { subtotal: textField(receipt.subtotal, 32, problem), tax: textField(receipt.tax, 32, problem),
    tip: textField(receipt.tip, 32, problem), items };
}

function transactionPreview(result: Record<string, unknown>): Extraction {
  const rows = boundedList(result.transactions, 200, 'Recognition returned too many or invalid transactions. Try a shorter document.');
  const candidates = rows.map(raw => {
    const row = object(raw);
    const field = (value: unknown) => textField(value, 1000, 'Recognition returned an invalid transaction. Please retry.');
    const input = {
      kind: field(row.kind) as TransactionInput['kind'], amount: field(row.amount), currency: field(row.currency),
      date: field(row.date), merchant: field(row.merchant), category: field(row.category), notes: field(row.notes),
    };
    return { rowId: randomUUID(), input, warnings: warnings(row.warnings) };
  });
  const kept = candidates.filter(row => row.input.kind !== 'income' || !isCardRepayment(row.input.merchant));
  const skipped = candidates.length - kept.length;
  const resultWarnings = warnings(result.warnings);
  if (skipped) resultWarnings.push('Skipped ' + skipped + ' credit-card repayments; repayments are transfers, not income.');
  const receipt = kept.length === 1 ? receiptDetail(result.receipt) : undefined;
  return { candidates: kept, warnings: resultWarnings, ...(receipt ? { receipt } : {}) };
}

export function recognitionResult(envelope: Record<string, unknown>): Extraction {
  if (envelope.status !== 'completed' || envelope.error) {
    throw new LedgerServiceError(502, 'Recognition did not finish. Try fewer pages or a clearer image; nothing has been saved.');
  }
  const output = Array.isArray(envelope.output) ? envelope.output : [];
  const content = output.flatMap(item => {
    const message = object(item);
    return message.type === 'message' && Array.isArray(message.content) ? message.content.map(object) : [];
  });
  if (content.some(item => item.type === 'refusal')) throw new LedgerServiceError(422, 'This document could not be processed. Try another document or enter the transaction manually.');
  const text = content.filter(item => item.type === 'output_text').map(item => typeof item.text === 'string' ? item.text : '').join('');
  let result: Record<string, unknown>;
  try { result = object(JSON.parse(text)); }
  catch { throw new LedgerServiceError(502, 'Recognition returned unreadable data. Please retry.'); }
  return transactionPreview(result);
}
