import { LedgerServiceError } from './providers';

export function isTimeout(error: unknown): boolean {
  const name = typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;
  return name === 'TimeoutError' || name === 'AbortError';
}

export async function readJson(response: Response, maximum = 1024 * 1024): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new LedgerServiceError(502, 'The external service returned an empty response.');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk: Uint8Array = value;
      size += chunk.byteLength;
      if (size > maximum) {
        await reader.cancel();
        throw new LedgerServiceError(502, 'The external service returned too much data. Try a smaller document.');
      }
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch (error) {
    if (error instanceof LedgerServiceError || isTimeout(error)) throw error;
    throw new LedgerServiceError(502, 'The external service returned an unreadable response. Please retry.');
  } finally { reader.releaseLock(); }
}

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
