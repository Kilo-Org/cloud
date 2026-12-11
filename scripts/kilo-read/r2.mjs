import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';

const OPERATIONS = {
  ls: {
    path: '/v1/r2/list',
    options: { prefix: { type: 'string' }, cursor: { type: 'string' }, limit: { type: 'string' } },
  },
  head: { path: '/v1/r2/head', options: {} },
  get: {
    path: '/v1/r2/get',
    options: {
      offset: { type: 'string' },
      length: { type: 'string' },
      output: { type: 'string', short: 'o' },
    },
  },
};

const MAX_GET_LENGTH = 1_048_576;

function integerFlag(name, value, min, max) {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`--${name} must be an integer from ${min} to ${max}.`);
  }
  return parsed;
}

function writeNewFile(path, result) {
  const encoded = result.bodyBase64;
  if (
    typeof encoded !== 'string' ||
    encoded.length > Math.ceil(MAX_GET_LENGTH / 3) * 4 ||
    encoded.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)
  ) {
    throw new Error('The proxy returned an invalid object body.');
  }
  const bytes = Buffer.from(encoded, 'base64');
  const { offset, size, length } = result;
  if (
    bytes.length !== length ||
    bytes.length > MAX_GET_LENGTH ||
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(size) ||
    offset < 0 ||
    length > size - offset
  ) {
    throw new Error('The proxy returned invalid object bounds.');
  }

  const dir = dirname(path);
  const tempPath = join(dir, `.kilo-read-${randomBytes(16).toString('hex')}.tmp`);
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_RDONLY, O_DIRECTORY } = fs.constants;
  const fd = fs.openSync(tempPath, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.linkSync(tempPath, path);
  } finally {
    fs.unlinkSync(tempPath);
  }
  try {
    const dirFd = fs.openSync(dir, O_RDONLY | O_DIRECTORY);
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    // Not all filesystems support directory fsync. The complete file is already published.
  }
}

const R2_COMMANDS = {
  r2: {
    service: 'r2',
    usage: [
      'kilo-read r2 ls <bucket> [--prefix p] [--cursor c] [--limit n]',
      'kilo-read r2 head <bucket> <key>',
      'kilo-read r2 get <bucket> <key> [--offset o] [--length l] [-o file]',
    ],
    clientTimeoutMs: () => 45_000,
    parseArgs(args, defaultOrigin) {
      const [operation, ...argsForOperation] = args;
      if (!Object.hasOwn(OPERATIONS, operation)) {
        throw new Error('Usage: kilo-read r2 <ls|head|get> <bucket> [key]');
      }
      const { options, path } = OPERATIONS[operation];
      const { values, positionals } = parseArgs({
        args: argsForOperation,
        allowPositionals: true,
        options: { ...options, origin: { type: 'string' }, service: { type: 'string' } },
      });
      if (positionals.length !== (operation === 'ls' ? 1 : 2) || positionals.some(arg => !arg)) {
        throw new Error(
          operation === 'ls' ? 'A bucket is required.' : 'A bucket and key are required.'
        );
      }
      if (values.output === '') throw new Error('-o requires a file path.');
      const [bucket, key] = positionals;
      const payload = { bucket };
      if (key !== undefined) payload.key = key;
      if (values.prefix !== undefined) payload.prefix = values.prefix;
      if (values.cursor !== undefined) payload.cursor = values.cursor;
      if (values.limit !== undefined) payload.limit = integerFlag('limit', values.limit, 1, 1000);
      if (values.offset !== undefined) {
        payload.offset = integerFlag('offset', values.offset, 0, Number.MAX_SAFE_INTEGER);
      }
      if (values.length !== undefined) {
        payload.length = integerFlag('length', values.length, 1, MAX_GET_LENGTH);
      }
      return {
        origin: values.origin ?? defaultOrigin,
        service: values.service,
        path,
        payload,
        output: values.output,
      };
    },
    async run(opts, client, stdout) {
      const result = await client.post(opts.path, opts.payload);
      if (opts.output === undefined) {
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      writeNewFile(opts.output, result);
      const { offset, size, length } = result;
      if (length < size) {
        process.stderr.write(
          `wrote ${length} bytes (${offset}..${offset + length}) of ${size}; object truncated — pass --offset/--length to fetch more\n`
        );
      }
    },
  },
};

export { R2_COMMANDS };
