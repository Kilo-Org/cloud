import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONTROL_GIT_CREDENTIAL_RECORD_PATH,
  CONTROL_GIT_CREDENTIAL_USERNAMES,
} from './shared/runtime-environment.js';
import {
  GIT_CREDENTIAL_CONTRACT_BEGIN,
  GIT_CREDENTIAL_CONTRACT_END,
  renderGitCredentialContractBlock,
  syncKiloGitCredentialSource,
} from '../scripts/sync-kilo-git-credential.js';

const scriptPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../scripts/kilo-git-credential'
);
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

type HelperEnv = {
  GH_TOKEN?: string;
  GITLAB_TOKEN?: string;
  GITLAB_HOST?: string;
  BITBUCKET_TOKEN?: string;
};

type HelperOptions = {
  home?: string;
  sessionHome?: string;
};

type StoredCredential = {
  protocol?: string;
  host: string;
  username?: string;
  password?: string;
};

function createHelperHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-git-credential-'));
  tempDirs.push(home);
  return home;
}

function writeCredentialRecord(home: string, credential: StoredCredential): string {
  const credentialFile = path.join(home, CONTROL_GIT_CREDENTIAL_RECORD_PATH);
  fs.mkdirSync(path.dirname(credentialFile), { recursive: true });
  fs.writeFileSync(
    credentialFile,
    `${Object.entries(credential)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n')}\n`
  );
  return credentialFile;
}

function credentialInput(protocol: string, host: string): string {
  return `protocol=${protocol}\nhost=${host}\n\n`;
}

function credentialInputWithPath(protocol: string, host: string, credentialPath: string): string {
  return `protocol=${protocol}\nhost=${host}\npath=${credentialPath}\n\n`;
}

function writeCredentialRecords(
  home: string,
  records: ReadonlyArray<Record<string, string>>
): string {
  const credentialFile = path.join(home, CONTROL_GIT_CREDENTIAL_RECORD_PATH);
  fs.mkdirSync(path.dirname(credentialFile), { recursive: true });
  fs.writeFileSync(
    credentialFile,
    `${records
      .map(record =>
        Object.entries(record)
          .map(([key, value]) => `${key}=${value}`)
          .join('\n')
      )
      .join('\n\n')}\n`
  );
  return credentialFile;
}

function twoMemberGitHubSet(): Array<Record<string, string>> {
  return [
    {
      protocol: 'https',
      host: 'github.com',
      path: 'org/one',
      username: 'x-access-token',
      password: 'kgh2.one',
    },
    {
      protocol: 'https',
      host: 'github.com',
      path: 'org/two',
      username: 'x-access-token',
      password: 'kgh2.two',
    },
  ];
}

function runHelper(
  action: string | undefined,
  input: string,
  env: HelperEnv = {},
  options: HelperOptions = {}
): { status: number | null; stdout: string; home: string } {
  const home = options.home ?? createHelperHome();
  const result = spawnSync('sh', action === undefined ? [scriptPath] : [scriptPath, action], {
    encoding: 'utf8',
    input,
    env: {
      ...process.env,
      HOME: home,
      SESSION_HOME: options.sessionHome,
      GH_TOKEN: undefined,
      GITLAB_TOKEN: undefined,
      GITLAB_HOST: undefined,
      BITBUCKET_TOKEN: undefined,
      ...env,
    },
  });
  return { status: result.status, stdout: result.stdout, home };
}

function parseCredential(stdout: string): {
  username: string | undefined;
  password: string | undefined;
} {
  let username: string | undefined;
  let password: string | undefined;
  for (const line of stdout.split('\n')) {
    if (line.startsWith('username=')) {
      username = line.slice('username='.length);
    } else if (line.startsWith('password=')) {
      password = line.slice('password='.length);
    }
  }
  return { username, password };
}

function expectPassword(actual: string | undefined, expected: string): void {
  if (actual !== expected) {
    throw new Error('password did not match the provided token');
  }
}

describe('kilo-git-credential', () => {
  it('returns GitHub credentials including a capability token', () => {
    const token = 'kgh2.cap';
    const result = runHelper('get', credentialInput('https', 'github.com'), { GH_TOKEN: token });
    expect(result.status).toBe(0);
    const parsed = parseCredential(result.stdout);
    expect(parsed.username).toBe('x-access-token');
    expectPassword(parsed.password, token);
  });

  it('returns GitLab credentials for gitlab.com', () => {
    const token = 'kgl2.cap';
    const result = runHelper('get', credentialInput('https', 'gitlab.com'), {
      GITLAB_TOKEN: token,
    });
    expect(result.status).toBe(0);
    const parsed = parseCredential(result.stdout);
    expect(parsed.username).toBe('oauth2');
    expectPassword(parsed.password, token);
  });

  it('returns GitLab credentials for a custom GITLAB_HOST and ignores gitlab.com', () => {
    const token = 'kgl2.custom';
    const env = { GITLAB_TOKEN: token, GITLAB_HOST: 'gitlab.example.com' };
    const custom = runHelper('get', credentialInput('https', 'gitlab.example.com'), env);
    expect(custom.status).toBe(0);
    const parsed = parseCredential(custom.stdout);
    expect(parsed.username).toBe('oauth2');
    expectPassword(parsed.password, token);

    const defaultHost = runHelper('get', credentialInput('https', 'gitlab.com'), env);
    expect(defaultHost.status).toBe(0);
    expect(defaultHost.stdout).toBe('');
  });

  it('matches GITLAB_HOST and requested host including their port', () => {
    const token = 'kgl2.port';
    const env = { GITLAB_TOKEN: token, GITLAB_HOST: 'gitlab.example.com:8443' };
    const requestedWithPort = runHelper(
      'get',
      credentialInput('https', 'gitlab.example.com:8443'),
      env
    );
    expect(requestedWithPort.status).toBe(0);
    const parsedRequested = parseCredential(requestedWithPort.stdout);
    expect(parsedRequested.username).toBe('oauth2');
    expectPassword(parsedRequested.password, token);

    const requestedWithoutPort = runHelper(
      'get',
      credentialInput('https', 'gitlab.example.com'),
      env
    );
    expect(requestedWithoutPort.status).toBe(0);
    expect(requestedWithoutPort.stdout).toBe('');
  });

  it('does not return a GitHub token for a different port', () => {
    const result = runHelper('get', credentialInput('https', 'github.com:8443'), {
      GH_TOKEN: 'kgh2.unused',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it('accepts GITLAB_HOST with a scheme and path', () => {
    const token = 'kgl2.scheme';
    const result = runHelper('get', credentialInput('https', 'gitlab.example.com'), {
      GITLAB_TOKEN: token,
      GITLAB_HOST: 'https://gitlab.example.com/gitlab',
    });
    expect(result.status).toBe(0);
    const parsed = parseCredential(result.stdout);
    expect(parsed.username).toBe('oauth2');
    expectPassword(parsed.password, token);
  });

  it('returns Bitbucket credentials', () => {
    const token = 'kbb1.cap';
    const result = runHelper('get', credentialInput('https', 'bitbucket.org'), {
      BITBUCKET_TOKEN: token,
    });
    expect(result.status).toBe(0);
    const parsed = parseCredential(result.stdout);
    expect(parsed.username).toBe('x-token-auth');
    expectPassword(parsed.password, token);
  });

  it('prefers authoritative GitHub credentials over an overridden GH_TOKEN', () => {
    const home = createHelperHome();
    const token = 'kgh2.authoritative';
    writeCredentialRecord(home, {
      protocol: 'https',
      host: 'github.com',
      username: 'x-access-token',
      password: token,
    });

    const result = runHelper(
      'get',
      credentialInput('https', 'github.com'),
      { GH_TOKEN: 'kgh2.profile-override' },
      { home }
    );

    expect(result.status).toBe(0);
    const parsed = parseCredential(result.stdout);
    expect(parsed.username).toBe('x-access-token');
    expectPassword(parsed.password, token);
  });

  it('prefers authoritative GitLab credentials over conflicting GitLab host and token overrides', () => {
    const home = createHelperHome();
    const host = 'gitlab.repository.example.com:8443';
    const token = 'kgl2.authoritative';
    writeCredentialRecord(home, {
      protocol: 'https',
      host,
      username: 'oauth2',
      password: token,
    });

    const result = runHelper(
      'get',
      credentialInput('https', host),
      {
        GITLAB_HOST: 'gitlab.profile.example.com',
        GITLAB_TOKEN: 'kgl2.profile-override',
      },
      { home }
    );

    expect(result.status).toBe(0);
    const parsed = parseCredential(result.stdout);
    expect(parsed.username).toBe('oauth2');
    expectPassword(parsed.password, token);
  });

  it.each([
    {
      host: 'bitbucket.org',
      username: 'x-token-auth',
      token: 'kbb1.authoritative',
      env: { BITBUCKET_TOKEN: 'kbb1.profile-override' },
    },
    {
      host: 'git.example.com:8443',
      username: 'x-access-token',
      token: 'generic.authoritative',
      env: {},
    },
  ])('returns authoritative $username credentials for $host', ({ host, username, token, env }) => {
    const home = createHelperHome();
    writeCredentialRecord(home, {
      protocol: 'https',
      host,
      username,
      password: token,
    });

    const result = runHelper('get', credentialInput('https', host), env, { home });

    expect(result.status).toBe(0);
    const parsed = parseCredential(result.stdout);
    expect(parsed.username).toBe(username);
    expectPassword(parsed.password, token);
  });

  it('requires the authoritative host to match the requested host and port exactly', () => {
    const home = createHelperHome();
    const host = 'gitlab.example.com:8443';
    const token = 'kgl2.authoritative-port';
    writeCredentialRecord(home, {
      protocol: 'https',
      host,
      username: 'oauth2',
      password: token,
    });

    const matching = runHelper('get', credentialInput('https', host), {}, { home });
    expect(matching.status).toBe(0);
    expectPassword(parseCredential(matching.stdout).password, token);

    const differentPort = runHelper(
      'get',
      credentialInput('https', 'gitlab.example.com:9443'),
      {},
      { home }
    );
    expect(differentPort.status).toBe(0);
    expect(differentPort.stdout).toBe('');

    const withoutPort = runHelper(
      'get',
      credentialInput('https', 'gitlab.example.com'),
      {},
      {
        home,
      }
    );
    expect(withoutPort.status).toBe(0);
    expect(withoutPort.stdout).toBe('');
  });

  it('retains environment fallback for another host without exposing the authoritative credential', () => {
    const home = createHelperHome();
    const repositoryToken = 'kgh2.authoritative';
    const fallbackToken = 'kgl2.environment-fallback';
    writeCredentialRecord(home, {
      protocol: 'https',
      host: 'github.com',
      username: 'x-access-token',
      password: repositoryToken,
    });

    const result = runHelper(
      'get',
      credentialInput('https', 'gitlab.com'),
      { GITLAB_TOKEN: fallbackToken },
      { home }
    );

    expect(result.status).toBe(0);
    const parsed = parseCredential(result.stdout);
    expect(parsed.username).toBe('oauth2');
    expectPassword(parsed.password, fallbackToken);
    expect(result.stdout).not.toContain(repositoryToken);
  });

  it('prefers SESSION_HOME over HOME when locating authoritative credentials', () => {
    const home = createHelperHome();
    const sessionHome = createHelperHome();
    const sessionToken = 'kgh2.session-home';
    writeCredentialRecord(home, {
      protocol: 'https',
      host: 'github.com',
      username: 'x-access-token',
      password: 'kgh2.home',
    });
    writeCredentialRecord(sessionHome, {
      protocol: 'https',
      host: 'github.com',
      username: 'x-access-token',
      password: sessionToken,
    });

    const result = runHelper(
      'get',
      credentialInput('https', 'github.com'),
      { GH_TOKEN: 'kgh2.profile-override' },
      { home, sessionHome }
    );

    expect(result.status).toBe(0);
    expectPassword(parseCredential(result.stdout).password, sessionToken);
  });

  it('observes rotated authoritative credentials while the inherited token remains stale', () => {
    const home = createHelperHome();
    const env = { GH_TOKEN: 'kgh2.stale-inherited' };
    const initialToken = 'kgh2.initial';
    const rotatedToken = 'kgh2.rotated';
    writeCredentialRecord(home, {
      protocol: 'https',
      host: 'github.com',
      username: 'x-access-token',
      password: initialToken,
    });

    const initial = runHelper('get', credentialInput('https', 'github.com'), env, { home });
    expect(initial.status).toBe(0);
    expectPassword(parseCredential(initial.stdout).password, initialToken);

    writeCredentialRecord(home, {
      protocol: 'https',
      host: 'github.com',
      username: 'x-access-token',
      password: rotatedToken,
    });

    const rotated = runHelper('get', credentialInput('https', 'github.com'), env, { home });
    expect(rotated.status).toBe(0);
    expectPassword(parseCredential(rotated.stdout).password, rotatedToken);
  });

  it.each([
    {
      description: 'a missing protocol',
      credential: {
        host: 'github.com',
        username: 'x-access-token',
        password: 'kgh2.authoritative',
      },
    },
    {
      description: 'a non-HTTPS protocol',
      credential: {
        protocol: 'http',
        host: 'github.com',
        username: 'x-access-token',
        password: 'kgh2.authoritative',
      },
    },
    {
      description: 'a missing username',
      credential: {
        protocol: 'https',
        host: 'github.com',
        password: 'kgh2.authoritative',
      },
    },
    {
      description: 'an empty username',
      credential: {
        protocol: 'https',
        host: 'github.com',
        username: '',
        password: 'kgh2.authoritative',
      },
    },
    {
      description: 'a missing password',
      credential: {
        protocol: 'https',
        host: 'github.com',
        username: 'x-access-token',
      },
    },
    {
      description: 'an empty password',
      credential: {
        protocol: 'https',
        host: 'github.com',
        username: 'x-access-token',
        password: '',
      },
    },
  ])('fails closed for a matching credential record with $description', ({ credential }) => {
    const home = createHelperHome();
    writeCredentialRecord(home, credential);

    const result = runHelper(
      'get',
      credentialInput('https', 'github.com'),
      { GH_TOKEN: 'kgh2.profile-override' },
      { home }
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it('fails closed for malformed matching credential records', () => {
    const home = createHelperHome();
    const credentialFile = writeCredentialRecord(home, {
      protocol: 'https',
      host: 'github.com',
      username: 'x-access-token',
      password: 'kgh2.authoritative',
    });
    fs.appendFileSync(credentialFile, 'unexpected=value\n');

    const result = runHelper(
      'get',
      credentialInput('https', 'github.com'),
      { GH_TOKEN: 'kgh2.profile-override' },
      { home }
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it('parses authoritative token metacharacters literally without executing them', () => {
    const home = createHelperHome();
    const marker = path.join(home, 'credential-executed');
    const token = `kgh2.$(touch ${marker});\`touch ${marker}\`;'"\\$&|=*?[]=literal`;
    writeCredentialRecord(home, {
      protocol: 'https',
      host: 'github.com',
      username: 'x-access-token',
      password: token,
    });

    const result = runHelper('get', credentialInput('https', 'github.com'), {}, { home });

    expect(result.status).toBe(0);
    expectPassword(parseCredential(result.stdout).password, token);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('does not return authoritative credentials for HTTP requests', () => {
    const home = createHelperHome();
    writeCredentialRecord(home, {
      protocol: 'https',
      host: 'github.com',
      username: 'x-access-token',
      password: 'kgh2.authoritative',
    });

    const result = runHelper(
      'get',
      credentialInput('http', 'github.com'),
      { GH_TOKEN: 'kgh2.profile-override' },
      { home }
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it('prints nothing for an unmatched host', () => {
    const result = runHelper('get', credentialInput('https', 'example.com'), {
      GH_TOKEN: 'kgh2.unused',
      GITLAB_TOKEN: 'kgl2.unused',
      BITBUCKET_TOKEN: 'kbb1.unused',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it('prints nothing when the matching https token is missing', () => {
    const result = runHelper('get', credentialInput('https', 'github.com'));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it('prints nothing for http', () => {
    const result = runHelper('get', credentialInput('http', 'github.com'), {
      GH_TOKEN: 'kgh2.unused',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it.each(['store', 'erase', 'unknown'] as const)('%s exits 0 without writing files', action => {
    const result = runHelper(action, credentialInput('https', 'github.com'), {
      GH_TOKEN: 'kgh2.unused',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(fs.existsSync(path.join(result.home, '.git-credentials'))).toBe(false);
    expect(fs.readdirSync(result.home)).toEqual([]);
  });

  it('selects one repository from a path-qualified set', () => {
    const home = createHelperHome();
    writeCredentialRecords(home, twoMemberGitHubSet());

    const second = runHelper(
      'get',
      credentialInputWithPath('https', 'github.com', 'org/two'),
      {},
      { home }
    );
    expect(second.status).toBe(0);
    const parsed = parseCredential(second.stdout);
    expect(parsed.username).toBe('x-access-token');
    expectPassword(parsed.password, 'kgh2.two');

    const first = runHelper(
      'get',
      credentialInputWithPath('https', 'github.com', 'org/one'),
      {},
      { home }
    );
    expect(first.status).toBe(0);
    expectPassword(parseCredential(first.stdout).password, 'kgh2.one');
  });

  it('matches a .git request path against the record path', () => {
    const home = createHelperHome();
    writeCredentialRecords(home, twoMemberGitHubSet());

    const result = runHelper(
      'get',
      credentialInputWithPath('https', 'github.com', 'org/one.git'),
      {},
      { home }
    );
    expect(result.status).toBe(0);
    expectPassword(parseCredential(result.stdout).password, 'kgh2.one');
  });

  it('returns nothing for an ambiguous pathless query against a path-qualified set', () => {
    const home = createHelperHome();
    writeCredentialRecords(home, twoMemberGitHubSet());

    const result = runHelper(
      'get',
      credentialInput('https', 'github.com'),
      { GH_TOKEN: 'kgh2.environment' },
      { home }
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it('returns nothing for an unknown path against a path-qualified set', () => {
    const home = createHelperHome();
    writeCredentialRecords(home, twoMemberGitHubSet());

    const result = runHelper(
      'get',
      credentialInputWithPath('https', 'github.com', 'org/three'),
      { GH_TOKEN: 'kgh2.environment' },
      { home }
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it('still falls back to an environment token when no record matches the host', () => {
    const home = createHelperHome();
    writeCredentialRecords(home, twoMemberGitHubSet());

    const result = runHelper(
      'get',
      credentialInputWithPath('https', 'gitlab.com', 'group/project'),
      { GITLAB_TOKEN: 'kgl2.environment' },
      { home }
    );
    expect(result.status).toBe(0);
    expectPassword(parseCredential(result.stdout).password, 'kgl2.environment');
  });
  describe('one record for each host', () => {
    const hostRecords = (): Array<Record<string, string>> => [
      {
        protocol: 'https',
        host: 'github.com',
        username: 'x-access-token',
        password: 'kcp1.github-alias',
      },
      { protocol: 'https', host: 'gitlab.com', username: 'oauth2', password: 'kcp1.gitlab-alias' },
    ];

    it('answers each host with its own alias, whatever the repository', () => {
      const home = createHelperHome();
      writeCredentialRecords(home, hostRecords());

      const github = runHelper('get', credentialInput('https', 'github.com'), {}, { home });
      expect(github.status).toBe(0);
      expect(parseCredential(github.stdout).username).toBe('x-access-token');
      expectPassword(parseCredential(github.stdout).password, 'kcp1.github-alias');

      const gitlab = runHelper('get', credentialInput('https', 'gitlab.com'), {}, { home });
      expect(gitlab.status).toBe(0);
      expect(parseCredential(gitlab.stdout).username).toBe('oauth2');
      expectPassword(parseCredential(gitlab.stdout).password, 'kcp1.gitlab-alias');
    });

    it('fails closed when two records name one host', () => {
      const home = createHelperHome();
      writeCredentialRecords(home, [
        ...hostRecords(),
        {
          protocol: 'https',
          host: 'github.com',
          username: 'x-access-token',
          password: 'kcp1.second-alias',
        },
      ]);

      const result = runHelper(
        'get',
        credentialInput('https', 'github.com'),
        { GH_TOKEN: 'kgh2.environment' },
        { home }
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
    });

    it('falls back to an environment token for a host with no record', () => {
      const home = createHelperHome();
      writeCredentialRecords(home, hostRecords());

      const result = runHelper(
        'get',
        credentialInput('https', 'bitbucket.org'),
        { BITBUCKET_TOKEN: 'kbb1.environment' },
        { home }
      );
      expect(result.status).toBe(0);
      expectPassword(parseCredential(result.stdout).password, 'kbb1.environment');
    });
  });
});

describe('git credential contract', () => {
  const readScript = () => fs.readFileSync(scriptPath, 'utf8');
  const withoutGeneratedBlock = (): string => {
    const source = readScript();
    const begin = source.indexOf(GIT_CREDENTIAL_CONTRACT_BEGIN);
    const end = source.indexOf(GIT_CREDENTIAL_CONTRACT_END);
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(begin);
    return source.slice(0, begin) + source.slice(end + GIT_CREDENTIAL_CONTRACT_END.length);
  };

  it('keeps the standalone helper synchronized with the canonical contract', () => {
    const source = readScript();
    expect(source).toContain(renderGitCredentialContractBlock());
    expect(syncKiloGitCredentialSource(source)).toBe(source);
  });

  it('derives the record path and provider usernames solely from the generated block', () => {
    const outside = withoutGeneratedBlock();
    expect(outside).not.toContain(CONTROL_GIT_CREDENTIAL_RECORD_PATH);
    for (const username of Object.values(CONTROL_GIT_CREDENTIAL_USERNAMES)) {
      expect(outside).not.toContain(username);
    }
  });

  it('repairs drifted contract variables', () => {
    const source = readScript();
    const drifted = source.replace(
      /credential_record_relpath='[^']*'/,
      "credential_record_relpath='stale'"
    );
    expect(drifted).not.toBe(source);
    expect(syncKiloGitCredentialSource(drifted)).toBe(source);
  });

  it('rejects missing or duplicate contract markers', () => {
    const source = readScript();
    expect(() =>
      syncKiloGitCredentialSource(source.replace(GIT_CREDENTIAL_CONTRACT_BEGIN, ''))
    ).toThrow();
    expect(() =>
      syncKiloGitCredentialSource(`${source}\n${renderGitCredentialContractBlock()}\n`)
    ).toThrow();
  });
});
