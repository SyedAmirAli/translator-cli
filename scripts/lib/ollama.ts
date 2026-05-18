export interface OllamaChunk {
    response?: string;
    thinking?: string;
    done?: boolean;
    error?: string;
    prompt_eval_count?: number;
    eval_count?: number;
    prompt_eval_duration?: number;
    eval_duration?: number;
    load_duration?: number;
    total_duration?: number;
}

export interface OllamaMetrics {
    promptTokens?: number;
    evalTokens?: number;
    promptEvalMs?: number;
    evalMs?: number;
    loadMs?: number;
    totalMs?: number;
}

export interface StreamResult {
    response: string;
    thinking: string;
    metrics: OllamaMetrics;
    responseTokens: number;
    thinkingTokens: number;
}

export interface StreamOptions {
    model: string;
    prompt: string;
    url?: string;
    format?: 'json' | string;
    think?: boolean;
    options?: Record<string, unknown>;
    signal?: AbortSignal;
    onConnect?: () => void;
    onPhase?: (phase: 'thinking' | 'response') => void;
    onThinking?: (chunk: string) => void;
    onResponse?: (chunk: string) => void;
}

export const DEFAULT_OLLAMA_URL = (process.env.OLLAMA_URL ?? 'http://172.25.80.1:11434').replace(/\/$/, '');

export async function streamGenerate(opts: StreamOptions): Promise<StreamResult> {
    const baseUrl = (opts.url ?? DEFAULT_OLLAMA_URL).replace(/\/$/, '');
    const url = `${baseUrl}/api/generate`;
    const body = JSON.stringify({
        model: opts.model,
        prompt: opts.prompt,
        stream: true,
        format: opts.format,
        think: opts.think ?? false,
        options: opts.options ?? { temperature: 0.2 },
    });

    const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: opts.signal,
    });

    if (!res.ok) throw new Error(`Ollama HTTP ${res.status} ${res.statusText}: ${await res.text()}`);
    if (!res.body) throw new Error('Ollama response has no body');

    opts.onConnect?.();

    let response = '';
    let thinking = '';
    let responseTokens = 0;
    let thinkingTokens = 0;
    let metrics: OllamaMetrics = {};
    let phase: 'idle' | 'thinking' | 'response' = 'idle';

    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line) continue;
            let evt: OllamaChunk;
            try {
                evt = JSON.parse(line) as OllamaChunk;
            } catch {
                continue;
            }
            if (evt.error) throw new Error(`Ollama error: ${evt.error}`);
            if (evt.thinking) {
                if (phase !== 'thinking') {
                    phase = 'thinking';
                    opts.onPhase?.('thinking');
                }
                thinking += evt.thinking;
                thinkingTokens++;
                opts.onThinking?.(evt.thinking);
            }
            if (evt.response) {
                if (phase !== 'response') {
                    phase = 'response';
                    opts.onPhase?.('response');
                }
                response += evt.response;
                responseTokens++;
                opts.onResponse?.(evt.response);
            }
            if (evt.done) {
                metrics = {
                    promptTokens: evt.prompt_eval_count,
                    evalTokens: evt.eval_count,
                    promptEvalMs:
                        evt.prompt_eval_duration !== undefined ? evt.prompt_eval_duration / 1_000_000 : undefined,
                    evalMs: evt.eval_duration !== undefined ? evt.eval_duration / 1_000_000 : undefined,
                    loadMs: evt.load_duration !== undefined ? evt.load_duration / 1_000_000 : undefined,
                    totalMs: evt.total_duration !== undefined ? evt.total_duration / 1_000_000 : undefined,
                };
                return { response, thinking, metrics, responseTokens, thinkingTokens };
            }
        }
    }
    return { response, thinking, metrics, responseTokens, thinkingTokens };
}

export function extractJSON(text: string): string {
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence && fence[1]) return fence[1].trim();
    const first = text.indexOf('{');
    const last = text.lastIndexOf('}');
    if (first !== -1 && last > first) return text.slice(first, last + 1);
    return text.trim();
}
