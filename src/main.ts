#!/usr/bin/env node
import { runCli } from './cli/cli.js';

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
});
// Setting the code, instead of exiting, lets piped output finish.
if (code !== null) process.exitCode = code;
