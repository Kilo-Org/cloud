import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const NOTES = join(HERE, 'kilo-app-release-notes.mjs');
export const REWRITE_HISTORY = join(HERE, 'kilo-app-changelog-rewrite-history.mjs');
export const CAP = join(HERE, 'kilo-app-release-upload-cap.mjs');

// A developer's own key must never turn a unit test into a live gateway call,
// so every run starts with the rewrite's environment blank and a test opts in
// with its own `env`.
export function scriptEnv(options = {}) {
  return {
    ...process.env,
    KILO_CHANGELOG_API_KEY: '',
    KILO_CHANGELOG_BASE_URL: '',
    KILO_CHANGELOG_TIMEOUT_MS: '',
    KILO_CHANGELOG_RETRY_BASE_MS: '',
    // The history rewrite pauses 3 s between versions; a unit test must not.
    KILO_CHANGELOG_VERSION_PAUSE_MS: '0',
    ...options.env,
  };
}

export function runScript(script, args, options = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    ...options,
    env: scriptEnv(options),
  });
}

/**
 * The same run without blocking this process: the fake gateway lives here, so a
 * synchronous spawn would stall the server that has to answer it.
 */
export function runScriptAsync(script, args, options = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [script, ...args], {
      ...options,
      env: scriptEnv(options),
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => {
      stdout += chunk;
    });
    child.stderr.on('data', chunk => {
      stderr += chunk;
    });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

export function git(cwd, args, options = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  });
}

export function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function initRepo(prefix) {
  const dir = tempDir(prefix);
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Kilo Test']);
  git(dir, ['config', 'user.email', 'test@kilo.ai']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  git(dir, ['config', 'tag.gpgsign', 'false']);
  return dir;
}

export function writeFixture(dir, rel, content) {
  const full = join(dir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

export function commit(dir, files, subject, env = {}) {
  for (const [rel, content] of Object.entries(files)) {
    writeFixture(dir, rel, content);
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', subject], { env: { ...process.env, ...env } });
}

export function tagAt(dir, name, unixSeconds) {
  git(dir, ['tag', '-a', name, '-m', name], {
    env: { ...process.env, GIT_COMMITTER_DATE: new Date(unixSeconds * 1000).toISOString() },
  });
}

// The version-bump branch the release workflow creates: main plus a commit that
// changes the app.config.ts version line and nothing else. A land only accepts
// a branch of that shape.
export function pushBumpBranch(seed, branch, fromVersion, toVersion) {
  const configPath = 'apps/mobile/app.config.ts';
  const config = readFileSync(join(seed, configPath), 'utf8');
  git(seed, ['checkout', '-q', '-b', branch]);
  writeFixture(
    seed,
    configPath,
    config.replace(`  version: '${fromVersion}',`, `  version: '${toVersion}',`)
  );
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-q', '-m', `chore(kilo-app): bump version to ${toVersion}`]);
  git(seed, ['push', '-q', 'origin', branch]);
}

export function cleanup(dir) {
  rmSync(dir, { recursive: true, force: true });
}

// Minimal ZIP writer (local headers + central directory + EOCD), copied from
// scripts/inspect-mobile-artifacts.test.mjs so the IPA fixture is self-contained.
export function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function writeZip(outputPath, entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nameBuffer = Buffer.from(name, 'utf8');
    const dataBuffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const compressed = deflateRawSync(dataBuffer);
    const entryCrc = crc32(dataBuffer);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(entryCrc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(dataBuffer.length, 22);
    localHeader.writeUInt16LE(nameBuffer.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuffer, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(entryCrc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(dataBuffer.length, 24);
    centralHeader.writeUInt16LE(nameBuffer.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuffer);

    offset += localHeader.length + nameBuffer.length + compressed.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  writeFileSync(outputPath, Buffer.concat([...localParts, centralDirectory, eocd]));
}

export function plistWith({ bundleVersion, shortVersion }) {
  const keys = [];
  if (bundleVersion !== undefined) {
    keys.push(`  <key>CFBundleVersion</key>\n  <string>${bundleVersion}</string>`);
  }
  if (shortVersion !== undefined) {
    keys.push(`  <key>CFBundleShortVersionString</key>\n  <string>${shortVersion}</string>`);
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    ...keys,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export function ipaFixture(dir, plist) {
  const path = join(dir, 'app.ipa');
  writeZip(path, [['Payload/Kilo.app/Info.plist', plist]]);
  return path;
}

/**
 * A local OpenAI-compatible gateway. `answer` writes one completion for each
 * request, so a test can return canned JSON, invalid JSON, or leave the request
 * hanging for the timeout path. Nothing here reaches the network.
 */
export async function fakeGateway(answer) {
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => {
      body += chunk;
    });
    request.on('end', () => {
      const parsed = {
        authorization: request.headers.authorization,
        url: request.url,
        body: JSON.parse(body),
        at: Date.now(),
      };
      requests.push(parsed);
      answer(response, parsed);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}

/** A chat completion carrying `answer` as its message. */
export function completion(answer) {
  return { choices: [{ message: { role: 'assistant', content: JSON.stringify(answer) } }] };
}

export function reply(response, payload) {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify(payload));
}

/** A non-200 answer, the shape the gateway uses when it rate-limits a call. */
export function replyStatus(response, status, headers = {}) {
  response.writeHead(status, { 'content-type': 'text/plain', ...headers });
  response.end(`status ${status}`);
}

/** Two shippable commits after the `base` tag: one feature, one fix. */
export function rewriteRepo(prefix) {
  const dir = initRepo(prefix);
  commit(dir, { 'apps/mobile/src/first.ts': 'first\n' }, 'feat(mobile): first (#100)');
  git(dir, ['tag', 'base']);
  commit(dir, { 'apps/mobile/src/a.ts': 'a\n' }, 'feat(chat): keep the composer visible (#121)');
  commit(dir, { 'apps/mobile/src/b.ts': 'b\n' }, 'fix(auth): link same-email sign-ins (#123)');
  return dir;
}

/** The deterministic block `body` writes when the rewrite is unavailable. */
export const DETERMINISTIC_BODY = [
  '### New',
  '',
  '- feat(chat): keep the composer visible ([#121](https://github.com/Kilo-Org/cloud/pull/121))',
  '',
  '### Fixes',
  '',
  '- areas: signIn',
  '',
].join('\n');
