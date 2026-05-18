import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';

export function safeJoin(baseDir: string, unsafeName: string, extension = '.json') {
  const base = path.resolve(baseDir);
  const fileName = unsafeName.endsWith(extension) ? unsafeName : `${unsafeName}${extension}`;
  const target = path.resolve(base, fileName);

  if (!target.startsWith(`${base}${path.sep}`)) {
    throw new Error('Invalid file path');
  }

  return target;
}

export async function statFile(filePath: string) {
  const file = await stat(filePath);
  return {
    size: file.size,
    mtimeMs: file.mtimeMs,
    etag: `"${file.size.toString(16)}-${Math.trunc(file.mtimeMs).toString(16)}"`,
  };
}

export function streamFile(filePath: string): Readable {
  return createReadStream(filePath);
}
