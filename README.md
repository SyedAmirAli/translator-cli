# Translator CLI

Local translation tooling for generating and completing multilingual UI JSON files with an Ollama model.

The main workspace is `./scripts`. It includes an interactive launcher, direct generate/fill commands, prompts, shared CLI helpers, and ignored working folders for local input/output data.

## Setup

```bash
yarn install
```

Make sure Ollama is reachable before running translation commands. By default the scripts use:

```bash
http://172.25.80.1:11434
```

Override it when needed:

```bash
OLLAMA_URL=http://localhost:11434 yarn translate-cli
```

## Translation Commands

These commands are defined in `package.json`.

```bash
yarn translate-cli
```

Starts the interactive menu for generating a new translation JSON, filling missing values in an existing JSON file, or resuming a previous run.

```bash
yarn translate <model> <input-file> <name-tag>
```

Runs `scripts/generate-translation.ts`. It reads a messy source text file and writes a normalized translation JSON to `scripts/generate/`.

Example:

```bash
yarn translate gemma4:latest ./scripts/inputs/1.txt app-settings
```

```bash
yarn translate-fill <model> <translation-json>
```

Runs `scripts/fill-translations.ts`. It reads an existing translation JSON, fills missing language values batch by batch, and writes filled output next to the input file.

Example:

```bash
yarn translate-fill gemma4:31b ./scripts/outputs/AcusoloMobileApp.json
```

## Project Commands

The repository also keeps the starter API and general TypeScript commands available:

```bash
yarn dev                  # run the Fastify API with reload
yarn dev:cli -- --help    # run the general CLI in TypeScript
yarn build                # compile TypeScript to dist/
yarn start                # run the compiled API
yarn cli                  # run the compiled CLI
yarn typecheck            # type-check src/ and scripts/
yarn lint                 # run ESLint
yarn format               # run Prettier
```

## scripts Layout

```text
scripts/
├── README.md
├── translate-cli.ts
├── generate-translation.ts
├── fill-translations.ts
├── lib/
├── prompt/
├── inputs/
├── generate/
├── outputs/
├── logs/
└── state/
```

`scripts/README.md` has the detailed workflow notes for the translation tools.

## Generated Data

The data folders are kept in git with `.gitkeep`, but their local contents are ignored:

- `scripts/inputs/`
- `scripts/generate/`
- `scripts/outputs/`
- `scripts/logs/`
- `scripts/state/`

Use these folders freely for local files, generated JSON, logs, and resume state without committing run-specific data.
