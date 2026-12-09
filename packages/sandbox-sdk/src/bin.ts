#!/usr/bin/env node
import { runCli } from './cli.js';

const stop = new AbortController();
process.once('SIGINT', () => stop.abort(new Error('Canceled')));
process.once('SIGTERM', () => stop.abort(new Error('Canceled')));

function write(stream: NodeJS.WriteStream, value: string | Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(value, error => (error ? reject(error) : resolve()));
  });
}

process.exitCode = await runCli(process.argv.slice(2), {
  env: process.env,
  signal: stop.signal,
  fetch: (input, init) => globalThis.fetch(input, init),
  stdout: value => write(process.stdout, value),
  stderr: value => write(process.stderr, value),
});
