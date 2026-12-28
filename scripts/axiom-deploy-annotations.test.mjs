import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { load } from 'js-yaml';

function workflow(name) {
  return load(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
}

const SHA = 'a'.repeat(40);

// Every production release surface that must emit an Axiom deploy annotation.
// Worker deploys stay out: their workflow_run STS policies cannot grant bundle
// secrets, so an annotate job there could never read the token.
const TARGETS = [
  {
    file: 'kilo-app-release',
    job: 'annotate-release',
    needs: 'build-and-submit',
    workload: 'ci-kilo-app-release',
    datasets: 'vercel',
    service: 'kilo-app',
  },
  {
    file: 'extension-store-release',
    job: 'annotate-release',
    needs: 'release',
    workload: 'ci-cloud-extension-release',
    datasets: 'vercel',
    service: 'kilo-extension',
  },
];

describe('Axiom deploy annotation wiring', () => {
  for (const target of TARGETS) {
    test(`${target.file} annotates its production release`, () => {
      const doc = workflow(target.file);
      const job = doc.jobs[target.job];
      assert.ok(job, `${target.file} must define the ${target.job} job`);
      const needs = Array.isArray(job.needs) ? job.needs : [job.needs];
      assert.ok(needs.includes(target.needs), `${target.job} must need ${target.needs}`);
      assert.match(String(job.if), /Kilo-Org\/cloud/);
      assert.match(String(job.if), /refs\/heads\/main/);
      // Explicit gate, never implicit success(): a skipped transitive
      // ancestor (kilo-app always skips reuse or validate) would otherwise
      // skip the annotation on every successful release.
      assert.match(String(job.if), /!cancelled\(\)/, `${target.job} must gate on !cancelled()`);
      assert.ok(
        String(job.if).includes(`needs.${target.needs}.result == 'success'`),
        `${target.job} must explicitly require ${target.needs} success`
      );
      assert.equal(job.permissions['id-token'], 'write');
      assert.equal(job.permissions.contents, 'read');
      assert.equal(
        job['continue-on-error'],
        true,
        `${target.job} must never fail the release at job level`
      );

      const read = job.steps.find(step => step.uses === './.github/actions/sts-bundle');
      assert.ok(read, `${target.job} must read the Axiom token from STS`);
      assert.equal(read.with.workload, target.workload);
      assert.equal(read.with.secrets, 'AXIOM_ANNOTATION_TOKEN');
      assert.equal(
        read['continue-on-error'],
        true,
        'a failed token read must only skip the annotation'
      );

      const annotate = job.steps.find(
        step => step.uses === './.github/actions/axiom-deploy-annotation'
      );
      assert.ok(annotate, `${target.job} must post the Axiom annotation`);
      assert.equal(annotate['continue-on-error'], true);
      assert.equal(annotate.with.datasets, target.datasets);
      assert.equal(annotate.with.service, target.service);
      assert.match(String(annotate.with.sha), /github\.sha/);
      assert.match(String(annotate.with.token), /AXIOM_ANNOTATION_TOKEN/);

      // The STS policy of the workload must grant the key the job reads.
      const policy = load(
        readFileSync(
          new URL(`../services/sts/policy/${target.workload}.yaml`, import.meta.url),
          'utf8'
        )
      );
      assert.ok(
        policy.secrets.includes('AXIOM_ANNOTATION_TOKEN'),
        `${target.workload} must grant AXIOM_ANNOTATION_TOKEN`
      );
    });
  }

  test('the Vercel promote annotation stays intact', () => {
    const promote = workflow('promote-vercel-deployment');
    const annotate = promote.jobs.promote.steps.find(
      step => step.name === 'Annotate production deployment in Axiom'
    );
    assert.ok(annotate);
    assert.match(annotate.run, /https:\/\/api\.axiom\.co\/v2\/annotations/);
  });
});

function runAnnotate(env) {
  const dir = mkdtempSync(join(tmpdir(), 'axiom-annotate-'));
  try {
    return runAnnotateIn(dir, env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runAnnotateIn(dir, env) {
  const bin = join(dir, 'bin');
  const capture = join(dir, 'capture');
  spawnSync('mkdir', ['-p', bin, capture]);
  writeFileSync(
    join(bin, 'sleep'),
    [
      '#!/bin/sh',
      'printf "%s\\n" "$*" >> "$CURL_CAPTURE/sleep"',
      'printf "token=%s url=%s\\n" "${ACTIONS_ID_TOKEN_REQUEST_TOKEN+set}" "${ACTIONS_ID_TOKEN_REQUEST_URL+set}" >> "$CURL_CAPTURE/sleep-env"',
      'exit 0',
      '',
    ].join('\n')
  );
  writeFileSync(
    join(bin, 'curl'),
    [
      '#!/bin/sh',
      'printf "token=%s url=%s\\n" "${ACTIONS_ID_TOKEN_REQUEST_TOKEN+set}" "${ACTIONS_ID_TOKEN_REQUEST_URL+set}" >> "$CURL_CAPTURE/curl-env"',
      'printf "%s\\n" "$@" > "$CURL_CAPTURE/args"',
      'cat > "$CURL_CAPTURE/stdin"',
      'count=$(cat "$CURL_CAPTURE/count" 2>/dev/null || echo 0)',
      'count=$((count + 1)); printf "%s" "$count" > "$CURL_CAPTURE/count"',
      'if [ -n "$CURL_FAIL" ]; then echo "curl: (22) 503" >&2; exit 22; fi',
      'if [ -n "$CURL_FAIL_ATTEMPTS" ] && [ "$count" -le "$CURL_FAIL_ATTEMPTS" ]; then',
      '  echo "curl: (22) 503" >&2; exit 22',
      'fi',
      'echo \'{"id":"annotation-1"}\'',
      '',
    ].join('\n')
  );
  chmodSync(join(bin, 'curl'), 0o755);
  chmodSync(join(bin, 'sleep'), 0o755);
  const script = new URL('../.github/actions/axiom-deploy-annotation/annotate.sh', import.meta.url)
    .pathname;
  const result = spawnSync('bash', [script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      CURL_CAPTURE: capture,
      ...env,
    },
  });
  const read = name => {
    try {
      return readFileSync(join(capture, name), 'utf8');
    } catch {
      return '';
    }
  };
  return {
    result,
    args: read('args'),
    stdin: read('stdin'),
    count: read('count'),
    sleeps: read('sleep').split('\n').filter(Boolean),
    curlEnv: read('curl-env'),
    sleepEnv: read('sleep-env'),
  };
}

const BASE_ENV = {
  INPUT_TOKEN: 'test-token',
  INPUT_DATASETS: 'vercel,kilocode-app',
  INPUT_SERVICE: 'kilo-app',
  INPUT_SHA: SHA,
  INPUT_VERSION: '1.2.3',
  INPUT_URL: 'https://example.invalid/run',
  CURL_FAIL: '',
  CURL_FAIL_ATTEMPTS: '',
};

describe('axiom-deploy-annotation script', () => {
  test('posts one annotation with service, SHA, version and both datasets', () => {
    const { result, args, stdin, count, sleeps } = runAnnotate(BASE_ENV);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(count, '1');
    assert.deepEqual(sleeps, []);
    assert.match(result.stdout, /Created Axiom annotation for kilo-app deployment aaaaaaaa/);
    assert.doesNotMatch(result.stdout, /::warning::/);
    assert.match(args, /https:\/\/api\.axiom\.co\/v2\/annotations/);
    // The token travels in the curl stdin config, never in argv.
    assert.doesNotMatch(args, /test-token/);
    assert.match(stdin, /Authorization: Bearer test-token/);
    const payloadLine = args.split('\n').find(line => line.startsWith('{'));
    assert.ok(payloadLine, `payload missing from curl args: ${args}`);
    const payload = JSON.parse(payloadLine);
    assert.deepEqual(payload.datasets, ['vercel', 'kilocode-app']);
    assert.equal(payload.type, 'kilo-app-production-deployment');
    assert.match(payload.title, /kilo-app · aaaaaaaa/);
    assert.match(payload.description, new RegExp(`service=kilo-app sha=${SHA} version=1\\.2\\.3`));
    assert.equal(payload.url, 'https://example.invalid/run');
    assert.match(payload.time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  test('scrubs GitHub OIDC request environment variables before subprocesses', () => {
    const token = 'oidc-request-token-secret';
    const url = 'https://token.actions.githubusercontent.com/oidc-request?value=secret';
    const { result, args, stdin, count, sleeps, curlEnv, sleepEnv } = runAnnotate({
      ...BASE_ENV,
      CURL_FAIL_ATTEMPTS: '1',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: token,
      ACTIONS_ID_TOKEN_REQUEST_URL: url,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(count, '2', 'transient retry must exercise both curl and sleep stubs');
    assert.deepEqual(sleeps, ['2']);
    assert.equal(curlEnv, 'token= url=\n'.repeat(2), 'stubbed curl must see OIDC vars unset');
    assert.equal(sleepEnv, 'token= url=\n', 'stubbed sleep must see OIDC vars unset');
    for (const value of [token, url]) {
      assert.ok(!result.stdout.includes(value), `stdout leaked ${value}`);
      assert.ok(!result.stderr.includes(value), `stderr leaked ${value}`);
      assert.ok(!args.includes(value), `curl args leaked ${value}`);
      assert.ok(!stdin.includes(value), `curl stdin leaked ${value}`);
    }
  });

  test('a missing token skips without calling Axiom', () => {
    const { result, count } = runAnnotate({ ...BASE_ENV, INPUT_TOKEN: '' });
    assert.equal(result.status, 0);
    assert.equal(count, '');
    assert.match(result.stdout, /Skipping deployment annotation/);
  });

  test('Axiom failures retry three times then warn without failing', () => {
    const { result, count, sleeps } = runAnnotate({ ...BASE_ENV, CURL_FAIL: '1' });
    assert.equal(result.status, 0, 'an annotation failure must never fail a deploy');
    assert.equal(count, '3');
    assert.deepEqual(sleeps, ['2', '2'], 'sleep only between failed attempts');
    assert.match(result.stdout, /Axiom annotation attempt 3\/3 failed \(curl exit 22\)/);
    assert.match(result.stdout, /::warning::Failed to create Axiom annotation/);
  });

  test('a transient Axiom failure recovers on retry without warning', () => {
    const { result, count, sleeps } = runAnnotate({ ...BASE_ENV, CURL_FAIL_ATTEMPTS: '1' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(count, '2', 'must stop retrying after the first success');
    assert.deepEqual(sleeps, ['2']);
    assert.match(result.stdout, /Axiom annotation attempt 1\/3 failed \(curl exit 22\)/);
    assert.match(result.stdout, /Created Axiom annotation for kilo-app deployment aaaaaaaa/);
    assert.doesNotMatch(result.stdout, /::warning::/);
  });

  test('an empty or unset URL is omitted from the annotation payload', () => {
    const unsetEnv = { ...BASE_ENV };
    delete unsetEnv.INPUT_URL;
    for (const env of [{ ...BASE_ENV, INPUT_URL: '' }, unsetEnv]) {
      const { result, args, count } = runAnnotate(env);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(count, '1');
      const payloadLine = args.split('\n').find(line => line.startsWith('{'));
      assert.ok(payloadLine, `payload missing from curl args: ${args}`);
      const payload = JSON.parse(payloadLine);
      assert.equal(Object.hasOwn(payload, 'url'), false);
      assert.deepEqual(payload.datasets, ['vercel', 'kilocode-app']);
      assert.equal(payload.type, 'kilo-app-production-deployment');
      assert.equal(payload.title, 'kilo-app · aaaaaaaa');
      assert.match(
        payload.description,
        new RegExp(`service=kilo-app sha=${SHA} version=1\\.2\\.3`)
      );
      assert.match(payload.time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    }
  });

  test('an empty or unset version is omitted without a trailing space', () => {
    const unsetVersion = { ...BASE_ENV };
    delete unsetVersion.INPUT_VERSION;
    const unsetBoth = { ...BASE_ENV };
    delete unsetBoth.INPUT_VERSION;
    delete unsetBoth.INPUT_URL;
    const cases = [
      { env: { ...BASE_ENV, INPUT_VERSION: '' }, url: true },
      { env: { ...unsetVersion, INPUT_URL: '' }, url: false },
      { env: unsetVersion, url: true },
      { env: unsetBoth, url: false },
    ];
    for (const { env, url } of cases) {
      const { result, args, count } = runAnnotate(env);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(count, '1');
      const payload = JSON.parse(args.split('\n').find(line => line.startsWith('{')));
      assert.equal(payload.description, `service=kilo-app sha=${SHA}`);
      assert.doesNotMatch(payload.description, /version=| $/);
      assert.equal(Object.hasOwn(payload, 'url'), url);
    }
  });

  test('sends authorization, organization and content-type headers through curl config', () => {
    const unsetOrg = { ...BASE_ENV };
    delete unsetOrg.AXIOM_ORG_ID;
    for (const env of [{ ...BASE_ENV, AXIOM_ORG_ID: '' }, unsetOrg]) {
      const { result, stdin, count } = runAnnotate(env);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(count, '1');
      assert.equal(
        stdin,
        [
          'header = "Authorization: Bearer test-token"',
          'header = "X-Axiom-Org-Id: kilo-code-nvjh"',
          'header = "Content-Type: application/json"',
          '',
        ].join('\n')
      );
    }

    const overridden = runAnnotate({ ...BASE_ENV, AXIOM_ORG_ID: 'custom-org' });
    assert.equal(overridden.result.status, 0, overridden.result.stdout + overridden.result.stderr);
    assert.equal(overridden.count, '1');
    assert.match(overridden.stdin, /^header = "X-Axiom-Org-Id: custom-org"$/m);
    assert.match(overridden.stdin, /^header = "Content-Type: application\/json"$/m);
    assert.match(overridden.stdin, /^header = "Authorization: Bearer test-token"$/m);
  });

  test('invokes curl with -q first and hardened request flags', () => {
    const { result, args, count } = runAnnotate(BASE_ENV);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(count, '1');
    const argv = args.split('\n').filter(Boolean);
    const payload = argv[argv.indexOf('--data') + 1];
    assert.ok(payload?.startsWith('{'), `payload missing from curl args: ${args}`);
    assert.deepEqual(argv, [
      '-q',
      '--fail-with-body',
      '--silent',
      '--show-error',
      '--config',
      '-',
      '--connect-timeout',
      '10',
      '--max-time',
      '30',
      '--proto',
      '=https',
      '--request',
      'POST',
      '--data',
      payload,
      'https://api.axiom.co/v2/annotations',
    ]);
  });

  test('an invalid dataset name skips without calling Axiom', () => {
    const { result, count } = runAnnotate({ ...BASE_ENV, INPUT_DATASETS: 'bad dataset!' });
    assert.equal(result.status, 0);
    assert.equal(count, '');
  });

  test('a dataset name with an internal space is rejected, not collapsed', () => {
    const { result, count } = runAnnotate({ ...BASE_ENV, INPUT_DATASETS: 'foo bar' });
    assert.equal(result.status, 0);
    assert.equal(count, '');
    assert.match(result.stdout, /a dataset name is invalid/);
  });

  test('whitespace around commas is trimmed and the datasets post', () => {
    const { result, args, count } = runAnnotate({
      ...BASE_ENV,
      INPUT_DATASETS: ' vercel , kilocode-app ',
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(count, '1');
    const payload = JSON.parse(args.split('\n').find(line => line.startsWith('{')));
    assert.deepEqual(payload.datasets, ['vercel', 'kilocode-app']);
  });

  test('a token that could rewrite the curl config skips without calling Axiom', () => {
    for (const token of ['tok"en', 'tok\\en', 'tok en', 'tok\nen', 'tok\ren', 'tok\ten']) {
      const { result, count } = runAnnotate({ ...BASE_ENV, INPUT_TOKEN: token });
      assert.equal(result.status, 0, JSON.stringify(token));
      assert.equal(count, '', JSON.stringify(token));
      assert.match(result.stdout, /token or org id is invalid/, JSON.stringify(token));
    }
  });

  test('an org id that could rewrite the curl config skips without calling Axiom', () => {
    for (const orgId of ['org"id', 'org\nid', 'org id', 'org\\id']) {
      const { result, count } = runAnnotate({ ...BASE_ENV, AXIOM_ORG_ID: orgId });
      assert.equal(result.status, 0, JSON.stringify(orgId));
      assert.equal(count, '', JSON.stringify(orgId));
      assert.match(result.stdout, /token or org id is invalid/, JSON.stringify(orgId));
    }
  });

  test('accepts lowercase hex SHAs at the minimum and maximum lengths', () => {
    const cases = [
      { sha: '0123456', shortSha: '0123456' },
      { sha: '0123456789abcdef'.repeat(4), shortSha: '01234567' },
    ];
    for (const { sha, shortSha } of cases) {
      const { result, args, count, sleeps } = runAnnotate({ ...BASE_ENV, INPUT_SHA: sha });
      assert.equal(result.status, 0, `${sha.length}: ${result.stdout}${result.stderr}`);
      assert.equal(count, '1', `${sha.length}-char SHA must post one annotation`);
      assert.deepEqual(sleeps, []);
      assert.doesNotMatch(result.stdout, /::warning::/, `${sha.length}-char SHA must not warn`);
      assert.match(
        result.stdout,
        new RegExp(`Created Axiom annotation for kilo-app deployment ${shortSha}`)
      );
      const payload = JSON.parse(args.split('\n').find(line => line.startsWith('{')));
      assert.equal(payload.title, `kilo-app · ${shortSha}`);
      assert.equal(payload.description, `service=kilo-app sha=${sha} version=1.2.3`);
    }
  });

  test('rejects empty, malformed, wrong-case, and out-of-range SHAs without posting', () => {
    const unsetEnv = { ...BASE_ENV };
    delete unsetEnv.INPUT_SHA;
    const invalidShas = [
      ['', ''],
      ['unset', undefined],
      ['6-char', 'abcdef'],
      ['65-char', 'a'.repeat(65)],
      ['uppercase', 'ABCDEF1'],
      ['mixed case', 'abcdefA'],
      ['non-hex', 'abcdefg'],
      ['leading space', ' abcdef1'],
      ['trailing space', 'abcdef1 '],
      ['internal space', 'abc def1'],
      ['trailing newline', 'abcdef1\n'],
      ['embedded newline', 'abc\ndef1'],
      ['tab', 'abcdef1\t'],
    ];
    for (const [label, sha] of invalidShas) {
      const env = sha === undefined ? unsetEnv : { ...BASE_ENV, INPUT_SHA: sha };
      const { result, count } = runAnnotate(env);
      assert.equal(result.status, 0, `${label}: ${result.stdout}${result.stderr}`);
      assert.equal(count, '', `${label} SHA must not call Axiom`);
      assert.match(
        result.stdout,
        /::warning::Skipping deployment annotation because the SHA is invalid/,
        `${label}: ${result.stdout}`
      );
    }
  });
});
