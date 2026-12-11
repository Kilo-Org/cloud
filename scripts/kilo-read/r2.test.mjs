import assert from 'node:assert/strict';
import fs, {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { main } from '../kilo-read.mjs';

const origin = 'http://127.0.0.1:8828';
const bucket = 'cloud-agent-runtime';
const token = ['kilo', 'irp', 'r2', 'A'.repeat(43)].join('_');

function fixture(t, body = { status: 'ok' }) {
  const variable = 'KILO_READ_LOCAL_R2_TOKEN';
  const before = process.env[variable];
  process.env[variable] = token;
  t.after(() => {
    if (before === undefined) delete process.env[variable];
    else process.env[variable] = before;
  });
  const writes = [];
  const calls = [];
  return {
    writes,
    calls,
    run: (...args) =>
      main(
        ['r2', ...args, '--origin', origin],
        async (url, init) => {
          calls.push({ url, init });
          return Response.json(body);
        },
        { write: chunk => writes.push(chunk) }
      ),
  };
}

test('r2 ls sends only the local R2 token and preserves opaque prefix and cursor values', async t => {
  const { run, calls, writes } = fixture(t, { status: 'ok', nextCursor: 'new+==' });
  await run('ls', bucket, '--prefix=--json a/b', '--cursor', 'old+/=', '--limit', '11');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${origin}/v1/r2/list`);
  assert.equal(calls[0].init.headers.authorization, `Bearer ${token}`);
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    bucket,
    prefix: '--json a/b',
    cursor: 'old+/=',
    limit: 11,
  });
  assert.equal(JSON.parse(writes.join('')).nextCursor, 'new+==');
});

test('r2 consumes a dash-prefixed --prefix value verbatim and rejects duplicate flags', async t => {
  const { run, calls } = fixture(t);
  await run('ls', bucket, '--prefix', '-foo');
  assert.deepEqual(JSON.parse(calls[0].init.body), { bucket, prefix: '-foo' });
  await assert.rejects(
    run('ls', bucket, '--prefix', 'a', '--prefix', 'b'),
    /Duplicate option: --prefix/
  );
  assert.equal(calls.length, 1);
});

test('r2 accepts --json and still emits JSON', async t => {
  const { run, calls, writes } = fixture(t, { status: 'ok', nextCursor: 'new+==' });
  await run('ls', bucket, '--json');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${origin}/v1/r2/list`);
  assert.equal(JSON.parse(writes.join('')).nextCursor, 'new+==');
});

test('r2 head preserves a key with spaces and rejects wrong-operation flags without a request', async t => {
  const { run, calls } = fixture(t);
  await run('head', bucket, 'folder/a b');
  assert.equal(calls[0].url, `${origin}/v1/r2/head`);
  assert.deepEqual(JSON.parse(calls[0].init.body), { bucket, key: 'folder/a b' });
  await assert.rejects(run('head', bucket, 'key', '--length', '1'), /Unknown option/);
  await assert.rejects(run('get', bucket, 'key', '--length', '0'), /--length must be an integer/);
  await assert.rejects(
    run('get', bucket, 'key', '--offset', '9007199254740992'),
    /--offset must be an integer/
  );
  assert.equal(calls.length, 1);
});

test('r2 get writes exact bytes privately and never replaces an existing path', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kilo-read-r2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'object.bin');
  const symlink = join(dir, 'symlink.bin');
  const missing = join(dir, 'missing.bin');
  const dangling = join(dir, 'dangling.bin');
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  const { run, calls, writes } = fixture(t, {
    status: 'ok',
    offset: 2,
    size: 9,
    length: 4,
    bodyBase64: 'AID/Bw==',
  });
  await run('get', bucket, 'obj', '--offset', '2', '--length', '4', '-o', target);
  assert.equal(calls[0].url, `${origin}/v1/r2/get`);
  assert.deepEqual(JSON.parse(calls[0].init.body), { bucket, key: 'obj', offset: 2, length: 4 });
  assert.deepEqual(readFileSync(target), Buffer.of(0, 128, 255, 7));
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(writes, []);
  assert.deepEqual(
    stderr.mock.calls.map(call => call.arguments[0]),
    ['wrote 4 bytes (2..6) of 9; object truncated — pass --offset/--length to fetch more\n']
  );

  writeFileSync(target, 'preserve');
  symlinkSync(target, symlink);
  symlinkSync(missing, dangling);
  for (const path of [target, symlink, dangling]) {
    await assert.rejects(run('get', bucket, 'obj', '-o', path), { code: 'EEXIST' });
  }
  assert.equal(stderr.mock.callCount(), 1);
  assert.equal(readFileSync(target, 'utf8'), 'preserve');
  assert.throws(() => readFileSync(missing), { code: 'ENOENT' });
  assert.deepEqual(readdirSync(dir).sort(), ['dangling.bin', 'object.bin', 'symlink.bin']);
});

test('r2 get writes the full object without a truncation notice', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kilo-read-r2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'object.bin');
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  const { run } = fixture(t, { status: 'ok', offset: 0, size: 1, length: 1, bodyBase64: 'YQ==' });
  await run('get', bucket, 'obj', '-o', target);
  assert.equal(readFileSync(target, 'utf8'), 'a');
  assert.equal(stderr.mock.callCount(), 0);
});

test('r2 get cleans up a failed partial write without publishing the destination', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kilo-read-r2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'object.bin');
  t.mock.method(fs, 'writeFileSync', (fd, bytes) => {
    fs.writeSync(fd, bytes.subarray(0, 1));
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  });
  const { run } = fixture(t, { status: 'ok', offset: 0, size: 2, length: 2, bodyBase64: 'YWI=' });
  await assert.rejects(run('get', bucket, 'obj', '-o', target), { code: 'ENOSPC' });
  assert.deepEqual(readdirSync(dir), []);
});

test('r2 get refuses an invalid base64 body without creating the output file', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kilo-read-r2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'object.bin');
  const { run } = fixture(t, { status: 'ok', length: 1, bodyBase64: 'not valid' });
  await assert.rejects(run('get', bucket, 'obj', '-o', target), /invalid object body/);
  assert.throws(() => readFileSync(target), { code: 'ENOENT' });
});
