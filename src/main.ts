#!/usr/bin/env node
import { runCli } from './cli/cli.js';
import { commandName } from './cli/command-name.js';

if (Number.parseInt(process.versions.node, 10) < 24) {
  process.stderr.write(`Terratrim needs Node 24 or later. This is ${process.version}\n`);
  process.exit(1);
}

// Closing the pipe early, as `terratrim scan | head` does, is not an error.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

const code = await runCli(process.argv.slice(2), {
  env: process.env,
  cwd: process.cwd(),
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  isTty: process.stdout.isTTY === true,
  columns: process.stdout.columns,
  command: commandName(process.argv[1] ?? '', process.cwd()),
});
// Setting the code, instead of exiting, lets piped output finish.
if (code !== null) process.exitCode = code;
