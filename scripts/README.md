# scripts/ — Translation tooling

A small, offline-friendly translation pipeline that talks to a local
[Ollama](https://ollama.ai) server. Two workflows:

1. **Generate** — turn messy source text into a clean multi-language JSON.
2. **Fill** — take an existing translation JSON and complete every empty value
   in every language.

Everything is invoked from `yarn` scripts. The interactive launcher
(`yarn translate-cli`) wraps both workflows behind a menu.

---

## Quick start

```bash
# Make sure Ollama is reachable
curl http://172.25.80.1:11434/api/tags    # adjust if your host differs

# Interactive launcher (recommended)
yarn translate-cli

# Or call the workflows directly
yarn translate       <model> <input-file>          <name-tag>
yarn translate-fill  <model> <translation-json>
```

The launcher fetches the available Ollama models, lets you pick an input file
(or paste one inline), and runs the chosen workflow with a live token meter.

---

## Yarn scripts

| Command                  | What it does                                                                  |
| ------------------------ | ----------------------------------------------------------------------------- |
| `yarn translate-cli`     | Interactive menu — Generate / Fill / Resume a previous run.                   |
| `yarn translate`         | Direct call to `generate-translation.ts` (messy text → multilingual JSON).    |
| `yarn translate-fill`    | Direct call to `fill-translations.ts` (complete empty values, batch by batch).|

All three are defined in the root `package.json` and run via
`ts-node/esm` — no build step needed.

---

## Workflow 1 — Generate

`scripts/generate-translation.ts`

Reads a messy source file (English notes, OCR’d copy, half-translated JSON,
etc.), feeds it through the prompt at `scripts/prompt/translations.plan.md`,
and writes a normalized JSON like:

```json
{
  "en": { "dashboard.title": "Dashboard", ... },
  "bn": { "dashboard.title": "ড্যাশবোর্ড", ... },
  "fr": { "dashboard.title": "Tableau de bord", ... },
  ...
}
```

### Direct invocation

```bash
yarn translate gemma4:latest ./scripts/inputs/1.txt app-settings
```

| Arg          | Meaning                                                                |
| ------------ | ---------------------------------------------------------------------- |
| `<model>`    | Ollama model name (e.g. `gemma4:latest`, `gemma4:31b`).                |
| `<input>`    | Full or relative path to the source text.                              |
| `<name-tag>` | Tag inserted into the output filename.                                 |

Output is written to:

```
scripts/generate/<input-base>_<tag>_translation.json
```

The live "Response:" section in the terminal is **incrementally pretty-printed**
as JSON streams from the model — open/close braces, commas and colons are
reflowed in real time, so you can read along while it generates.

### Through the launcher

`yarn translate-cli → ▶ Generate a new translation JSON` then:

- Pick a model (auto-fetched from Ollama).
- Pick an input file from `scripts/inputs/`, **or** paste content inline.
- Pick a tag for the output filename (suggested from the input name and from
  previous runs).

---

## Workflow 2 — Fill

`scripts/fill-translations.ts`

Takes a translation JSON that has gaps and fills them, language by language,
batch by batch. The English value (or any other present language) is used as
the source; the model is asked to produce values for the missing keys in the
target language.

### Direct invocation

```bash
yarn translate-fill gemma4:31b ./scripts/outputs/AcusoloMobileApp.json
```

| Arg            | Meaning                                                        |
| -------------- | -------------------------------------------------------------- |
| `<model>`      | Ollama model name.                                             |
| `<file-path>`  | A JSON file shaped `{ "<lang>": { "<key>": "<value>" } }`.     |

Outputs (written next to the input):

- `<base>_filled.json` — the full file with gaps now filled.
- `<base>_filled_only.json` — a sidecar containing only the values this run
  produced. Accumulates across runs.
- `scripts/logs/<base>_fill_<runId|timestamp>.log` — tab-separated audit log of
  every key touched (source value, translated value, errors, retries).

### Resume behavior

If `<base>_filled.json` already exists, the script merges its filled values
back into the working set before starting. That means re-running on the same
file picks up where the previous run stopped — already-translated keys aren’t
re-translated.

### Environment knobs

| Variable             | Default                  | Effect                                       |
| -------------------- | ------------------------ | -------------------------------------------- |
| `FILL_BATCH_SIZE`    | `25`                     | Keys per Ollama call.                        |
| `FILL_KEY_LIMIT`     | _unset_                  | Cap total keys filled this run (smoke test). |

---

## Workflow 3 — Resume

The launcher records every run under `scripts/state/<runId>.json`. From the
menu, `↻ Resume / re-run a previous run` lists them with their status
(`completed`, `interrupted`, `failed`) and lets you re-run with the same
model + input + tag.

For Fill runs this composes cleanly with the resume behavior described above:
the script picks up exactly where it left off.

---

## The interactive launcher

`scripts/translate-cli.ts` — invoked via `yarn translate-cli`.

Built on `@inquirer/prompts` (select / confirm) and a custom multiline input
helper (`multilineInput` in `lib/ui.ts`) used for inline paste.

### Multiline input — the inline paste prompt

This is the “Paste custom content” option under Generate. Behavior matches
Claude Code / Cursor's chat input:

- **Enter** → submit
- **Shift+Enter** → insert a new line
- **Right-click / Ctrl+Shift+V** → paste (multi-line preserved; only `\r\n`
  and `\r` are normalized to `\n`)
- **←/→/↑/↓**, **Home/End**, **Backspace**, **Ctrl+U**, **Ctrl+K** → standard editing
- **Ctrl+C** → cancel

Under the hood it enables two terminal features:

- **`xterm modifyOtherKeys` level 2** (`\x1b[>4;2m`) so Shift+Enter is reported
  distinctly from Enter (`\x1b[27;2;13~` / CSI-u `\x1b[13;2u`).
- **bracketed paste mode** (`\x1b[?2004h`) so embedded newlines in a paste
  never look like an Enter keystroke.

On exit, both modes are explicitly reset (`\x1b[?2004l`, `\x1b[>4;0m`) and the
data listener is removed, so the next inquirer `(Y/n)` prompt sees a clean
terminal — empty Enter on a `(Y/n)` defaults to **Yes** as expected.

Submitted content is saved to `scripts/inputs/custom_<timestamp>.txt` so it
shows up in the file picker next time.

---

## Directory layout

```
scripts/
├── README.md                    ← you are here
├── translate-cli.ts             ← interactive launcher (yarn translate-cli)
├── generate-translation.ts      ← Generate workflow (yarn translate)
├── fill-translations.ts         ← Fill workflow (yarn translate-fill)
│
├── prompt/
│   └── translations.plan.md     ← system prompt used by Generate
│
├── lib/
│   ├── ollama.ts                ← streamGenerate() + extractJSON() against Ollama
│   ├── state.ts                 ← per-run state files (for resume)
│   └── ui.ts                    ← colors, spinner, status footer, multilineInput
│
├── inputs/                      ← source text for Generate (.txt)
├── generate/                    ← Generate outputs (<base>_<tag>_translation.json)
├── outputs/                     ← Fill inputs/outputs (full JSON files)
├── logs/                        ← Fill audit logs (TSV)
└── state/                       ← Run state files used by Resume
```

The four data directories (`inputs/`, `generate/`, `outputs/`, `logs/`,
`state/`) are auto-created on first use.

---

## Environment variables

| Variable             | Default                          | Used by                  |
| -------------------- | -------------------------------- | ------------------------ |
| `OLLAMA_URL`         | `http://172.25.80.1:11434`       | All workflows.           |
| `OLLAMA_TIMEOUT_MS`  | `1800000` (30 min)               | Generate.                |
| `FILL_BATCH_SIZE`    | `25`                             | Fill.                    |
| `FILL_KEY_LIMIT`     | _unset_                          | Fill (smoke tests).      |
| `TRANSLATE_RUN_ID`   | _set by launcher_                | Fill (log filename tag). |
| `NO_COLOR`           | _unset_                          | All workflows.           |

---

## Output JSON shape

```json
{
  "en":  { "<key>": "<English value>"   },
  "bn":  { "<key>": "<Bangla value>"    },
  "fr":  { "<key>": "<French value>"    },
  "es":  { "<key>": "<Spanish value>"   },
  "de":  { "<key>": "<German value>"    },
  "it":  { "<key>": "<Italian value>"   },
  "nl":  { "<key>": "<Dutch value>"     },
  "pt":  { "<key>": "<Portuguese>"      },
  "ja":  { "<key>": "<Japanese>"        },
  "ar":  { "<key>": "<Arabic>"          }
}
```

Default language set is locked by `scripts/prompt/translations.plan.md`. Keys
follow the rules in that prompt: short dot-separated camelCase identifiers
(e.g. `dashboard.title`, `feedback.cinematic`) — never raw sentences.

Files are written with `JSON.stringify(parsed, null, 2)` so they're 2-space
indented on disk. The streaming terminal display is reflowed live by the
incremental pretty-printer in `generate-translation.ts`.

---

## Tips

- **Pick a thinking model** (e.g. `gemma4` with `think: true`) for Generate —
  the spinner shows a "Thinking…" phase while the model plans key names, then
  switches to a streaming "Response:" once it starts emitting JSON.
- **Smaller batches help on weaker models** — drop `FILL_BATCH_SIZE` to `10`
  if you’re hitting JSON-parse failures.
- **The fill audit log is TSV**: `timestamp\tlang\tkey\tsource\ttranslated`.
  Pipe it through `column -t -s $'\t'` if you want to eyeball it.
- **Ctrl+C is safe during Fill** — the working JSON is saved after every batch,
  so the next run resumes cleanly.
- **`NO_COLOR=1`** strips all ANSI styling if you're piping output into a file
  or another tool.
