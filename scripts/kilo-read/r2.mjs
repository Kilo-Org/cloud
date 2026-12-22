import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { integerOption, parseCommandArgs, stringifyForDisplay } from './args.mjs';
import internalReadProxyCliContract from '../../packages/sts-contracts/src/internal-read-proxy-cli.json' with { type: 'json' };

const OPERATIONS = {
  ls: { path: internalReadProxyCliContract.paths.r2List, flags: ['prefix', 'cursor', 'limit'] },
  head: { path: internalReadProxyCliContract.paths.r2Head, flags: [] },
  get: {
    path: internalReadProxyCliContract.paths.r2Get,
    flags: ['offset', 'length', 'output'],
  },
};

const R2_OPTIONS = {
  prefix: { type: 'string' },
  cursor: { type: 'string' },
  limit: { type: 'string' },
  offset: { type: 'string' },
  length: { type: 'string' },
  output: { type: 'string', short: 'o' },
  json: { type: 'boolean' },
  origin: { type: 'string' },
  service: { type: 'string' },
};

const MAX_GET_LENGTH = internalReadProxyCliContract.bounds.r2.maxGetLength;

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
      'kilo-read r2 get <bucket> <key> [--offset o] [--length l] [-o file] [--json]',
    ],
    clientTimeoutMs: () => 45_000,
    parseArgs(args, defaultOrigin) {
      const { values, positionals, origin } = parseCommandArgs(args, defaultOrigin, {
        options: R2_OPTIONS,
      });
      const [operation, bucket, key] = positionals;
      if (!Object.hasOwn(OPERATIONS, operation)) {
        throw new Error('Usage: kilo-read r2 <ls|head|get> <bucket> [key]');
      }
      const { path, flags } = OPERATIONS[operation];
      for (const flag of ['prefix', 'cursor', 'limit', 'offset', 'length', 'output']) {
        if (values[flag] !== undefined && !flags.includes(flag)) {
          throw new Error(`Unknown option for r2 ${operation}: --${flag}`);
        }
      }
      if (positionals.length !== (operation === 'ls' ? 2 : 3) || positionals.some(arg => !arg)) {
        throw new Error(
          operation === 'ls' ? 'A bucket is required.' : 'A bucket and key are required.'
        );
      }
      if (values.output === '') throw new Error('-o requires a file path.');
      const payload = { bucket };
      if (key !== undefined) payload.key = key;
      if (values.prefix !== undefined) payload.prefix = values.prefix;
      if (values.cursor !== undefined) payload.cursor = values.cursor;
      if (values.limit !== undefined) {
        payload.limit = integerOption(values.limit, 'limit', {
          min: internalReadProxyCliContract.bounds.r2.minListLimit,
          max: internalReadProxyCliContract.bounds.r2.maxListLimit,
        });
      }
      if (values.offset !== undefined) {
        payload.offset = integerOption(values.offset, 'offset', {
          min: 0,
          max: Number.MAX_SAFE_INTEGER,
        });
      }
      if (values.length !== undefined) {
        payload.length = integerOption(values.length, 'length', { min: 1, max: MAX_GET_LENGTH });
      }
      return {
        origin,
        service: values.service,
        format: 'json',
        path,
        payload,
        output: values.output,
      };
    },
    async run(opts, client, stdout) {
      const result = await client.post(opts.path, opts.payload);
      if (opts.output === undefined) {
        stdout.write(`${stringifyForDisplay(result, stdout)}\n`);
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
