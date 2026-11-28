import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { ensurePrivateDir, loadConfig } from './config';
import { closeBudget } from './connection';
import { runStdio } from './loader';
import { registerShutdown } from './shutdown';
import { redirectConsoleToStderr } from './stdio';

async function main() {
  redirectConsoleToStderr();

  // Config and data directory errors still stop the start (design D1).
  const config = loadConfig(process.env, process.argv.slice(2));
  ensurePrivateDir(config.dataDir);
  const { server, stop } = await runStdio(config, new StdioServerTransport());
  server.server.onclose = registerShutdown(async () => {
    stop();
    await closeBudget();
  });
}

main().catch(error => {
  // Every error thrown above has fixed text; none echoes a credential or URL.
  const detail = error instanceof Error ? error.message : 'Unexpected error';
  process.stderr.write(`actual-mcp: ${detail}\n`);
  process.exit(1);
});
