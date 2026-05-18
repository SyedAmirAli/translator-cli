import { fetch } from 'undici';
import { env } from '../config/env.js';

export type OllamaGenerateInput = {
  prompt: string;
  model?: string;
  system?: string;
};

export async function* streamOllamaGenerate(input: OllamaGenerateInput) {
  const response = await fetch(new URL('/api/generate', env.OLLAMA_BASE_URL), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: input.model ?? env.OLLAMA_MODEL,
      prompt: input.prompt,
      system: input.system,
      stream: true,
    }),
  });

  if (!response.ok || !response.body) {
    throw new Error(`Ollama request failed with ${response.status}`);
  }

  const decoder = new TextDecoder();
  let buffer = '';

  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';

    for (const line of lines) {
      if (!line.trim()) continue;
      const data = JSON.parse(line) as { response?: string; done?: boolean };
      if (data.response) yield data.response;
      if (data.done) return;
    }
  }
}
