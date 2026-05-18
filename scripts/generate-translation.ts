import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Force synchronous (unbuffered) stdout/stderr so per-token writes and spinner
// updates appear live, even when stdout is a pipe (yarn, tail -f, etc.).
for (const stream of [process.stdout, process.stderr] as const) {
    const handle = (stream as unknown as { _handle?: { setBlocking?: (b: boolean) => void } })._handle;
    if (handle && typeof handle.setBlocking === 'function') {
        handle.setBlocking(true);
    }
}

// ─── ANSI styling ─────────────────────────────────────────────────────────────
const NO_COLOR = Boolean(process.env.NO_COLOR);
const wrap =
    (code: string) =>
    (s: string | number): string =>
        NO_COLOR ? String(s) : `\x1b[${code}m${s}\x1b[0m`;
const C = {
    bold: wrap('1'),
    dim: wrap('2'),
    red: wrap('31'),
    green: wrap('32'),
    yellow: wrap('33'),
    blue: wrap('34'),
    magenta: wrap('35'),
    cyan: wrap('36'),
    gray: wrap('90'),
    cyanBold: wrap('1;36'),
    greenBold: wrap('1;32'),
    yellowBold: wrap('1;33'),
};
const CLR_LINE = '\r\x1b[2K';

// ─── Spinner with live elapsed-time counter ───────────────────────────────────
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

class Spinner {
    private timer: NodeJS.Timeout | null = null;
    private frameI = 0;
    private t0 = 0;
    private text = '';
    private running = false;

    start(text: string): void {
        this.stop();
        this.text = text;
        this.t0 = Date.now();
        this.frameI = 0;
        this.running = true;
        this.render();
        this.timer = setInterval(() => this.render(), 80);
    }

    update(text: string): void {
        this.text = text;
        if (this.running) this.render();
    }

    private render(): void {
        const elapsed = ((Date.now() - this.t0) / 1000).toFixed(1);
        const frame = SPINNER_FRAMES[this.frameI] ?? '·';
        this.frameI = (this.frameI + 1) % SPINNER_FRAMES.length;
        process.stdout.write(`${CLR_LINE}${C.cyan(frame)} ${this.text} ${C.dim(`(${elapsed}s)`)}`);
    }

    succeed(text: string): number {
        const elapsedMs = Date.now() - this.t0;
        const elapsed = (elapsedMs / 1000).toFixed(1);
        this.stop();
        process.stdout.write(`${CLR_LINE}${C.green('✓')} ${text} ${C.dim(`(${elapsed}s)`)}\n`);
        return elapsedMs;
    }

    fail(text: string): void {
        const elapsed = ((Date.now() - this.t0) / 1000).toFixed(1);
        this.stop();
        process.stdout.write(`${CLR_LINE}${C.red('✗')} ${text} ${C.dim(`(${elapsed}s)`)}\n`);
    }

    stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        if (this.running) {
            process.stdout.write(CLR_LINE);
            this.running = false;
        }
    }
}

// ─── Sticky status footer ─────────────────────────────────────────────────────
// Keeps a status line glued to the bottom of streaming content. Each time a
// new content chunk is written we erase the footer first, write the content,
// then reprint the footer on the line below (only if the content ended with a
// newline — otherwise we wait so we never split a partial line).
class StatusFooter {
    private timer: NodeJS.Timeout | null = null;
    private text = '';
    private visible = false;
    private getText: (() => string) | null = null;

    write(text: string, transform?: (s: string) => string): void {
        if (this.visible) {
            process.stdout.write(CLR_LINE);
            this.visible = false;
        }
        process.stdout.write(transform ? transform(text) : text);
        if (text.endsWith('\n')) this.draw();
    }

    setProvider(fn: () => string): void {
        this.getText = fn;
    }

    startTicker(intervalMs: number): void {
        this.stopTicker();
        this.timer = setInterval(() => this.tick(), intervalMs);
    }

    stopTicker(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    private tick(): void {
        if (!this.getText) return;
        const next = this.getText();
        if (next === this.text && this.visible) return;
        this.text = next;
        if (this.visible) process.stdout.write(`${CLR_LINE}${next}`);
    }

    private draw(): void {
        if (!this.getText) return;
        this.text = this.getText();
        process.stdout.write(this.text);
        this.visible = true;
    }

    clear(): void {
        if (this.visible) {
            process.stdout.write(CLR_LINE);
            this.visible = false;
        }
    }

    dispose(): void {
        this.stopTicker();
        this.clear();
        this.getText = null;
        this.text = '';
    }
}

// ─── CLI ──────────────────────────────────────────────────────────────────────
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PROMPT_PATH = resolve(SCRIPT_DIR, 'prompt/translations.plan.md');
const GENERATE_DIR = resolve(SCRIPT_DIR, 'generate');
const PLACEHOLDER = 'PASTE CONTENT HERE';
const OLLAMA_URL = (process.env.OLLAMA_URL ?? 'http://172.25.80.1:11434').replace(/\/$/, '');
const TIMEOUT_MS = Number(process.env.OLLAMA_TIMEOUT_MS ?? 30 * 60_000);

interface Args {
    model: string;
    inputPath: string;
    tag: string;
}

function printHelp(): void {
    console.log(`Usage: yarn translate <model> <input-full-path> <name-tag>

Example:
  yarn translate gemma4:latest ./scripts/inputs/1.txt app-settings
    → reads ./scripts/inputs/1.txt
    → writes scripts/generate/1_app-settings_translation.json

Arguments:
  <model>            Ollama model name (e.g. gemma4:latest, gemma4:31b)
  <input-full-path>  Full or relative path to the messy translation file
  <name-tag>         Tag inserted into the output filename

Env:
  OLLAMA_URL          default http://172.25.80.1:11434
  OLLAMA_TIMEOUT_MS   default 1800000 (30 minutes)
  NO_COLOR            disable ANSI colors
`);
}

function parseArgs(): Args {
    const argv = process.argv.slice(2);
    if (argv.includes('-h') || argv.includes('--help')) {
        printHelp();
        process.exit(0);
    }
    if (argv.length < 3) {
        printHelp();
        console.error(C.red(`\nError: expected 3 positional args, got ${argv.length}`));
        process.exit(2);
    }
    const [model, inputPath, tag] = argv as [string, string, string];
    return { model, inputPath: resolve(inputPath), tag };
}

// ─── Incremental JSON pretty-printer ─────────────────────────────────────────
// Ollama streams the response as flat JSON (no whitespace). This stateful
// transformer reflows tokens into indented multi-line output as they arrive,
// so the live "Response:" section reads naturally instead of being one giant
// line. The raw stream is still kept for parsing.
class JsonPretty {
    private started = false;
    private depth = 0;
    private inString = false;
    private escape = false;
    private readonly indent = '  ';

    transform(text: string): string {
        let out = '';
        for (let i = 0; i < text.length; i++) {
            const ch = text[i]!;

            if (!this.started) {
                if (ch === '{' || ch === '[') {
                    this.started = true;
                    this.depth = 1;
                    out += ch + '\n' + this.indent.repeat(this.depth);
                }
                continue;
            }

            if (this.inString) {
                out += ch;
                if (this.escape) {
                    this.escape = false;
                } else if (ch === '\\') {
                    this.escape = true;
                } else if (ch === '"') {
                    this.inString = false;
                }
                continue;
            }

            switch (ch) {
                case '"':
                    this.inString = true;
                    out += ch;
                    break;
                case '{':
                case '[':
                    this.depth++;
                    out += ch + '\n' + this.indent.repeat(this.depth);
                    break;
                case '}':
                case ']':
                    this.depth = Math.max(0, this.depth - 1);
                    out += '\n' + this.indent.repeat(this.depth) + ch;
                    break;
                case ',':
                    out += ',\n' + this.indent.repeat(this.depth);
                    break;
                case ':':
                    out += ': ';
                    break;
                case ' ':
                case '\t':
                case '\n':
                case '\r':
                    break;
                default:
                    out += ch;
            }
        }
        return out;
    }
}

// ─── Ollama streaming ────────────────────────────────────────────────────────
interface OllamaChunk {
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

interface OllamaMetrics {
    promptTokens?: number;
    evalTokens?: number;
    promptEvalMs?: number;
    evalMs?: number;
    loadMs?: number;
    totalMs?: number;
}

interface StreamResult {
    response: string;
    thinking: string;
    connectMs: number;
    thinkingMs: number;
    responseMs: number;
    metrics: OllamaMetrics;
    responseTokens: number;
    thinkingTokens: number;
}

async function callOllama(model: string, prompt: string, spinner: Spinner): Promise<StreamResult> {
    const url = `${OLLAMA_URL}/api/generate`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

    spinner.start(`Connecting to Ollama ${C.dim(`(${model} @ ${OLLAMA_URL})`)}`);

    let response = '';
    let thinking = '';
    let connectMs = 0;
    let thinkingMs = 0;
    let responseMs = 0;
    let responseTokens = 0;
    let thinkingTokens = 0;
    let metrics: OllamaMetrics = {};
    const footer = new StatusFooter();
    const pretty = new JsonPretty();

    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                model,
                prompt,
                stream: true,
                format: 'json',
                think: true,
                options: { temperature: 0.2 },
            }),
            signal: controller.signal,
        });

        if (!res.ok) {
            spinner.fail(`Ollama returned HTTP ${res.status}`);
            throw new Error(`Ollama HTTP ${res.status} ${res.statusText}: ${await res.text()}`);
        }
        if (!res.body) throw new Error('Ollama response has no body');

        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        const state: { mode: 'idle' | 'thinking' | 'response'; modeStartT: number; connected: boolean } = {
            mode: 'idle',
            modeStartT: 0,
            connected: false,
        };

        const renderStatus = (): string => {
            const elapsed = (Date.now() - state.modeStartT) / 1000;
            const tokens = state.mode === 'thinking' ? thinkingTokens : responseTokens;
            const chars = state.mode === 'thinking' ? thinking.length : response.length;
            const rate = elapsed > 0 ? tokens / elapsed : 0;
            const kb = (chars / 1024).toFixed(1);
            return (
                `${C.cyan('⏱')}  ` +
                `${C.bold(elapsed.toFixed(1) + 's')}  ${C.gray('│')}  ` +
                `${C.bold(String(tokens))} tok  ${C.gray('│')}  ` +
                `${C.bold(rate.toFixed(1))} tok/s  ${C.gray('│')}  ` +
                `${C.bold(kb + 'KB')}`
            );
        };

        const ensureConnected = (): void => {
            if (state.connected) return;
            connectMs = spinner.succeed('Connected');
            process.stdout.write('\n');
            state.connected = true;
        };

        const enterMode = (next: 'thinking' | 'response'): void => {
            if (state.mode === next) return;
            ensureConnected();
            footer.dispose();
            if (state.mode === 'thinking') {
                thinkingMs = Date.now() - state.modeStartT;
                process.stdout.write(
                    C.dim(`...done thinking. (${(thinkingMs / 1000).toFixed(1)}s, ${thinkingTokens} tok)\n\n`),
                );
            }
            if (next === 'thinking') {
                process.stdout.write(C.cyanBold('Thinking...\n'));
                process.stdout.write(C.bold('Thinking Process:\n\n'));
            } else {
                process.stdout.write(C.greenBold('Response:\n'));
            }
            state.mode = next;
            state.modeStartT = Date.now();
            footer.setProvider(renderStatus);
            footer.startTicker(150);
        };

        let done = false;
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
            if (done) break;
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
                if (evt.error) {
                    footer.dispose();
                    spinner.stop();
                    process.stdout.write('\n');
                    throw new Error(`Ollama error: ${evt.error}`);
                }
                if (evt.thinking) {
                    enterMode('thinking');
                    thinking += evt.thinking;
                    thinkingTokens++;
                    footer.write(evt.thinking, C.dim);
                }
                if (evt.response) {
                    enterMode('response');
                    response += evt.response;
                    responseTokens++;
                    footer.write(pretty.transform(evt.response));
                }
                if (evt.done) {
                    metrics = {
                        promptTokens: evt.prompt_eval_count,
                        evalTokens: evt.eval_count,
                        promptEvalMs:
                            evt.prompt_eval_duration !== undefined
                                ? evt.prompt_eval_duration / 1_000_000
                                : undefined,
                        evalMs: evt.eval_duration !== undefined ? evt.eval_duration / 1_000_000 : undefined,
                        loadMs: evt.load_duration !== undefined ? evt.load_duration / 1_000_000 : undefined,
                        totalMs: evt.total_duration !== undefined ? evt.total_duration / 1_000_000 : undefined,
                    };
                    done = true;
                    break;
                }
            }
        }

        footer.dispose();
        spinner.stop();
        if (state.mode === 'thinking') {
            thinkingMs = Date.now() - state.modeStartT;
            process.stdout.write(
                C.dim(`\n...done thinking. (${(thinkingMs / 1000).toFixed(1)}s, ${thinkingTokens} tok)\n`),
            );
        }
        if (state.mode === 'response') {
            responseMs = Date.now() - state.modeStartT;
            process.stdout.write('\n');
        }

        return { response, thinking, connectMs, thinkingMs, responseMs, metrics, responseTokens, thinkingTokens };
    } finally {
        clearTimeout(timer);
        footer.dispose();
        spinner.stop();
    }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function extractJSON(text: string): string {
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence && fence[1]) return fence[1].trim();
    const first = text.indexOf('{');
    const last = text.lastIndexOf('}');
    if (first !== -1 && last > first) return text.slice(first, last + 1);
    return text.trim();
}

function formatError(e: unknown): string {
    if (!(e instanceof Error)) return String(e);
    const parts = [`${C.red('✗ ' + e.name)}: ${e.message}`];
    let cause: unknown = (e as Error & { cause?: unknown }).cause;
    while (cause) {
        if (cause instanceof Error) {
            const code = (cause as Error & { code?: string }).code;
            parts.push(C.dim(`  cause: ${cause.name}: ${cause.message}${code ? ` (code=${code})` : ''}`));
            cause = (cause as Error & { cause?: unknown }).cause;
        } else {
            parts.push(C.dim(`  cause: ${String(cause)}`));
            break;
        }
    }
    return parts.join('\n');
}

function rule(width = 56): string {
    return C.gray('─'.repeat(width));
}

function printHeader(model: string, inputPath: string, inputLen: number, tag: string, outputPath: string): void {
    process.stdout.write('\n');
    process.stdout.write(`  ${C.cyanBold('Translation Generator')}\n`);
    process.stdout.write(`  ${rule()}\n`);
    process.stdout.write(`  ${C.dim('Model :')} ${model} ${C.dim('@')} ${OLLAMA_URL}\n`);
    process.stdout.write(`  ${C.dim('Input :')} ${inputPath} ${C.dim(`(${inputLen} chars)`)}\n`);
    process.stdout.write(`  ${C.dim('Tag   :')} ${tag}\n`);
    process.stdout.write(`  ${C.dim('Output:')} ${outputPath}\n`);
    process.stdout.write(`  ${rule()}\n\n`);
}

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
    const { model, inputPath, tag } = parseArgs();
    const [inputContent, promptTemplate] = await Promise.all([
        readFile(inputPath, 'utf8'),
        readFile(PROMPT_PATH, 'utf8'),
    ]);

    if (!promptTemplate.includes(PLACEHOLDER)) {
        throw new Error(`Prompt template at ${PROMPT_PATH} is missing "${PLACEHOLDER}" placeholder.`);
    }
    const prompt = promptTemplate.replace(PLACEHOLDER, inputContent);
    const inputBase = basename(inputPath, extname(inputPath));
    const outputName = `${inputBase}_${tag}_translation.json`;
    const outputPath = resolve(GENERATE_DIR, outputName);

    await mkdir(GENERATE_DIR, { recursive: true });
    printHeader(model, inputPath, inputContent.length, tag, outputPath);

    const spinner = new Spinner();
    const t0 = Date.now();
    const { response, thinking, connectMs, thinkingMs, responseMs, metrics, responseTokens, thinkingTokens } =
        await callOllama(model, prompt, spinner);
    const totalMs = Date.now() - t0;

    const jsonText = extractJSON(response);
    let parsed: unknown;
    try {
        parsed = JSON.parse(jsonText);
    } catch (e) {
        const debugPath = `${outputPath}.raw.txt`;
        await writeFile(debugPath, response, 'utf8');
        throw new Error(
            `Failed to parse JSON from model output. Raw response saved to ${debugPath}.\n${(e as Error).message}`,
        );
    }

    await writeFile(outputPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');

    const langs = Object.keys(parsed as Record<string, unknown>);
    const fmtMs = (ms: number | undefined): string =>
        ms === undefined ? C.dim('—') : `${(ms / 1000).toFixed(1)}s`;
    const fmtTok = (n: number | undefined): string => (n === undefined ? C.dim('—') : String(n));
    const responseRate =
        metrics.evalTokens && metrics.evalMs ? ((metrics.evalTokens / metrics.evalMs) * 1000).toFixed(1) : '—';

    process.stdout.write(`\n  ${rule()}\n`);
    process.stdout.write(`  ${C.greenBold('✓ Done')} ${C.dim(`in ${(totalMs / 1000).toFixed(1)}s total`)}\n`);
    process.stdout.write(`  ${rule()}\n`);
    process.stdout.write(`  ${C.bold('Timings')}\n`);
    process.stdout.write(
        `  ${C.dim('   connect  :')} ${fmtMs(connectMs)}   ${C.dim('load:')} ${fmtMs(metrics.loadMs)}\n`,
    );
    process.stdout.write(
        `  ${C.dim('   thinking :')} ${fmtMs(thinkingMs)} ${C.dim(`(${thinkingTokens} tok streamed)`)}\n`,
    );
    process.stdout.write(
        `  ${C.dim('   response :')} ${fmtMs(responseMs)} ${C.dim(`(${responseTokens} tok streamed)`)}\n`,
    );
    process.stdout.write(`  ${C.bold('Tokens')} ${C.dim('(from Ollama)')}\n`);
    process.stdout.write(
        `  ${C.dim('   prompt   :')} ${fmtTok(metrics.promptTokens)} tok   ${C.dim('eval:')} ${fmtMs(metrics.promptEvalMs)}\n`,
    );
    process.stdout.write(
        `  ${C.dim('   output   :')} ${fmtTok(metrics.evalTokens)} tok   ${C.dim('eval:')} ${fmtMs(metrics.evalMs)}   ${C.dim('rate:')} ${responseRate} tok/s\n`,
    );
    process.stdout.write(`  ${C.bold('Output')}\n`);
    process.stdout.write(
        `  ${C.dim('   json     :')} ${response.length} chars, ${langs.length} langs ${C.dim(`(${langs.join(', ')})`)}\n`,
    );
    process.stdout.write(`  ${C.dim('   thinking :')} ${thinking.length} chars\n`);
    process.stdout.write(`  ${C.dim('   wrote    :')} ${outputPath}\n`);
    process.stdout.write(`  ${rule()}\n\n`);
}

main().catch((e) => {
    process.stdout.write('\n');
    console.error(formatError(e));
    process.exit(1);
});
