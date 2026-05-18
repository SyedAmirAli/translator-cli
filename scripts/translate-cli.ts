import { spawn } from 'node:child_process';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { confirm, input, select } from '@inquirer/prompts';

import { C, fmtMs, formatError, multilineInput, rule } from './lib/ui.js';
import { DEFAULT_OLLAMA_URL } from './lib/ollama.js';
import { listStates, loadState, newRunId, saveState, updateStatus, type RunState } from './lib/state.js';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const INPUTS_DIR = resolve(SCRIPT_DIR, 'inputs');
const GENERATE_DIR = resolve(SCRIPT_DIR, 'generate');
const GENERATE_SCRIPT = resolve(SCRIPT_DIR, 'generate-translation.ts');
const FILL_SCRIPT = resolve(SCRIPT_DIR, 'fill-translations.ts');

interface OllamaModel {
    name: string;
    size?: number;
    modified_at?: string;
}

async function fetchModels(): Promise<OllamaModel[]> {
    const url = `${DEFAULT_OLLAMA_URL}/api/tags`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Ollama /api/tags returned HTTP ${res.status}`);
    const json = (await res.json()) as { models?: OllamaModel[] };
    return json.models ?? [];
}

function fmtBytes(n: number | undefined): string {
    if (!n) return '';
    const units = ['B', 'KB', 'MB', 'GB'];
    let v = n;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
        v /= 1024;
        i++;
    }
    return `${v.toFixed(v >= 10 ? 0 : 1)}${units[i]}`;
}

function fmtRelTime(iso: string | undefined): string {
    if (!iso) return '';
    const ageMs = Date.now() - new Date(iso).getTime();
    if (ageMs < 60_000) return 'just now';
    if (ageMs < 3_600_000) return `${Math.floor(ageMs / 60_000)}m ago`;
    if (ageMs < 86_400_000) return `${Math.floor(ageMs / 3_600_000)}h ago`;
    return `${Math.floor(ageMs / 86_400_000)}d ago`;
}

async function pickModel(): Promise<string> {
    process.stdout.write(`  ${C.dim('Fetching available models from')} ${DEFAULT_OLLAMA_URL}${C.dim('...')}\n`);
    let models: OllamaModel[];
    try {
        models = await fetchModels();
    } catch (e) {
        process.stdout.write(`  ${C.red('✗')} Could not reach Ollama: ${(e as Error).message}\n`);
        const manual = await input({ message: 'Type model name manually (e.g. gemma4:31b):' });
        return manual.trim();
    }
    if (models.length === 0) {
        process.stdout.write(`  ${C.yellow('⚠')} No models installed on the Ollama host.\n`);
        const manual = await input({ message: 'Type model name manually:' });
        return manual.trim();
    }
    return await select({
        message: `Pick a model ${C.dim(`(${models.length} available)`)}`,
        choices: models.map((m) => ({
            name: `${m.name}${m.size ? C.dim(`  ${fmtBytes(m.size)}`) : ''}${m.modified_at ? C.dim(`  ${fmtRelTime(m.modified_at)}`) : ''}`,
            value: m.name,
        })),
    });
}

interface FileEntry {
    name: string;
    path: string;
    size: number;
    mtime: Date;
}

async function listDirFiles(dir: string, predicate?: (name: string) => boolean): Promise<FileEntry[]> {
    try {
        await mkdir(dir, { recursive: true });
        const names = await readdir(dir);
        const out: FileEntry[] = [];
        for (const name of names) {
            if (name.startsWith('.')) continue;
            if (predicate && !predicate(name)) continue;
            const path = resolve(dir, name);
            const s = await stat(path);
            if (!s.isFile()) continue;
            out.push({ name, path, size: s.size, mtime: s.mtime });
        }
        out.sort((a, b) => b.mtime.getTime() - a.mtime.getTime());
        return out;
    } catch {
        return [];
    }
}

async function pickInputForGenerate(): Promise<string> {
    const files = await listDirFiles(INPUTS_DIR);
    const choices: Array<{ name: string; value: string; description?: string }> = files.map((f) => ({
        name: `${f.name}  ${C.dim(`(${fmtBytes(f.size)}, ${fmtRelTime(f.mtime.toISOString())})`)}`,
        value: f.path,
    }));
    choices.push({
        name: `${C.cyan('+ Paste custom content')} ${C.dim('(saves to inputs/custom_<timestamp>.txt)')}`,
        value: '__paste__',
    });
    const picked = await select({
        message: `Pick an input file from ${C.dim(INPUTS_DIR)}`,
        choices,
    });
    if (picked === '__paste__') {
        return await pasteCustomInput();
    }
    return picked;
}

async function pasteCustomInput(): Promise<string> {
    let content: string;
    try {
        content = await multilineInput({
            title: 'Type or paste content',
            hints: [
                'Press Enter to submit · Shift+Enter for a new line',
                'Right-click or Ctrl+Shift+V to paste',
                'Press Ctrl+C to cancel',
            ],
        });
    } catch (e) {
        process.stdout.write(`\n  ${C.yellow('⚠')} ${(e as Error).message}\n`);
        throw e;
    }
    if (!content.trim()) throw new Error('Custom input is empty — aborting.');

    const lineCount = content.split('\n').length;
    const bytes = Buffer.byteLength(content, 'utf8');
    const W = 64;
    const horiz = '─'.repeat(W - 2);
    process.stdout.write(`\n  ${C.green(`╭${horiz}╮`)}\n`);
    process.stdout.write(
        `  ${C.green('│')} ${C.bold('Captured')} ${C.dim(`${fmtBytes(bytes)} • ${lineCount} line${lineCount === 1 ? '' : 's'}`)}\n`,
    );
    process.stdout.write(`  ${C.green(`╰${horiz}╯`)}\n`);

    const ts = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
    const path = resolve(INPUTS_DIR, `custom_${ts}.txt`);
    await mkdir(INPUTS_DIR, { recursive: true });
    await writeFile(path, content, 'utf8');
    process.stdout.write(`  ${C.green('✓')} Saved to ${path} ${C.dim(`(${fmtBytes(content.length)})`)}\n`);
    return path;
}

async function pickInputForFill(): Promise<string> {
    const files = await listDirFiles(GENERATE_DIR, (n) => n.endsWith('.json'));
    if (files.length === 0) {
        process.stdout.write(
            `  ${C.yellow('⚠')} No JSON files in ${GENERATE_DIR}. Run the Generate workflow first.\n`,
        );
        const manual = await input({ message: 'Or type a full path to a translation JSON:' });
        return resolve(manual.trim());
    }
    return await select({
        message: `Pick a translation JSON from ${C.dim(GENERATE_DIR)}`,
        choices: files.map((f) => ({
            name: `${f.name}  ${C.dim(`(${fmtBytes(f.size)}, ${fmtRelTime(f.mtime.toISOString())})`)}`,
            value: f.path,
        })),
    });
}

function suggestTagsFromFilename(inputPath: string): string[] {
    const base = basename(inputPath, extname(inputPath));
    const cleaned = base.replace(/[^a-z0-9]+/gi, '-').toLowerCase().replace(/^-+|-+$/g, '');
    const out = new Set<string>();
    if (cleaned) out.add(cleaned);
    const parts = cleaned.split('-').filter((p) => p && !/^\d+$/.test(p));
    if (parts.length > 0) out.add(parts.join('-'));
    if (parts.length > 1) out.add(parts[parts.length - 1]!);
    return [...out];
}

async function recentTags(): Promise<string[]> {
    const files = await listDirFiles(GENERATE_DIR, (n) => n.endsWith('_translation.json'));
    const tags = new Set<string>();
    for (const f of files) {
        // filename pattern: <inputBase>_<tag>_translation.json
        const m = f.name.match(/^(.+)_([^_]+)_translation\.json$/);
        if (m && m[2]) tags.add(m[2]!);
    }
    return [...tags].slice(0, 10);
}

async function pickTag(inputPath: string): Promise<string> {
    const suggestions = [...new Set([...suggestTagsFromFilename(inputPath), ...(await recentTags())])];
    const choices: Array<{ name: string; value: string }> = suggestions.map((t) => ({ name: t, value: t }));
    choices.push({ name: `${C.cyan('✎ Type a custom tag')}`, value: '__custom__' });
    const picked =
        suggestions.length > 0
            ? await select({ message: 'Pick a tag for the output filename', choices })
            : '__custom__';
    if (picked === '__custom__') {
        const v = await input({
            message: 'Enter tag (lowercase letters, digits, dashes):',
            validate: (s) => (/^[a-z0-9][a-z0-9-]*$/.test(s.trim()) ? true : 'Invalid tag format'),
        });
        return v.trim();
    }
    return picked;
}

function generateOutputPath(inputPath: string, tag: string): string {
    const base = basename(inputPath, extname(inputPath));
    return resolve(GENERATE_DIR, `${base}_${tag}_translation.json`);
}

function fillOutputPath(inputPath: string): string {
    const base = basename(inputPath, extname(inputPath));
    return resolve(dirname(inputPath), `${base}_filled.json`);
}

function runChild(scriptPath: string, args: string[], runId: string): Promise<number> {
    return new Promise((resolvePromise) => {
        const child = spawn(
            'node',
            ['--no-warnings', '--loader', 'ts-node/esm', scriptPath, ...args],
            {
                stdio: 'inherit',
                env: { ...process.env, TRANSLATE_RUN_ID: runId },
            },
        );
        child.on('exit', (code) => resolvePromise(code ?? 1));
    });
}

function printRunSummary(state: RunState): void {
    process.stdout.write(`\n  ${C.cyanBold('Run summary')}\n`);
    process.stdout.write(`  ${rule()}\n`);
    process.stdout.write(`  ${C.dim('Run ID  :')} ${state.runId}\n`);
    process.stdout.write(`  ${C.dim('Workflow:')} ${state.workflow}\n`);
    process.stdout.write(`  ${C.dim('Model   :')} ${state.model}\n`);
    process.stdout.write(`  ${C.dim('Input   :')} ${state.inputPath}\n`);
    process.stdout.write(`  ${C.dim('Output  :')} ${state.outputPath}\n`);
    if (state.tag) process.stdout.write(`  ${C.dim('Tag     :')} ${state.tag}\n`);
    process.stdout.write(`  ${rule()}\n\n`);
}

async function runGenerate(opts: { runId?: string; preset?: Partial<RunState> } = {}): Promise<void> {
    const runId = opts.runId ?? newRunId('generate');
    const model = opts.preset?.model ?? (await pickModel());
    const inputPath = opts.preset?.inputPath ?? (await pickInputForGenerate());
    const tag = opts.preset?.tag ?? (await pickTag(inputPath));
    const outputPath = generateOutputPath(inputPath, tag);

    const state: RunState = {
        runId,
        workflow: 'generate',
        model,
        inputPath,
        outputPath,
        logPath: '',
        tag,
        startedAt: opts.preset?.startedAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'running',
    };
    await saveState(state);
    printRunSummary(state);

    const ok = await confirm({ message: 'Start the run?', default: true });
    if (!ok) {
        await updateStatus(runId, 'failed', 'user_aborted_at_confirm');
        return;
    }

    const t0 = Date.now();
    const code = await runChild(GENERATE_SCRIPT, [model, inputPath, tag], runId);
    const elapsed = Date.now() - t0;

    if (code === 0) {
        await updateStatus(runId, 'completed');
        process.stdout.write(`\n  ${C.greenBold('✓ Run finished')} ${C.dim(`(${fmtMs(elapsed)}, run_id=${runId})`)}\n`);
    } else {
        await updateStatus(runId, 'failed', `child_exit_${code}`);
        process.stdout.write(`\n  ${C.red('✗ Run failed')} ${C.dim(`(exit ${code}, run_id=${runId})`)}\n`);
    }
}

async function runFill(opts: { runId?: string; preset?: Partial<RunState> } = {}): Promise<void> {
    const runId = opts.runId ?? newRunId('fill');
    const model = opts.preset?.model ?? (await pickModel());
    const inputPath = opts.preset?.inputPath ?? (await pickInputForFill());
    const outputPath = fillOutputPath(inputPath);

    const state: RunState = {
        runId,
        workflow: 'fill',
        model,
        inputPath,
        outputPath,
        logPath: '', // populated by child script in scripts/logs/
        startedAt: opts.preset?.startedAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'running',
    };
    await saveState(state);
    printRunSummary(state);

    const ok = await confirm({ message: 'Start the run?', default: true });
    if (!ok) {
        await updateStatus(runId, 'failed', 'user_aborted_at_confirm');
        return;
    }

    const t0 = Date.now();
    const code = await runChild(FILL_SCRIPT, [model, inputPath], runId);
    const elapsed = Date.now() - t0;

    if (code === 0) {
        await updateStatus(runId, 'completed');
        process.stdout.write(`\n  ${C.greenBold('✓ Run finished')} ${C.dim(`(${fmtMs(elapsed)}, run_id=${runId})`)}\n`);
    } else {
        await updateStatus(runId, 'failed', `child_exit_${code}`);
        process.stdout.write(`\n  ${C.red('✗ Run failed')} ${C.dim(`(exit ${code}, run_id=${runId})`)}\n`);
    }
}

async function resumePrevious(): Promise<void> {
    const states = await listStates();
    if (states.length === 0) {
        process.stdout.write(`  ${C.yellow('⚠')} No previous runs found.\n`);
        return;
    }
    const statusBadge = (s: RunState['status']): string => {
        switch (s) {
            case 'completed':
                return C.green('✓ completed');
            case 'running':
                return C.yellow('⏳ running (or interrupted)');
            case 'interrupted':
                return C.yellow('⏸ interrupted');
            case 'failed':
                return C.red('✗ failed');
            default:
                return C.dim(s);
        }
    };
    const picked = await select({
        message: `Pick a run to resume ${C.dim(`(${states.length} found)`)}`,
        pageSize: Math.min(15, states.length + 1),
        choices: [
            ...states.map((s) => ({
                name:
                    `${s.runId}  ${statusBadge(s.status)}  ` +
                    `${C.dim(`[${s.workflow}]`)}  ${C.bold(s.model)}  ` +
                    `${C.dim(basename(s.inputPath))}${s.tag ? C.dim(`  #${s.tag}`) : ''}  ` +
                    `${C.dim(fmtRelTime(s.startedAt))}`,
                value: s.runId,
            })),
            { name: C.dim('← Cancel'), value: '__cancel__' },
        ],
    });
    if (picked === '__cancel__') return;
    const state = await loadState(picked);

    if (state.status === 'completed') {
        const reRun = await confirm({
            message: `This run is already completed. Re-run with the same params?`,
            default: false,
        });
        if (!reRun) return;
    }

    process.stdout.write(`\n  ${C.cyanBold('Resuming')} ${C.dim(state.runId)}\n`);
    if (state.workflow === 'fill') {
        await runFill({
            runId: state.runId,
            preset: { model: state.model, inputPath: state.inputPath, startedAt: state.startedAt },
        });
    } else {
        await runGenerate({
            runId: state.runId,
            preset: {
                model: state.model,
                inputPath: state.inputPath,
                tag: state.tag,
                startedAt: state.startedAt,
            },
        });
    }
}

function printBanner(): void {
    process.stdout.write('\n');
    process.stdout.write(`  ${C.cyanBold('Translation CLI')}  ${C.dim('— interactive launcher')}\n`);
    process.stdout.write(`  ${rule()}\n`);
    process.stdout.write(`  ${C.dim('Ollama  :')} ${DEFAULT_OLLAMA_URL}\n`);
    process.stdout.write(`  ${C.dim('Inputs  :')} ${INPUTS_DIR}\n`);
    process.stdout.write(`  ${C.dim('Generate:')} ${GENERATE_DIR}\n`);
    process.stdout.write(`  ${rule()}\n\n`);
}

type MenuAction = 'generate' | 'fill' | 'resume' | 'exit';

async function mainMenu(): Promise<MenuAction> {
    return await select<MenuAction>({
        message: 'What would you like to do?',
        choices: [
            { name: `${C.cyan('▶')} Generate a new translation JSON  ${C.dim('(messy text → multi-language JSON)')}`, value: 'generate' },
            { name: `${C.cyan('▶')} Fill missing translations  ${C.dim('(complete an existing JSON)')}`, value: 'fill' },
            { name: `${C.cyan('↻')} Resume / re-run a previous run`, value: 'resume' },
            { name: C.dim('✗ Exit'), value: 'exit' },
        ],
    });
}

async function main(): Promise<void> {
    printBanner();
    let again = true;
    while (again) {
        const action = await mainMenu();
        try {
            if (action === 'exit') {
                again = false;
                break;
            } else if (action === 'generate') {
                await runGenerate();
            } else if (action === 'fill') {
                await runFill();
            } else if (action === 'resume') {
                await resumePrevious();
            }
        } catch (e) {
            // Inquirer throws on Ctrl+C — handle gracefully
            if ((e as Error).name === 'ExitPromptError') {
                process.stdout.write(`\n  ${C.yellow('⚠ Cancelled')}\n`);
            } else {
                process.stdout.write(`\n${formatError(e)}\n`);
            }
        }
        again = await confirm({ message: '\nReturn to main menu?', default: true }).catch(() => false);
    }
    process.stdout.write(`\n  ${C.dim('Bye.')}\n\n`);
}

main().catch((e) => {
    if ((e as Error).name === 'ExitPromptError') {
        process.stdout.write(`\n  ${C.yellow('⚠ Cancelled')}\n`);
        process.exit(0);
    }
    console.error(formatError(e));
    process.exit(1);
});
