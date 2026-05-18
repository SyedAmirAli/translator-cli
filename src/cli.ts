import { stat } from 'node:fs/promises';
import { Command } from 'commander';
import { fetchWithTimeout } from './lib/http.js';
import { streamOllamaGenerate } from './lib/ollama.js';

const program = new Command();

program.name('simplelocalize').description('Backend utility CLI').version('0.1.0');

program
  .command('fs:stat')
  .argument('<path>', 'file path')
  .description('Print file metadata as JSON')
  .action(async (filePath: string) => {
    const file = await stat(filePath);
    console.log(
      JSON.stringify(
        {
          size: file.size,
          createdAt: file.birthtime.toISOString(),
          updatedAt: file.mtime.toISOString(),
        },
        null,
        2,
      ),
    );
  });

program
  .command('http:get')
  .argument('<url>', 'URL to fetch')
  .description('Fetch a URL and print the response body')
  .action(async (url: string) => {
    const response = await fetchWithTimeout(url);
    console.log(await response.text());
  });

program
  .command('ai:stream')
  .argument('<prompt>', 'prompt for local Ollama')
  .option('-m, --model <model>', 'Ollama model name')
  .description('Stream a local Ollama response into the terminal')
  .action(async (prompt: string, options: { model?: string }) => {
    for await (const token of streamOllamaGenerate({ prompt, model: options.model })) {
      process.stdout.write(token);
    }
    process.stdout.write('\n');
  });

await program.parseAsync();
