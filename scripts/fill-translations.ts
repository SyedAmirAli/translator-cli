/* eslint-disable @typescript-eslint/no-unused-vars */
import { createWriteStream, type WriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { C, CLR_LINE, fmtMs, formatError, rule, Spinner, StatusFooter } from './lib/ui.js';
import { DEFAULT_OLLAMA_URL, extractJSON, streamGenerate } from './lib/ollama.js';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const LOGS_DIR = resolve(SCRIPT_DIR, 'logs');

const BATCH_SIZE = Number(process.env.FILL_BATCH_SIZE ?? 25);
const MAX_BATCH_RETRIES = 2;
const KEY_LIMIT = process.env.FILL_KEY_LIMIT ? Number(process.env.FILL_KEY_LIMIT) : undefined;

const LANG_NAMES: Record<string, string> = {
    ar: 'Arabic',
    bn: 'Bengali',
    de: 'German',
    en: 'English',
    'en-us': 'English (US)',
    es: 'Spanish',
    fr: 'French',
    it: 'Italian',
    ja: 'Japanese',
    nl: 'Dutch',
    pt: 'Portuguese',
    ru: 'Russian',
    zh: 'Chinese',
    'zh-cn': 'Chinese (Simplified)',
    'zh-tw': 'Chinese (Traditional)',
    ko: 'Korean',
    hi: 'Hindi',
    tr: 'Turkish',
    pl: 'Polish',
    sv: 'Swedish',
    no: 'Norwegian',
    da: 'Danish',
    fi: 'Finnish',
    cs: 'Czech',
    el: 'Greek',
    he: 'Hebrew',
    th: 'Thai',
    vi: 'Vietnamese',
    id: 'Indonesian',
};

interface Args {
    model: string;
    filePath: string;
}

function printHelp(): void {
    console.log(`Usage: yarn translate-fill <model> <file-path>

Example:
  yarn translate-fill gemma4:31b ./scripts/outputs/AcusoloMobileApp.json
    → reads the file, finds empty translation values
    → fills them by calling Ollama, batch by batch
    → writes ./scripts/outputs/AcusoloMobileApp_filled.json
    → logs every touched key to scripts/logs/<base>_fill_<timestamp>.log

Arguments:
  <model>      Ollama model name (e.g. gemma4:31b, gemma4:latest)
  <file-path>  Path to a translation JSON file shaped { "<lang>": { "<key>": "<value>" } }

Env:
  OLLAMA_URL          default ${DEFAULT_OLLAMA_URL}
  FILL_BATCH_SIZE     keys per Ollama call (default 25)
  FILL_KEY_LIMIT      cap total keys filled (for smoke tests)
  NO_COLOR            disable ANSI colors
`);
}

function parseArgs(): Args {
    const argv = process.argv.slice(2);
    if (argv.includes('-h') || argv.includes('--help')) {
        printHelp();
        process.exit(0);
    }
    if (argv.length < 2) {
        printHelp();
        console.error(C.red(`\nError: expected 2 positional args, got ${argv.length}`));
        process.exit(2);
    }
    const [model, filePath] = argv as [string, string];
    return { model, filePath: resolve(filePath) };
}

type Data = Record<string, Record<string, string>>;

interface MissingAnalysis {
    missingByLang: Record<string, string[]>;
    totalMissing: number;
    totalKeys: number;
    langs: string[];
}

function analyzeMissing(data: Data): MissingAnalysis {
    const langs = Object.keys(data);
    const allKeys = new Set<string>();
    for (const lang of langs) for (const k of Object.keys(data[lang] ?? {})) allKeys.add(k);
    const missingByLang: Record<string, string[]> = {};
    let totalMissing = 0;
    for (const lang of langs) {
        const langData = data[lang] ?? {};
        const missing: string[] = [];
        for (const key of allKeys) {
            const v = langData[key];
            if (v === undefined || v === null || v === '') missing.push(key);
        }
        missingByLang[lang] = missing;
        totalMissing += missing.length;
    }
    return { missingByLang, totalMissing, totalKeys: allKeys.size, langs };
}

function getSourceValue(data: Data, key: string, excludeLang: string): string | undefined {
    const en = data['en']?.[key];
    if (en && en.trim()) return en;
    for (const [lang, langData] of Object.entries(data)) {
        if (lang === excludeLang) continue;
        const v = langData[key];
        if (v && v.trim()) return v;
    }
    return undefined;
}

function langDisplayName(code: string): string {
    return LANG_NAMES[code] ?? code;
}

function buildPrompt(targetLang: string, langName: string, batch: Record<string, string>): string {
    const exampleOutput = Object.fromEntries(Object.keys(batch).map((k) => [k, `<${langName} translation>`]));
    return `You are a professional UI string translator.

Translate the following English UI strings into ${langName} (${targetLang}).

Rules:
1. Return ONLY a valid JSON object — no markdown fences, no comments, no prose.
2. The output JSON MUST contain the EXACT same keys as the input. Do not rename, omit, or add keys.
3. Translate only the values. Never modify keys.
4. Preserve all placeholders exactly: {name}, {{var}}, %s, %d, :id, $\{var}, etc.
5. Use natural, native-sounding UI translations suitable for buttons, titles, labels, descriptions, error messages.
6. Match the capitalization style of the source (e.g. Title Case → Title Case).
7. Keep the same punctuation, ellipses, and emoji where present.

English input:
${JSON.stringify(batch, null, 2)}

Return JSON in exactly this shape (with real ${langName} values instead of placeholders):
${JSON.stringify(exampleOutput, null, 2)}`;
}

interface BatchOutcome {
    filled: number;
    failed: number;
    skippedNoSource: number;
}

function logKey(log: WriteStream, lang: string, key: string, source: string, value: string, note?: string): void {
    const ts = new Date().toISOString();
    const src = source.replace(/\t/g, ' ').replace(/\n/g, ' ');
    const val = value.replace(/\t/g, ' ').replace(/\n/g, ' ');
    log.write(`${ts}\t${lang}\t${key}\t${src}\t${val}${note ? `\t${note}` : ''}\n`);
}

function logError(log: WriteStream, lang: string, message: string, batchKeys: string[]): void {
    const ts = new Date().toISOString();
    log.write(`${ts}\tERROR\t${lang}\t${message}\t${batchKeys.join(',')}\n`);
}

interface FillContext {
    model: string;
    data: Data;
    filledOnly: Data;
    outputPath: string;
    filledOnlyPath: string;
    log: WriteStream;
    footer: StatusFooter;
    totalFilled: { count: number };
    overallStartT: number;
    overallMissing: number;
}

async function processBatch(
    ctx: FillContext,
    lang: string,
    langName: string,
    batchIndex: number,
    totalBatches: number,
    batchKeys: string[],
): Promise<BatchOutcome> {
    const batch: Record<string, string> = {};
    let skippedNoSource = 0;
    for (const key of batchKeys) {
        const src = getSourceValue(ctx.data, key, lang);
        if (src) batch[key] = src;
        else {
            skippedNoSource++;
            logError(ctx.log, lang, 'no_source_value', [key]);
        }
    }
    if (Object.keys(batch).length === 0) {
        return { filled: 0, failed: 0, skippedNoSource };
    }

    const prompt = buildPrompt(lang, langName, batch);

    process.stdout.write(
        `\n  ${C.bold(`Batch ${batchIndex}/${totalBatches}`)} ${C.dim(`(${Object.keys(batch).length} keys, lang=${lang})`)}\n`,
    );
    process.stdout.write(`  ${C.greenBold('Response:')}\n`);

    const batchT0 = Date.now();
    let responseTokens = 0;
    let responseChars = 0;
    ctx.footer.setProvider(() => {
        const elapsed = (Date.now() - batchT0) / 1000;
        const rate = elapsed > 0 ? responseTokens / elapsed : 0;
        const overallElapsed = (Date.now() - ctx.overallStartT) / 1000;
        return (
            `${C.cyan('⏱')}  ` +
            `${C.bold(elapsed.toFixed(1) + 's')}  ${C.gray('│')}  ` +
            `${C.bold(String(responseTokens))} tok  ${C.gray('│')}  ` +
            `${C.bold(rate.toFixed(1))} tok/s  ${C.gray('│')}  ` +
            `${C.bold((responseChars / 1024).toFixed(1) + 'KB')}  ${C.gray('│')}  ` +
            `${C.yellow(lang)} ${C.dim(`${batchIndex}/${totalBatches}`)}  ${C.gray('│')}  ` +
            `${C.greenBold(String(ctx.totalFilled.count))}/${ctx.overallMissing} filled  ${C.gray('│')}  ` +
            `total ${C.dim(fmtMs(Date.now() - ctx.overallStartT))}`
        );
    });
    ctx.footer.startTicker(150);

    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= MAX_BATCH_RETRIES + 1; attempt++) {
        responseTokens = 0;
        responseChars = 0;
        try {
            const result = await streamGenerate({
                model: ctx.model,
                prompt,
                format: 'json',
                think: false,
                onResponse: (chunk) => {
                    responseTokens++;
                    responseChars += chunk.length;
                    ctx.footer.write(chunk);
                },
            });
            ctx.footer.dispose();
            const jsonText = extractJSON(result.response);
            const parsed = JSON.parse(jsonText) as Record<string, unknown>;
            let filled = 0;
            let failed = 0;
            const langBucket = ctx.data[lang] ?? (ctx.data[lang] = {});
            const filledBucket = ctx.filledOnly[lang] ?? (ctx.filledOnly[lang] = {});
            for (const key of Object.keys(batch)) {
                const v = parsed[key];
                if (typeof v === 'string' && v.trim()) {
                    langBucket[key] = v;
                    filledBucket[key] = v;
                    logKey(ctx.log, lang, key, batch[key]!, v);
                    filled++;
                    ctx.totalFilled.count++;
                } else {
                    logError(ctx.log, lang, 'missing_in_response', [key]);
                    failed++;
                }
            }
            const elapsed = Date.now() - batchT0;
            process.stdout.write(
                `  ${C.green('✓')} batch ${batchIndex}/${totalBatches}: ` +
                    `${C.greenBold(String(filled))} filled` +
                    (failed ? `, ${C.red(String(failed))} failed` : '') +
                    (skippedNoSource ? `, ${C.yellow(String(skippedNoSource))} skipped (no source)` : '') +
                    ` ${C.dim(`(${fmtMs(elapsed)})`)}\n`,
            );
            return { filled, failed, skippedNoSource };
        } catch (e) {
            lastErr = e;
            ctx.footer.dispose();
            process.stdout.write(
                `  ${C.yellow('⚠')} batch ${batchIndex}/${totalBatches} attempt ${attempt} failed: ${(e as Error).message.slice(0, 120)}\n`,
            );
            if (attempt > MAX_BATCH_RETRIES) break;
            ctx.footer.setProvider(() => '');
            ctx.footer.startTicker(150);
        }
    }
    logError(ctx.log, lang, `batch_failed: ${(lastErr as Error)?.message ?? 'unknown'}`, batchKeys);
    return { filled: 0, failed: batchKeys.length, skippedNoSource };
}

async function saveData(outputPath: string, data: Data): Promise<void> {
    const tmp = `${outputPath}.tmp`;
    await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    const { rename } = await import('node:fs/promises');
    await rename(tmp, outputPath);
}

function printHeader(
    model: string,
    inputPath: string,
    outputPath: string,
    filledOnlyPath: string,
    logPath: string,
): void {
    process.stdout.write('\n');
    process.stdout.write(`  ${C.cyanBold('Translation Filler')}\n`);
    process.stdout.write(`  ${rule()}\n`);
    process.stdout.write(`  ${C.dim('Model       :')} ${model} ${C.dim('@')} ${DEFAULT_OLLAMA_URL}\n`);
    process.stdout.write(`  ${C.dim('Input       :')} ${inputPath}\n`);
    process.stdout.write(`  ${C.dim('Output      :')} ${outputPath}\n`);
    process.stdout.write(`  ${C.dim('Filled-only :')} ${filledOnlyPath}\n`);
    process.stdout.write(`  ${C.dim('Log         :')} ${logPath}\n`);
    process.stdout.write(`  ${C.dim('Batch       :')} ${BATCH_SIZE} keys/call`);
    if (KEY_LIMIT) process.stdout.write(C.dim(`  (key limit: ${KEY_LIMIT})`));
    process.stdout.write(`\n  ${rule()}\n\n`);
}

function printCoverage(analysis: MissingAnalysis): void {
    process.stdout.write(`  ${C.bold('Coverage')}\n`);
    const sortedLangs = [...analysis.langs].sort((a, b) => {
        const am = analysis.missingByLang[a]?.length ?? 0;
        const bm = analysis.missingByLang[b]?.length ?? 0;
        return bm - am;
    });
    for (const lang of sortedLangs) {
        const missing = analysis.missingByLang[lang]?.length ?? 0;
        const filled = analysis.totalKeys - missing;
        const pct = ((filled / analysis.totalKeys) * 100).toFixed(1);
        const label = `${lang.padEnd(6)} ${C.dim(`(${langDisplayName(lang)})`)}`.padEnd(40);
        const status =
            missing === 0
                ? C.green(`${filled}/${analysis.totalKeys}  ${pct}%`)
                : `${C.yellow(String(filled).padStart(4))}/${analysis.totalKeys}  ${pct}%  ${C.red(`(${missing} missing)`)}`;
        process.stdout.write(`    ${label}  ${status}\n`);
    }
    process.stdout.write(
        `\n  ${C.bold('Total missing:')} ${C.redBold(String(analysis.totalMissing))} values across ${
            sortedLangs.filter((l) => (analysis.missingByLang[l]?.length ?? 0) > 0).length
        } language(s)\n\n`,
    );
}

async function main(): Promise<void> {
    const { model, filePath } = parseArgs();
    const inputBase = basename(filePath, extname(filePath));
    const outputPath = resolve(dirname(filePath), `${inputBase}_filled.json`);
    const filledOnlyPath = resolve(dirname(filePath), `${inputBase}_filled_only.json`);
    const runId = process.env.TRANSLATE_RUN_ID;
    const tsLabel = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
    const logSuffix = runId ?? tsLabel;
    const logPath = resolve(LOGS_DIR, `${inputBase}_fill_${logSuffix}.log`);

    await mkdir(LOGS_DIR, { recursive: true });

    printHeader(model, filePath, outputPath, filledOnlyPath, logPath);

    const spinner = new Spinner();
    spinner.start('Reading input file');
    const raw = await readFile(filePath, 'utf8');
    const data = JSON.parse(raw) as Data;
    spinner.succeed(`Loaded ${(raw.length / 1024).toFixed(1)}KB, ${Object.keys(data).length} languages`);

    // If a prior partial output exists, merge its filled values back into `data` so
    // re-runs (explicit /translate-cli resume or just re-invocation) pick up where
    // the previous run stopped instead of re-translating already-filled keys.
    let resumedKeys = 0;
    try {
        const existingRaw = await readFile(outputPath, 'utf8');
        const existing = JSON.parse(existingRaw) as Data;
        for (const [lang, langData] of Object.entries(existing)) {
            const bucket = data[lang] ?? (data[lang] = {});
            for (const [k, v] of Object.entries(langData)) {
                if (typeof v === 'string' && v.trim() && (!bucket[k] || !bucket[k].trim())) {
                    bucket[k] = v;
                    resumedKeys++;
                }
            }
        }
        if (resumedKeys > 0) {
            process.stdout.write(
                `  ${C.cyan('↻')} resumed: merged ${C.bold(String(resumedKeys))} previously-filled values from ${outputPath}\n`,
            );
        }
    } catch {
        // no prior output — fresh run
    }

    // Accumulate filled-only entries across runs so the sidecar reflects everything
    // this script has ever produced for this input (not just the current invocation).
    const filledOnly: Data = {};
    try {
        const priorFilledRaw = await readFile(filledOnlyPath, 'utf8');
        const prior = JSON.parse(priorFilledRaw) as Data;
        for (const [lang, langData] of Object.entries(prior)) {
            const bucket = filledOnly[lang] ?? (filledOnly[lang] = {});
            for (const [k, v] of Object.entries(langData)) {
                if (typeof v === 'string' && v.trim()) bucket[k] = v;
            }
        }
    } catch {
        // no prior filled-only sidecar — fresh
    }

    const analysis = analyzeMissing(data);
    printCoverage(analysis);

    if (analysis.totalMissing === 0) {
        process.stdout.write(`  ${C.green('✓ Nothing to fill — all translations present.')}\n\n`);
        return;
    }

    // initial copy to outputPath so partial saves don't fight the input
    await saveData(outputPath, data);
    await saveData(filledOnlyPath, filledOnly);

    const log = createWriteStream(logPath, { flags: 'a' });
    log.write(
        `# fill log\n# run_id=${runId ?? '(adhoc)'}\n# started=${new Date().toISOString()}\n# model=${model}\n# input=${filePath}\n# output=${outputPath}\n# filled_only=${filledOnlyPath}\n# columns: timestamp\tlang\tkey\tsource_value\ttranslated_value [\tnote]\n`,
    );

    const footer = new StatusFooter();
    const totalFilled = { count: 0 };
    const overallStartT = Date.now();
    const ctx: FillContext = {
        model,
        data,
        filledOnly,
        outputPath,
        filledOnlyPath,
        log,
        footer,
        totalFilled,
        overallStartT,
        overallMissing: KEY_LIMIT ? Math.min(KEY_LIMIT, analysis.totalMissing) : analysis.totalMissing,
    };

    const perLang: Record<string, { filled: number; failed: number; skipped: number; elapsedMs: number }> = {};
    const langsToFill = analysis.langs.filter((l) => (analysis.missingByLang[l]?.length ?? 0) > 0);

    let processedKeys = 0;
    outer: for (const lang of langsToFill) {
        const missingKeys = analysis.missingByLang[lang] ?? [];
        const langName = langDisplayName(lang);
        const langStartT = Date.now();
        process.stdout.write(`\n  ${rule()}\n`);
        process.stdout.write(
            `  ${C.cyanBold(`▶ Filling ${lang}`)} ${C.dim(`(${langName}, ${missingKeys.length} missing)`)}\n`,
        );
        process.stdout.write(`  ${rule()}\n`);

        const totalBatches = Math.ceil(missingKeys.length / BATCH_SIZE);
        let langFilled = 0;
        let langFailed = 0;
        let langSkipped = 0;
        for (let i = 0; i < missingKeys.length; i += BATCH_SIZE) {
            if (KEY_LIMIT !== undefined && processedKeys >= KEY_LIMIT) {
                process.stdout.write(`  ${C.yellow(`⚠ FILL_KEY_LIMIT (${KEY_LIMIT}) reached — stopping early`)}\n`);
                break outer;
            }
            const remainingLimit = KEY_LIMIT === undefined ? Infinity : KEY_LIMIT - processedKeys;
            const sliceEnd = Math.min(i + BATCH_SIZE, missingKeys.length, i + remainingLimit);
            const batchKeys = missingKeys.slice(i, sliceEnd);
            const batchIndex = Math.floor(i / BATCH_SIZE) + 1;
            const outcome = await processBatch(ctx, lang, langName, batchIndex, totalBatches, batchKeys);
            langFilled += outcome.filled;
            langFailed += outcome.failed;
            langSkipped += outcome.skippedNoSource;
            processedKeys += batchKeys.length;
            await saveData(outputPath, data);
            await saveData(filledOnlyPath, filledOnly);
        }
        perLang[lang] = {
            filled: langFilled,
            failed: langFailed,
            skipped: langSkipped,
            elapsedMs: Date.now() - langStartT,
        };
        process.stdout.write(
            `\n  ${C.greenBold(`▣ ${lang}`)}: ${C.greenBold(String(langFilled))} filled` +
                (langFailed ? `, ${C.red(String(langFailed))} failed` : '') +
                (langSkipped ? `, ${C.yellow(String(langSkipped))} skipped` : '') +
                ` ${C.dim(`(${fmtMs(Date.now() - langStartT)})`)}\n`,
        );
    }

    footer.dispose();
    log.write(`# completed=${new Date().toISOString()}\n# total_filled=${totalFilled.count}\n`);
    log.end();

    const totalMs = Date.now() - overallStartT;
    process.stdout.write(`\n  ${rule()}\n`);
    process.stdout.write(
        `  ${C.greenBold('✓ Done')} ${C.dim(`in ${fmtMs(totalMs)} — filled ${totalFilled.count}/${ctx.overallMissing} keys`)}\n`,
    );
    process.stdout.write(`  ${rule()}\n`);
    process.stdout.write(`  ${C.bold('Per-language results')}\n`);
    for (const [lang, r] of Object.entries(perLang)) {
        const label = `${lang.padEnd(6)} ${C.dim(`(${langDisplayName(lang)})`)}`.padEnd(40);
        process.stdout.write(
            `    ${label}  ${C.greenBold(String(r.filled).padStart(4))} filled` +
                (r.failed ? `  ${C.red(`${r.failed} failed`)}` : '') +
                (r.skipped ? `  ${C.yellow(`${r.skipped} skipped`)}` : '') +
                `  ${C.dim(fmtMs(r.elapsedMs))}\n`,
        );
    }
    process.stdout.write(`  ${C.dim('Output      :')} ${outputPath}\n`);
    process.stdout.write(`  ${C.dim('Filled-only :')} ${filledOnlyPath}\n`);
    process.stdout.write(`  ${C.dim('Log         :')} ${logPath}\n`);
    process.stdout.write(`  ${rule()}\n\n`);
}

main().catch((e) => {
    process.stdout.write(CLR_LINE);
    process.stdout.write('\n');
    console.error(formatError(e));
    process.exit(1);
});
