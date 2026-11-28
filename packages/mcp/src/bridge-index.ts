import { loadBridgeConfig, runBridge } from './bridge';

const log = (line: string) => void process.stderr.write(`${line}\n`);

try {
  const config = loadBridgeConfig(process.env);
  // The client closed the pipe: nobody is left to answer.
  process.stdout.on('error', () => process.exit(0));
  void runBridge(config, process.stdin, process.stdout, log);
} catch (error) {
  // loadBridgeConfig's texts are fixed; none repeats the URL or token.
  const detail = error instanceof Error ? error.message : 'Unexpected error';
  log(`actual-mcp-bridge: ${detail}`);
  process.exit(1);
}
