import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('kilo-role', import.meta.url));
const settings = [
  'KILO_ORIGIN=https://cloud-agent.example.com',
  'KILO_INSTALLATION_ID=00000000-0000-4000-8000-000000000001',
  'KILO_PROXY_ADDRESS=10.84.0.10',
  'KILO_LAUNCH_BUCKET=kilo-artifacts-example',
  'KILO_KMS_KEY_ARN=arn:aws:kms:us-east-1:123456789012:key/00000000-0000-4000-8000-000000000002',
];

/** Runs the role script against a fake IMDS that answers the token and user-data requests. */
async function role(imds) {
  const server = createServer((request, response) => {
    const answer =
      request.url === '/latest/api/token' && request.method === 'PUT'
        ? imds.token
        : request.url === '/latest/user-data' &&
            request.headers['x-aws-ec2-metadata-token'] === 'token-1'
          ? imds.userData
          : { status: 400, body: '' };
    response.writeHead(answer.status).end(answer.body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const directory = mkdtempSync(join(tmpdir(), 'kilo-role-test-'));
  const file = join(directory, 'proxy.env');
  try {
    const child = spawn('sh', [script], {
      env: {
        PATH: process.env.PATH,
        KILO_ROLE_IMDS: `http://127.0.0.1:${server.address().port}/latest`,
        KILO_ROLE_ENV_FILE: file,
      },
    });
    let stderr = '';
    child.stderr.on('data', chunk => (stderr += chunk));
    const code = await new Promise(resolve => child.on('close', resolve));
    return {
      code,
      stderr,
      env: existsSync(file) ? readFileSync(file, 'utf8') : null,
      mode: existsSync(file) ? statSync(file).mode & 0o777 : null,
    };
  } finally {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
const proxy = userData => ({
  token: { status: 200, body: 'token-1' },
  userData: { status: 200, body: userData },
});

test('a VM with IMDS off is a sandbox', async () => {
  const result = await role({ token: { status: 403, body: 'HTTP endpoint is disabled' } });
  assert.equal(result.code, 0);
  assert.equal(result.env, null);
});

test('the stack proxy writes its settings from the template user data', async () => {
  const template = JSON.parse(
    readFileSync(new URL('../template.ec2.json', import.meta.url), 'utf8')
  );
  const values = {
    KiloOrigin: 'https://cloud-agent.example.com',
    InstallationId: '00000000-0000-4000-8000-000000000001',
    Artifacts: 'kilo-artifacts-example',
    'StackKey.Arn': 'arn:aws:kms:us-east-1:123456789012:key/00000000-0000-4000-8000-000000000002',
  };
  const userData = template.Resources.ProxyInstance.Properties.UserData['Fn::Base64'][
    'Fn::Sub'
  ].replace(/\$\{([^}]+)\}/g, (_, name) => values[name]);
  const result = await role(proxy(userData));
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.env, `${settings.join('\n')}\n`);
  assert.equal(result.mode, 0o600);
});

test('a proxy with other user data fails and never becomes a sandbox', async () => {
  for (const userData of [
    '#cloud-config\nwrite_files: []\n',
    ['#kilo-proxy-env v1', ...settings, 'KILO_EXTRA=1'].join('\n'),
    ['#kilo-proxy-env v1', ...settings.slice(1)].join('\n'),
    ['#kilo-proxy-env v1', ...settings, settings[0]].join('\n'),
    ['#kilo-proxy-env v1', ...settings.slice(1), 'KILO_ORIGIN=$(reboot)'].join('\n'),
  ]) {
    const result = await role(proxy(userData));
    assert.equal(result.code, 1, userData);
    assert.equal(result.env, null, userData);
  }
  const missing = await role({
    token: { status: 200, body: 'token-1' },
    userData: { status: 404, body: '' },
  });
  assert.equal(missing.code, 1);
  assert.equal(missing.env, null);
});
