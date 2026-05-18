import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const STATE_DIR = resolve(SCRIPT_DIR, '..', 'state');

export type Workflow = 'generate' | 'fill';
export type RunStatus = 'pending' | 'running' | 'completed' | 'interrupted' | 'failed';

export interface RunState {
    runId: string;
    workflow: Workflow;
    model: string;
    inputPath: string;
    outputPath: string;
    logPath: string;
    tag?: string;
    startedAt: string;
    updatedAt: string;
    status: RunStatus;
    note?: string;
}

export function newRunId(workflow: Workflow): string {
    const ts = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
    const rand = randomBytes(3).toString('hex');
    return `${ts}_${workflow}_${rand}`;
}

export async function ensureStateDir(): Promise<void> {
    await mkdir(STATE_DIR, { recursive: true });
}

function statePath(runId: string): string {
    return resolve(STATE_DIR, `${runId}.json`);
}

export async function saveState(state: RunState): Promise<string> {
    await ensureStateDir();
    const path = statePath(state.runId);
    const next: RunState = { ...state, updatedAt: new Date().toISOString() };
    const tmp = `${path}.tmp`;
    await writeFile(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
    const { rename } = await import('node:fs/promises');
    await rename(tmp, path);
    return path;
}

export async function loadState(runId: string): Promise<RunState> {
    const raw = await readFile(statePath(runId), 'utf8');
    return JSON.parse(raw) as RunState;
}

export async function listStates(): Promise<RunState[]> {
    await ensureStateDir();
    const entries = await readdir(STATE_DIR);
    const out: RunState[] = [];
    for (const name of entries) {
        if (!name.endsWith('.json')) continue;
        try {
            const raw = await readFile(resolve(STATE_DIR, name), 'utf8');
            out.push(JSON.parse(raw) as RunState);
        } catch {
            // ignore corrupt entries
        }
    }
    out.sort((a, b) => (b.startedAt < a.startedAt ? -1 : 1));
    return out;
}

export async function updateStatus(runId: string, status: RunStatus, note?: string): Promise<void> {
    try {
        const s = await loadState(runId);
        s.status = status;
        if (note !== undefined) s.note = note;
        await saveState(s);
    } catch {
        // best-effort; state file may not exist if creation failed early
    }
}
