import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const checker = fileURLToPath(new URL('./verify-gcp-kms-envelopes.sh', import.meta.url));
const keys = ['scm-oauth', 'slack-oauth', 'byoc-credentials', 'cloud-agent-env', 'kiloclaw-env'];
const accounts = ['web', 'git', 'agent', 'claw'];

// Only the read operations exist. Model direct policy and inherited access separately.
const fake = String.raw`#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
scenario = os.environ['SCENARIO']
domain = '@test.iam.gserviceaccount.com'
encrypt = 'cloudkms.cryptoKeyVersions.useToEncrypt'
decrypt = 'cloudkms.cryptoKeyVersions.useToDecrypt'
readers = {'scm-oauth': 'git', 'slack-oauth': 'web', 'byoc-credentials': 'agent',
           'cloud-agent-env': 'agent', 'kiloclaw-env': 'claw'}
writers = {'scm-oauth': 'git', 'cloud-agent-env': 'agent'}
if os.path.basename(sys.argv[0]) == 'curl':
    assert args[0] == '--disable' and not any('fake-bearer' in a for a in args)
    assert 'token' not in os.environ
    account = sys.stdin.read().split('fake-bearer-')[1].split('"')[0]
    url = args[-1]
    assert url.endswith(':testIamPermissions')
    key = url.split('/')[-1].split(':')[0]
    assert set(json.loads(args[args.index('--data') + 1])['permissions']) == {encrypt, decrypt}
    with open('probes', 'a') as f:
        print(account, key, file=f)
    allowed = []
    if account in ('web', writers.get(key)):
        allowed.append(encrypt)
    if account == readers[key] or scenario == 'inherited':
        allowed.append(decrypt)
    if scenario == 'malformed' and not allowed:
        print('{"permissions":null}')
    else:
        print(json.dumps({'permissions': allowed} if allowed else {}))
elif args[:2] == ['auth', 'print-access-token']:
    print('fake-bearer-' + args[2].split('=')[1].split('@')[0])
elif args[:3] == ['kms', 'keys', 'describe']:
    state = 'DISABLED' if scenario == 'disabled' else 'ENABLED'
    print('ENCRYPT_DECRYPT', 'SOFTWARE', 'GOOGLE_SYMMETRIC_ENCRYPTION', '7776000s', state, sep='\t')
elif args[:3] == ['kms', 'keys', 'get-iam-policy']:
    key = args[3]
    bindings = []
    for role, account in [('Encrypter', 'web'), ('Encrypter', writers.get(key)), ('Decrypter', readers[key])]:
        if account and not (scenario == 'missing' and account == 'git'):
            bindings.append({'role': 'roles/cloudkms.cryptoKey' + role, 'members': ['serviceAccount:' + account + domain]})
    print(json.dumps({'bindings': bindings}))
else:
    sys.exit('unexpected operation')
`;

function run(t, scenario) {
  const cwd = mkdtempSync(join(tmpdir(), 'kms-check-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const command of ['gcloud', 'curl']) {
    writeFileSync(join(cwd, command), fake, { mode: 0o755 });
  }
  const result = spawnSync('bash', ['-x', checker], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: `${cwd}:/usr/bin:/bin`,
      SCENARIO: scenario,
      KILO_GCP_PROJECT: 'test',
      WEB_SA_EMAIL: 'web@test.iam.gserviceaccount.com',
      GIT_TOKEN_SERVICE_SA_EMAIL: 'git@test.iam.gserviceaccount.com',
      CLOUD_AGENT_NEXT_SA_EMAIL: 'agent@test.iam.gserviceaccount.com',
      KILOCLAW_SA_EMAIL: 'claw@test.iam.gserviceaccount.com',
    },
  });
  assert.doesNotMatch(result.stdout + result.stderr, /fake-bearer-/);
  return { ...result, cwd };
}

test('checks both permissions for every account and key without exposing tokens', t => {
  const result = run(t, 'valid');
  assert.equal(result.status, 0, result.stderr);
  const probes = readFileSync(join(result.cwd, 'probes'), 'utf8').trim().split('\n');
  assert.deepEqual(probes.sort(), accounts.flatMap(a => keys.map(k => `${a} ${k}`)).sort());
});

for (const [scenario, error] of [
  ['disabled', /enabled primary version/],
  ['missing', /scm-oauth is missing/],
  ['inherited', /Unexpected effective access for web@.* on scm-oauth/],
  ['malformed', /permission check failed/],
]) {
  test(`rejects ${scenario} configuration or permissions`, t => {
    const result = run(t, scenario);
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
  });
}
