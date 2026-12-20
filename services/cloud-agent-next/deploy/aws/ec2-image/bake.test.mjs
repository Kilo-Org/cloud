import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const bake = fileURLToPath(new URL('./bake.sh', import.meta.url));

/**
 * A fake `aws` that records each call and answers like a bake that succeeds. With `notListedFirst`,
 * the first describe-instances call fails as for an instance that EC2 does not list yet.
 * `instanceState` replaces the stopped builder, and `terminateFails` refuses every termination.
 */
function fakeAws(
  root,
  {
    encryptedByDefault = 'False',
    notListedFirst = false,
    instanceState = 'stopped\\tClient.InstanceInitiatedShutdown',
    terminateFails = false,
  } = {}
) {
  const log = join(root, 'calls.log');
  const aws = join(root, 'aws');
  writeFileSync(
    aws,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
*get-ebs-encryption-by-default*) echo ${encryptedByDefault} ;;
*run-instances*)
  for arg do
    case "$arg" in
      file://*) cp "\${arg#file://}" '${root}/user-data' ;;
    esac
  done
  echo i-0123456789abcdef0 ;;
*describe-instances*)
  if [ ${notListedFirst ? 1 : 0} = 1 ] && [ ! -e '${root}/seen' ]; then : > '${root}/seen'; echo 'InvalidInstanceID.NotFound' >&2; exit 254; fi
  printf '${instanceState}\\n' ;;
*terminate-instances*) [ ${terminateFails ? 1 : 0} = 1 ] && { echo 'UnauthorizedOperation' >&2; exit 254; }; : ;;
*create-image*) echo ami-0abcdef1234567890 ;;
*describe-images*'Images[0].State'*) echo available ;;
*describe-images*) echo '' ;;
esac
`
  );
  chmodSync(aws, 0o755);
  return log;
}

function run(root, args, env = {}) {
  return spawnSync('sh', [bake, ...args], {
    encoding: 'utf8',
    env: {
      PATH: `${root}:${process.env.PATH}`,
      AWS_REGION: 'us-east-1',
      KILO_BAKE_SUBNET_ID: 'subnet-0123',
      KILO_BAKE_SECURITY_GROUP_ID: 'sg-0123',
      ...env,
    },
  });
}

test('a base bake launches a tagged builder in the bake network and prints the image last', () => {
  const root = mkdtempSync(join(tmpdir(), 'bake-test-'));
  try {
    const log = fakeAws(root, { notListedFirst: true });
    const result = run(root, ['base', 'ami-0debian'], { KILO_BAKE_RUN_TAG: '1234-1' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim().split('\n').at(-1), 'Image ami-0abcdef1234567890');
    const calls = readFileSync(log, 'utf8');
    const launch = calls.split('\n').find(line => line.includes('run-instances'));
    assert.match(launch, /--image-id ami-0debian/);
    assert.match(launch, /SubnetId=subnet-0123,Groups=sg-0123,AssociatePublicIpAddress=true/);
    assert.match(launch, /--client-token kilo-bake-1234-1-base/);
    assert.match(
      launch,
      /ResourceType=instance,Tags=\[[^\]]*\{Key=kilo:purpose,Value=image-bake\},\{Key=kilo:bake-run,Value=1234-1\}\]/
    );
    assert.match(
      launch,
      /ResourceType=volume,Tags=\[\{Key=kilo:purpose,Value=image-bake\},\{Key=kilo:bake-run,Value=1234-1\}\]/
    );
    assert.doesNotMatch(launch, /Encrypted=true/);
    assert.doesNotMatch(launch, /--iam-instance-profile/);
    assert.match(
      readFileSync(join(root, 'user-data'), 'utf8'),
      /runcmd:\n {2}- \[\/bin\/sh, \/run\/kilo-bake\.sh\]\n$/
    );
    const image = calls.split('\n').find(line => line.includes('create-image'));
    const digest = createHash('sha256')
      .update(readFileSync(new URL('./toolset.sh', import.meta.url)))
      .digest('hex');
    assert.ok(
      image.includes(
        `ResourceType=image,Tags=[{Key=kilo:image-layer,Value=base},{Key=kilo:purpose,Value=image-bake},{Key=kilo:toolset-sha256,Value=${digest}}]`
      )
    );
    assert.match(
      image,
      /ResourceType=snapshot,Tags=\[\{Key=kilo:image-layer,Value=base\},\{Key=kilo:purpose,Value=image-bake\}\]/
    );
    assert.match(calls, /terminate-instances --instance-ids i-0123456789abcdef0/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a release bake stages the bundle and passes the builder instance profile', () => {
  const root = mkdtempSync(join(tmpdir(), 'bake-test-'));
  try {
    const log = fakeAws(root);
    const bundle = join(root, 'bundle.tar.gz');
    writeFileSync(bundle, 'bundle');
    const result = run(root, ['release', 'ami-0base', bundle], {
      KILO_BAKE_BUCKET: 'release-bucket',
      KILO_BAKE_INSTANCE_PROFILE: 'builder-profile',
      KILO_BAKE_RUN_TAG: '1234-2',
    });
    assert.equal(result.status, 0, result.stderr);
    const calls = readFileSync(log, 'utf8');
    assert.match(
      calls,
      /s3 cp --quiet .*bundle\.tar\.gz s3:\/\/release-bucket\/ec2-image\/[a-f0-9]{64}\.tar\.gz/
    );
    assert.match(calls, /--iam-instance-profile Name=builder-profile/);
    const image = calls.split('\n').find(line => line.includes('create-image'));
    const digest = createHash('sha256').update('bundle').digest('hex');
    assert.ok(
      image.includes(`{Key=kilo:bake-run,Value=1234-2},{Key=kilo:bundle-sha256,Value=${digest}}`)
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a release bake verifies the bundled manifest and enables only its enable subset', () => {
  const root = mkdtempSync(join(tmpdir(), 'bake-test-'));
  try {
    fakeAws(root);
    const bundle = join(root, 'bundle.tar.gz');
    writeFileSync(bundle, 'bundle');
    const result = run(root, ['release', 'ami-0base', bundle], {
      KILO_BAKE_BUCKET: 'release-bucket',
      KILO_BAKE_INSTANCE_PROFILE: 'builder-profile',
      KILO_BAKE_RUN_TAG: '1234-3',
    });
    assert.equal(result.status, 0, result.stderr);
    const script = readFileSync(join(root, 'user-data'), 'utf8')
      .split('\n')
      .filter(line => line.startsWith('      '))
      .map(line => line.slice(6))
      .join('\n');
    const lines = script.split('\n');
    const start = lines.indexOf('enabled_units=""');
    const end = lines.findIndex(
      (line, index) => index > start && line.startsWith('test -f /etc/sysctl.d/90-kilo-proxy.conf')
    );
    assert.ok(start >= 0 && end > start, 'bake emits manifest-driven unit verification');
    const verification = lines.slice(start, end).join('\n');
    const manifest = readFileSync(new URL('./systemd-units.manifest', import.meta.url), 'utf8');
    const units = manifest
      .trim()
      .split('\n')
      .map(line => {
        const [unit, mode] = line.split(/\s+/);
        return { unit, mode };
      });

    const unpack = join(root, 'unpack');
    const systemd = join(root, 'systemd');
    const bin = join(root, 'bin');
    mkdirSync(unpack);
    mkdirSync(systemd);
    mkdirSync(bin);
    writeFileSync(join(unpack, 'systemd-units.manifest'), manifest);
    const log = join(root, 'systemctl.log');
    const disabled = join(root, 'disabled');
    const systemctl = join(bin, 'systemctl');
    writeFileSync(
      systemctl,
      `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
if [ "$1" = is-enabled ]; then
  [ "$#" = 2 ] || exit 1
  if [ -f '${disabled}' ] && grep -qxF "$2" '${disabled}'; then exit 1; fi
fi
exit 0
`
    );
    chmodSync(systemctl, 0o755);
    for (const { unit } of units) writeFileSync(join(systemd, unit), '');
    const check = [
      `PATH='${bin}':"$PATH"`,
      `unpack='${unpack}'`,
      verification.replaceAll('/etc/systemd/system/', `${systemd}/`),
    ].join('\n');

    execFileSync('sh', ['-eu', '-c', check]);
    assert.deepEqual(
      readFileSync(log, 'utf8').trim().split('\n'),
      units.filter(({ mode }) => mode === 'enable').map(({ unit }) => `is-enabled ${unit}`)
    );
    writeFileSync(disabled, 'kilo-role.service\n');
    assert.throws(() => execFileSync('sh', ['-eu', '-c', check]));
    rmSync(disabled);
    rmSync(join(systemd, 'kilo-role.service'));
    assert.throws(() => execFileSync('sh', ['-eu', '-c', check]));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a bake refuses to start without a security group or with EBS encryption by default', () => {
  const root = mkdtempSync(join(tmpdir(), 'bake-test-'));
  try {
    fakeAws(root);
    const missing = run(root, ['base', 'ami-0debian'], { KILO_BAKE_SECURITY_GROUP_ID: '' });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /KILO_BAKE_SECURITY_GROUP_ID/);
    rmSync(join(root, 'calls.log'), { force: true });
    const log = fakeAws(root, { encryptedByDefault: 'True' });
    const encrypted = run(root, ['base', 'ami-0debian']);
    assert.notEqual(encrypted.status, 0);
    assert.match(encrypted.stderr, /EBS encryption by default is enabled/);
    assert.doesNotMatch(readFileSync(log, 'utf8'), /run-instances/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a terminated builder fails the bake at once, and a failed termination is retried and reported', () => {
  const root = mkdtempSync(join(tmpdir(), 'bake-test-'));
  try {
    const log = fakeAws(root, {
      instanceState: 'terminated\\tServer.InternalError',
      terminateFails: true,
    });
    const result = run(root, ['base', 'ami-0debian']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /the builder is terminated \(Server\.InternalError\)/);
    assert.match(result.stderr, /could not terminate builder i-0123456789abcdef0/);
    const calls = readFileSync(log, 'utf8');
    assert.equal(
      calls.match(/describe-instances/g)?.length,
      1,
      'the bake polled a terminated builder'
    );
    assert.equal(calls.match(/terminate-instances/g)?.length, 3);
    assert.doesNotMatch(calls, /create-image/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a bake refuses a run tag that EC2 tags or client tokens cannot carry', () => {
  const root = mkdtempSync(join(tmpdir(), 'bake-test-'));
  try {
    const log = fakeAws(root);
    for (const tag of ['run,1', 'x'.repeat(41)]) {
      const result = run(root, ['base', 'ami-0debian'], { KILO_BAKE_RUN_TAG: tag });
      assert.equal(result.status, 2);
      assert.match(result.stderr, /KILO_BAKE_RUN_TAG/);
    }
    assert.throws(() => readFileSync(log, 'utf8'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
