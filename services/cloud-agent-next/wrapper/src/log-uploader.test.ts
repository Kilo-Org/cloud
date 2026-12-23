import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTarStream, validateTarArchiveEntry } from './log-uploader.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function readStream(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    length += value.byteLength;
  }
  return Buffer.concat(chunks, length);
}

async function extractTarGz(body: Buffer, root: string): Promise<Map<string, string>> {
  const destination = path.join(root, 'extracted');
  await mkdir(destination, { recursive: true });
  execFileSync('tar', ['xzf', '-', '-C', destination], { input: body });
  const entries = await readdir(destination, { recursive: true, withFileTypes: true });
  const files = new Map<string, string>();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const filePath = path.join(entry.parentPath, entry.name);
    files.set(path.relative(destination, filePath), await readFile(filePath, 'utf8'));
  }
  return files;
}

describe('validateTarArchiveEntry and createTarStream', () => {
  it('rejects leading-dash names, path traversal, absolute paths, backslashes, NUL bytes, and empty segments', () => {
    const invalidNames = [
      '',
      '-',
      '--checkpoint=1',
      '--checkpoint-action=exec=sh',
      '-I',
      '/etc/passwd',
      '../escape.log',
      'sub/../../escape.log',
      './relative.log',
      '.',
      '..',
      'sub//double.log',
      'sub/trailing/',
      'sub\\windows.log',
      'bad\0name.log',
    ];

    for (const name of invalidNames) {
      expect(() => validateTarArchiveEntry({ directory: '/tmp/logs', name }), name).toThrow();
      expect(() => createTarStream([{ directory: '/tmp/logs', name }]), name).toThrow();
    }

    expect(() => validateTarArchiveEntry({ directory: '', name: 'ok.log' })).toThrow();
    expect(() => validateTarArchiveEntry({ directory: '/tmp/\0bad', name: 'ok.log' })).toThrow();
    expect(() => createTarStream(['/tmp/--checkpoint=1'])).toThrow();
    expect(() => createTarStream(['/'])).toThrow();
  });

  it('refuses to spawn tar when a leading-dash filename exists on disk', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'log-uploader-tar-opt-'));
    directories.push(root);
    const malicious = '--checkpoint-action=exec=touch pwned';
    await writeFile(path.join(root, '--checkpoint=1'), 'a');
    await writeFile(path.join(root, malicious), 'b');

    expect(() =>
      createTarStream([
        { directory: root, name: '--checkpoint=1' },
        { directory: root, name: malicious },
      ])
    ).toThrow();
    expect(existsSync(path.join(root, 'pwned'))).toBe(false);
  });

  it('archives valid single-directory and multi-directory entries with exact relative member names', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'log-uploader-valid-'));
    directories.push(root);
    const dirA = path.join(root, 'a');
    const dirB = path.join(root, 'b');
    await mkdir(path.join(dirA, 'nested'), { recursive: true });
    await mkdir(dirB, { recursive: true });
    await writeFile(path.join(dirA, 'wrapper.log'), 'wrapper\n');
    await writeFile(path.join(dirA, 'nested', 'native.log'), 'native\n');
    await writeFile(path.join(dirB, 'other.log'), 'other\n');

    const singleDir = createTarStream([
      { directory: dirA, name: 'wrapper.log' },
      { directory: dirA, name: 'nested/native.log' },
    ]);
    expect(singleDir).toBeDefined();
    if (!singleDir) throw new Error('Expected single-directory tar stream');
    const singleFiles = await extractTarGz(
      await readStream(singleDir.stream),
      path.join(root, 'out-single')
    );
    expect(singleFiles.get('wrapper.log')).toBe('wrapper\n');
    expect(singleFiles.get(path.join('nested', 'native.log'))).toBe('native\n');

    const multiDir = createTarStream([
      path.join(dirA, 'wrapper.log'),
      path.join(dirB, 'other.log'),
    ]);
    expect(multiDir).toBeDefined();
    if (!multiDir) throw new Error('Expected multi-directory tar stream');
    const multiFiles = await extractTarGz(
      await readStream(multiDir.stream),
      path.join(root, 'out-multi')
    );
    expect(multiFiles.get('wrapper.log')).toBe('wrapper\n');
    expect(multiFiles.get('other.log')).toBe('other\n');
  });
});
