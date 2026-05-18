import { fetch } from 'undici';

export async function fetchWithTimeout(url: string, timeoutMs = 10_000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        'user-agent': 'simplelocalize-backend/0.1',
      },
    });
  } finally {
    clearTimeout(timeout);
  }
}
