import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  generateOpenSshEd25519KeyPair,
  parseOpenSshEd25519PrivateKey,
  signGitCommitSshSig,
  validateGitCommitForSigning,
} from '@kilocode/encryption';

const SHIM = fileURLToPath(new URL('./kilo-git-sign', import.meta.url).href);
const TOKEN = 'synthetic-runtime-handle';
const EMAIL = 'user-1+user-1@users.noreply.github.com';

type RunResult = { status: number | null; stdout: string; stderr: string };

/**
 * Runs a child without blocking this process: the test's HTTP server lives in
 * this process, so a synchronous wait would deadlock the request it serves.
 */
function run(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; stdin?: Buffer | string } = {}
): Promise<RunResult> {
  return new Promise(resolve => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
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
    // A fast-exiting shim can close stdin before the write flushes.
    child.stdin.on('error', error => {
      if (!('code' in error && error.code === 'EPIPE')) throw error;
    });
    child.stdin.end(options.stdin ?? '');
  });
}

function commitBytes(body = 'body'): Buffer {
  const lines = [
    `tree ${'a'.repeat(40)}`,
    `author user-1 <${EMAIL}> 1765209600 +0000`,
    `committer user-1 <${EMAIL}> 1765209600 +0000`,
    '',
    body,
    '',
  ];
  return Buffer.from(lines.join('\n'), 'utf8');
}

type Fixture = {
  directory: string;
  publicKey: string;
  signUrl: string;
  requests: number;
  close: () => Promise<void>;
};

let fixture: Fixture;

function payloadFile(name = 'commit-obj'): string {
  return path.join(fixture.directory, name);
}

function runShim(
  args: string[],
  env: Record<string, string | undefined> = {},
  stdin?: Buffer | string
): Promise<RunResult> {
  return run(process.execPath, [SHIM, ...args], {
    stdin,
    env: {
      ...process.env,
      KILO_GIT_SIGN_URL: fixture.signUrl,
      KILOCODE_TOKEN: TOKEN,
      ...env,
    } as NodeJS.ProcessEnv,
  });
}

beforeAll(async () => {
  const keyPair = await generateOpenSshEd25519KeyPair();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-git-sign-'));
  const parsed = await parseOpenSshEd25519PrivateKey(keyPair.privateKeyPem);
  const state = { requests: 0 };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk as Buffer));
    request.on('end', () => {
      state.requests += 1;
      if (request.headers.authorization !== `Bearer ${TOKEN}`) {
        response.writeHead(403).end();
        return;
      }
      const bytes = new Uint8Array(Buffer.concat(chunks));
      const validation = validateGitCommitForSigning(bytes);
      if (!validation.ok) {
        response.writeHead(400).end();
        return;
      }
      void signGitCommitSshSig(parsed, bytes).then(
        signature => response.writeHead(200, { 'content-type': 'text/plain' }).end(signature),
        () => response.writeHead(503).end()
      );
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('missing test port');
  fixture = {
    directory,
    publicKey: keyPair.publicKey,
    signUrl: `http://127.0.0.1:${address.port}/api/git-sign`,
    get requests() {
      return state.requests;
    },
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
});

afterAll(async () => {
  await fixture.close();
  fs.rmSync(fixture.directory, { recursive: true, force: true });
});

describe('kilo-git-sign shim', () => {
  it('signs the raw commit bytes and writes SSHSIG armor beside them', async () => {
    const payload = payloadFile('signed');
    fs.writeFileSync(payload, commitBytes());
    const result = await runShim([
      '-Y',
      'sign',
      '-n',
      'git',
      '-f',
      `key::${fixture.publicKey}`,
      '-U',
      payload,
    ]);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const signature = fs.readFileSync(`${payload}.sig`, 'utf8');
    expect(signature.startsWith('-----BEGIN SSH SIGNATURE-----')).toBe(true);
    expect(signature).toContain('-----END SSH SIGNATURE-----');

    const allowedSigners = path.join(fixture.directory, 'allowed_signers');
    fs.writeFileSync(allowedSigners, `${EMAIL} ${fixture.publicKey}\n`);
    const verified = execFileSync(
      'ssh-keygen',
      ['-Y', 'verify', '-f', allowedSigners, '-I', EMAIL, '-n', 'git', '-s', `${payload}.sig`],
      { input: fs.readFileSync(payload) }
    );
    expect(verified.toString()).toContain('Good "git" signature');
  });

  it('rejects a tag or malformed payload without writing a signature', async () => {
    const payload = payloadFile('tag-object');
    fs.writeFileSync(
      payload,
      `object ${'a'.repeat(40)}\ntype commit\ntag v1\ntagger user-1 <${EMAIL}> 1765209600 +0000\n\nbody\n`
    );
    const before = fixture.requests;
    const result = await runShim(['-Y', 'sign', '-n', 'git', '-f', fixture.publicKey, payload]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('kilo-git-sign:');
    expect(result.stderr).toContain('400');
    expect(fs.existsSync(`${payload}.sig`)).toBe(false);
    expect(fixture.requests).toBe(before + 1);
  });

  it('fails closed on an unsupported signing namespace without calling the server', async () => {
    const payload = payloadFile('file-namespace');
    fs.writeFileSync(payload, commitBytes());
    const before = fixture.requests;
    const result = await runShim(['-Y', 'sign', '-n', 'file', '-f', fixture.publicKey, payload]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('kilo-git-sign:');
    expect(fixture.requests).toBe(before);
  });

  it('fails closed without the signing endpoint', async () => {
    const payload = payloadFile('no-endpoint');
    fs.writeFileSync(payload, commitBytes());
    const result = await runShim(['-Y', 'sign', '-n', 'git', '-f', fixture.publicKey, payload], {
      KILO_GIT_SIGN_URL: undefined,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('kilo-git-sign:');
    expect(fs.existsSync(`${payload}.sig`)).toBe(false);
  });

  it('delegates a non-signing invocation to ssh-keygen', async () => {
    const payload = payloadFile('delegated');
    fs.writeFileSync(payload, commitBytes());
    const signed = await runShim([
      '-Y',
      'sign',
      '-n',
      'git',
      '-f',
      fixture.publicKey,
      '-U',
      payload,
    ]);
    expect(signed.status).toBe(0);
    const allowedSigners = path.join(fixture.directory, 'allowed_signers_delegated');
    fs.writeFileSync(allowedSigners, `${EMAIL} ${fixture.publicKey}\n`);
    const verified = await runShim(
      ['-Y', 'verify', '-f', allowedSigners, '-I', EMAIL, '-n', 'git', '-s', `${payload}.sig`],
      {},
      fs.readFileSync(payload)
    );
    expect(verified.status).toBe(0);
    // A fingerprint listing is not a signing operation and must reach ssh-keygen.
    const publicKeyFile = path.join(fixture.directory, 'delegated.pub');
    fs.writeFileSync(publicKeyFile, `${fixture.publicKey} ${EMAIL}\n`);
    const fingerprint = await runShim(['-l', '-f', publicKeyFile]);
    expect(fingerprint.status).toBe(0);
    expect(fingerprint.stderr).toBe('');
    expect(fingerprint.stdout).toContain('SHA256:');
  });
});

describe('personal signing with real git', () => {
  function signingEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
    return {
      ...process.env,
      KILO_GIT_SIGN_URL: fixture.signUrl,
      KILOCODE_TOKEN: TOKEN,
      GIT_CONFIG_COUNT: '6',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'credential.useHttpPath',
      GIT_CONFIG_VALUE_1: 'false',
      GIT_CONFIG_KEY_2: 'gpg.format',
      GIT_CONFIG_VALUE_2: 'ssh',
      GIT_CONFIG_KEY_3: 'user.signingkey',
      GIT_CONFIG_VALUE_3: `key::${fixture.publicKey}`,
      GIT_CONFIG_KEY_4: 'commit.gpgsign',
      GIT_CONFIG_VALUE_4: 'true',
      GIT_CONFIG_KEY_5: 'gpg.ssh.program',
      GIT_CONFIG_VALUE_5: SHIM,
      GIT_COMMITTER_EMAIL: EMAIL,
      ...overrides,
    };
  }

  function initRepo(): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-git-sign-repo-'));
    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: directory, env: signingEnv(), encoding: 'utf8' });
    git(['init', '-q']);
    git(['config', 'user.name', 'user-1']);
    git(['config', 'user.email', EMAIL]);
    // A declared non-UTF-8 message is the supported way to commit one; Git's
    // verifier re-encodes an undeclared message before checking the signature.
    git(['config', 'i18n.commitEncoding', 'ISO-8859-1']);
    return directory;
  }

  it('signs an ordinary commit and a non-UTF-8 message, verified by git', async () => {
    const directory = initRepo();
    try {
      fs.writeFileSync(path.join(directory, 'file.txt'), 'content\n');
      execFileSync('git', ['add', 'file.txt'], { cwd: directory, env: signingEnv() });
      const first = await run('git', ['commit', '-q', '-m', 'signed change'], {
        cwd: directory,
        env: signingEnv(),
      });
      expect(first.stderr).toBe('');
      expect(first.status).toBe(0);
      const allowedSigners = path.join(directory, 'allowed_signers');
      fs.writeFileSync(allowedSigners, `${EMAIL} ${fixture.publicKey}\n`);
      const verified = await run(
        'git',
        ['-c', `gpg.ssh.allowedSignersFile=${allowedSigners}`, 'verify-commit', 'HEAD'],
        { cwd: directory, env: signingEnv() }
      );
      expect(verified.status).toBe(0);
      expect(`${verified.stdout}${verified.stderr}`).toContain('Good "git" signature');

      fs.writeFileSync(path.join(directory, 'second.txt'), 'more\n');
      execFileSync('git', ['add', 'second.txt'], { cwd: directory, env: signingEnv() });
      const message = path.join(directory, 'message.txt');
      fs.writeFileSync(
        message,
        Buffer.from([0x73, 0x75, 0x62, 0x6a, 0x0a, 0x0a, 0xff, 0xfe, 0x0a])
      );
      const second = await run('git', ['commit', '-q', '-F', message], {
        cwd: directory,
        env: signingEnv(),
      });
      expect(second.status).toBe(0);
      const binaryVerified = await run(
        'git',
        ['-c', `gpg.ssh.allowedSignersFile=${allowedSigners}`, 'verify-commit', 'HEAD'],
        { cwd: directory, env: signingEnv() }
      );
      expect(binaryVerified.status, binaryVerified.stderr).toBe(0);
      expect(`${binaryVerified.stdout}${binaryVerified.stderr}`).toContain('Good "git" signature');
      const raw = execFileSync('git', ['cat-file', 'commit', 'HEAD'], {
        cwd: directory,
        env: signingEnv(),
      });
      expect(raw.includes(Buffer.from([0xff, 0xfe]))).toBe(true);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('fails the commit when signing is refused, without a retry', async () => {
    const directory = initRepo();
    try {
      fs.writeFileSync(path.join(directory, 'file.txt'), 'content\n');
      execFileSync('git', ['add', 'file.txt'], { cwd: directory, env: signingEnv() });
      const result = await run('git', ['commit', '-m', 'denied'], {
        cwd: directory,
        env: signingEnv({ KILOCODE_TOKEN: 'wrong-token' }),
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('kilo-git-sign:');
      const head = await run('git', ['rev-parse', '--verify', 'HEAD'], { cwd: directory });
      expect(head.status).not.toBe(0);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
