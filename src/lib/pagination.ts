export type CursorPayload = {
  id: string;
  createdAt: string;
};

export function encodeCursor(payload: CursorPayload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeCursor(cursor?: string) {
  if (!cursor) return null;
  return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as CursorPayload;
}

export function clampLimit(limit: number | undefined, fallback = 20, max = 100) {
  if (!limit || Number.isNaN(limit)) return fallback;
  return Math.min(Math.max(limit, 1), max);
}
