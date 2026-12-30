/* Runs the extension's typecheck, lint and unit tests concurrently.
   Builds @kilocode/trpc declarations first unless already built so concurrent
   checks never race declaration generation. */
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXTENSION_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../apps/extension');

const prefixLines = (name, stream) => {
  let buffered = '';
  const flush = line => {
    if (line.trimStart().startsWith('::')) {
      stream.write(`${line}\n`);
      return;
    }
    stream.write(`[${name}] ${line}\n`);
  };
  return {
    end() {
      if (buffered.length > 0) {
        flush(buffered);
      }
      buffered = '';
    },
    write(chunk) {
      buffered += chunk;
      const lines = buffered.split('\n');
      buffered = lines.pop();
      for (const line of lines) {
        flush(line);
      }
    },
  };
};

const run = (name, args, env) =>
  new Promise(resolve => {
    const child = spawn('pnpm', args, {
      cwd: EXTENSION_DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = prefixLines(name, process.stdout);
    const err = prefixLines(name, process.stderr);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => out.write(chunk));
    child.stderr.on('data', chunk => err.write(chunk));
    let settled = false;
    const finish = code => {
      if (settled) {
        return;
      }
      settled = true;
      out.end();
      err.end();
      resolve({ code, name });
    };
    child.on('error', error => {
      process.stderr.write(`verify: ${name} could not start: ${error.message}\n`);
      finish(1);
    });
    child.on('close', code => finish(code ?? 1));
  });

async function main() {
  const env = { ...process.env };
  if (env.KILO_TYPECHECK_TRPC_BUILT !== '1') {
    const built = await run('trpc', ['--filter', '@kilocode/trpc', 'build'], env);
    if (built.code !== 0) {
      process.stderr.write('verify: @kilocode/trpc build failed\n');
      process.exitCode = built.code || 1;
      return;
    }
    env.KILO_TYPECHECK_TRPC_BUILT = '1';
  }

  const results = await Promise.all([
    run('typecheck', ['run', 'typecheck'], env),
    run('lint', ['run', 'lint'], env),
    run('test', ['run', 'test'], env),
  ]);
  const failed = results.filter(result => result.code !== 0);
  for (const result of failed) {
    process.stderr.write(`verify: ${result.name} failed with status ${result.code}\n`);
  }
  process.exitCode = failed.length > 0 ? failed[0].code || 1 : 0;
}

await main();
