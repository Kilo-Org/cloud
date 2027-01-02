import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const bake = fileURLToPath(new URL('./bake.sh', import.meta.url));

function tagContract() {
  const entries = {};
  for (const line of readFileSync(new URL('./image-tags.env', import.meta.url), 'utf8').split(
    '\n'
  )) {
    const match = /^([A-Z0-9_]+)='([^']*)'$/.exec(line);
    if (match) entries[match[1]] = match[2];
  }
  for (const name of [
    'KILO_IMAGE_TAG_PURPOSE',
    'KILO_IMAGE_TAG_PURPOSE_VALUE',
    'KILO_IMAGE_TAG_LAYER',
    'KILO_IMAGE_TAG_LAYER_BASE',
    'KILO_IMAGE_TAG_LAYER_RELEASE',
    'KILO_IMAGE_TAG_BAKE_RUN',
    'KILO_IMAGE_TAG_TOOLSET_SHA256',
    'KILO_IMAGE_TAG_BUNDLE_SHA256',
  ]) {
    assert.equal(typeof entries[name], 'string', `contract defines ${name}`);
  }
  return entries;
}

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
  const contract = tagContract();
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
    assert.ok(
      launch.includes(
        `ResourceType=instance,Tags=[{Key=Name,Value=kilo-image-bake-base},{Key=${contract.KILO_IMAGE_TAG_PURPOSE},Value=${contract.KILO_IMAGE_TAG_PURPOSE_VALUE}},{Key=${contract.KILO_IMAGE_TAG_BAKE_RUN},Value=1234-1}]`
      )
    );
    assert.ok(
      launch.includes(
        `ResourceType=volume,Tags=[{Key=${contract.KILO_IMAGE_TAG_PURPOSE},Value=${contract.KILO_IMAGE_TAG_PURPOSE_VALUE}},{Key=${contract.KILO_IMAGE_TAG_BAKE_RUN},Value=1234-1}]`
      )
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
        `ResourceType=image,Tags=[{Key=${contract.KILO_IMAGE_TAG_LAYER},Value=${contract.KILO_IMAGE_TAG_LAYER_BASE}},{Key=${contract.KILO_IMAGE_TAG_PURPOSE},Value=${contract.KILO_IMAGE_TAG_PURPOSE_VALUE}},{Key=${contract.KILO_IMAGE_TAG_TOOLSET_SHA256},Value=${digest}}]`
      )
    );
    assert.ok(
      image.includes(
        `ResourceType=snapshot,Tags=[{Key=${contract.KILO_IMAGE_TAG_LAYER},Value=${contract.KILO_IMAGE_TAG_LAYER_BASE}},{Key=${contract.KILO_IMAGE_TAG_PURPOSE},Value=${contract.KILO_IMAGE_TAG_PURPOSE_VALUE}}]`
      )
    );
    assert.match(calls, /terminate-instances --instance-ids i-0123456789abcdef0/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a release bake stages the bundle and passes the builder instance profile', () => {
  const contract = tagContract();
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
      image.includes(
        `ResourceType=image,Tags=[{Key=${contract.KILO_IMAGE_TAG_LAYER},Value=${contract.KILO_IMAGE_TAG_LAYER_RELEASE}},{Key=${contract.KILO_IMAGE_TAG_PURPOSE},Value=${contract.KILO_IMAGE_TAG_PURPOSE_VALUE}},{Key=${contract.KILO_IMAGE_TAG_BAKE_RUN},Value=1234-2},{Key=${contract.KILO_IMAGE_TAG_BUNDLE_SHA256},Value=${digest}}]`
      )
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

test('the publish role creates templates only with If-None-Match: *', () => {
  const template = JSON.parse(
    readFileSync(new URL('../template.release-account.json', import.meta.url), 'utf8')
  );
  const uploads = template.Resources.PublishRole.Properties.Policies.flatMap(
    policy => policy.PolicyDocument.Statement
  ).filter(statement => [statement.Action].flat().includes('s3:PutObject'));
  // A mere presence check would admit an ETag precondition that overwrites a published template.
  assert.deepEqual(
    uploads.map(statement => statement.Condition),
    [{ StringEquals: { 's3:if-none-match': '*' } }]
  );
});

test('the image tag contract matches the release-account IAM policy and resource tags', () => {
  const contract = tagContract();
  const template = JSON.parse(
    readFileSync(new URL('../template.release-account.json', import.meta.url), 'utf8')
  );
  const resources = template.Resources;
  for (const name of [
    'BakeVpc',
    'BakeInternetGateway',
    'BakeSubnet',
    'BakeRouteTable',
    'BakeSecurityGroup',
    'BuilderRole',
  ]) {
    const tags = resources[name].Properties.Tags;
    const purpose = tags.find(tag => tag.Key === contract.KILO_IMAGE_TAG_PURPOSE);
    assert.equal(
      purpose?.Value,
      contract.KILO_IMAGE_TAG_PURPOSE_VALUE,
      `${name} carries the bake purpose tag`
    );
  }
  const statement = (role, sid) =>
    resources[role].Properties.Policies.flatMap(policy => policy.PolicyDocument.Statement).find(
      item => item.Sid === sid
    );
  const requestPurpose = `aws:RequestTag/${contract.KILO_IMAGE_TAG_PURPOSE}`;
  const resourcePurpose = `aws:ResourceTag/${contract.KILO_IMAGE_TAG_PURPOSE}`;
  const resourceLayer = `aws:ResourceTag/${contract.KILO_IMAGE_TAG_LAYER}`;
  assert.equal(
    statement('BakeRole', 'LaunchTaggedBuilder').Condition.StringEquals[requestPurpose],
    contract.KILO_IMAGE_TAG_PURPOSE_VALUE
  );
  assert.equal(
    statement('BakeRole', 'ManageTaggedBuilders').Condition.StringEquals[resourcePurpose],
    contract.KILO_IMAGE_TAG_PURPOSE_VALUE
  );
  const publish = statement('PublishRole', 'PublishBakedImages').Condition.StringEquals;
  assert.equal(publish[resourcePurpose], contract.KILO_IMAGE_TAG_PURPOSE_VALUE);
  assert.equal(publish[resourceLayer], contract.KILO_IMAGE_TAG_LAYER_RELEASE);
});

test('the release workflow tag filters, queries, and layer checks match the image tag contract', () => {
  const contract = tagContract();
  const workflow = readFileSync(
    new URL('../../../../../.github/workflows/byoc-image-release.yml', import.meta.url),
    'utf8'
  );
  const tagKeys = new Set(Object.values(contract).filter(value => value.startsWith('kilo:')));
  const workflowKeys = new Set([...workflow.matchAll(/kilo:[a-z0-9-]+/g)].map(match => match[0]));
  for (const key of workflowKeys) {
    assert.ok(tagKeys.has(key), `workflow tag key ${key} is part of the shared contract`);
  }
  for (const name of [
    'KILO_IMAGE_TAG_LAYER',
    'KILO_IMAGE_TAG_TOOLSET_SHA256',
    'KILO_IMAGE_TAG_BAKE_RUN',
    'KILO_IMAGE_TAG_BUNDLE_SHA256',
  ]) {
    assert.ok(workflowKeys.has(contract[name]), `workflow uses contract tag key ${contract[name]}`);
  }
  assert.ok(
    workflow.includes(`[ "$layer" = ${contract.KILO_IMAGE_TAG_LAYER_BASE} ]`),
    'workflow checks the contract base layer value'
  );
  assert.ok(
    workflow.includes(`[ "$layer" = ${contract.KILO_IMAGE_TAG_LAYER_RELEASE} ]`),
    'workflow checks the contract release layer value'
  );
  assert.ok(
    !workflow.includes(contract.KILO_IMAGE_TAG_PURPOSE),
    'workflow does not depend on the image-bake purpose tag'
  );
});

test('bake.sh sources the image tag contract instead of duplicate literals', () => {
  const contract = tagContract();
  const bakeSource = readFileSync(bake, 'utf8');
  const bakeCode = bakeSource
    .split('\n')
    .filter(line => !line.trimStart().startsWith('#'))
    .join('\n');
  assert.match(
    bakeSource,
    /^\. "\$here\/image-tags\.env"$/m,
    'bake.sh sources the shared image-tags.env contract'
  );
  for (const name of Object.keys(contract)) {
    assert.match(bakeSource, new RegExp(`\\$${name}\\b`), `bake.sh consumes ${name}`);
  }
  for (const name of [
    'KILO_IMAGE_TAG_PURPOSE',
    'KILO_IMAGE_TAG_LAYER',
    'KILO_IMAGE_TAG_BAKE_RUN',
    'KILO_IMAGE_TAG_TOOLSET_SHA256',
    'KILO_IMAGE_TAG_BUNDLE_SHA256',
  ]) {
    assert.ok(!bakeCode.includes(contract[name]), `bake.sh does not hardcode ${contract[name]}`);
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

test('bake.sh verifies installed release files and checks built modules from the manifest', () => {
  const root = mkdtempSync(join(tmpdir(), 'bake-test-'));
  try {
    fakeAws(root);
    const bundle = join(root, 'bundle.tar.gz');
    writeFileSync(bundle, 'bundle');
    const result = run(root, ['release', 'ami-0base', bundle], {
      KILO_BAKE_BUCKET: 'release-bucket',
      KILO_BAKE_INSTANCE_PROFILE: 'builder-profile',
      KILO_BAKE_RUN_TAG: '1234-4',
    });
    assert.equal(result.status, 0, result.stderr);
    const script = readFileSync(join(root, 'user-data'), 'utf8')
      .split('\n')
      .filter(line => line.startsWith('      '))
      .map(line => line.slice(6))
      .join('\n');
    assert.match(
      script,
      /tar -xzf "\$bundle" -C "\$unpack" \.\/install \.\/release-files\.manifest/
    );
    const lines = script.split('\n');
    const start = lines.indexOf('while read -r file source mode dest; do');
    const end = lines.findIndex(
      line => start >= 0 && line === 'done < "$unpack/release-files.manifest"'
    );
    assert.ok(start >= 0 && end > start, 'bake emits manifest-driven release file verification');
    const verification = lines.slice(start, end + 1).join('\n');
    const bakeSource = readFileSync(bake, 'utf8');
    assert.doesNotMatch(bakeSource, /node --check \/opt\/kilo\/proxy\//);
    const install = readFileSync(new URL('./install', import.meta.url), 'utf8');
    assert.doesNotMatch(install, /install -m 0[0-7]{3} stack-proxy\.mjs/);

    const unpack = join(root, 'unpack');
    const out = join(root, 'out');
    mkdirSync(unpack);
    mkdirSync(out);
    const built = join(out, 'stack-proxy.mjs');
    const plain = join(out, 'release-keys.json');
    writeFileSync(built, 'export const ok = true;\n');
    writeFileSync(plain, '{}');
    writeFileSync(
      join(unpack, 'release-files.manifest'),
      [
        'stack-proxy.mjs built 0644 ' + built,
        'release-keys.json bundle 0644 ' + plain,
        'install bundle - -',
        '',
      ].join('\n')
    );
    const check = [`unpack='${unpack}'`, verification].join('\n');
    execFileSync('sh', ['-eu', '-c', check]);
    rmSync(plain);
    assert.throws(() => execFileSync('sh', ['-eu', '-c', check]));
    writeFileSync(plain, '{}');
    writeFileSync(built, 'export const = (;\n');
    assert.throws(() => execFileSync('sh', ['-eu', '-c', check]));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the EC2 image sysctl config and release bake explicitly pin ip_unprivileged_port_start = 1024', () => {
  const sysctl = readFileSync(new URL('./sysctl-kilo-proxy.conf', import.meta.url), 'utf8');
  assert.match(sysctl, /^net\.ipv4\.ip_unprivileged_port_start = 1024$/m);

  const bakeCode = readFileSync(bake, 'utf8');
  assert.match(
    bakeCode,
    /grep -qxF 'net\.ipv4\.ip_unprivileged_port_start = 1024' \/etc\/sysctl\.d\/90-kilo-proxy\.conf/
  );
});

test('release-account IAM and SSM ARNs reference AWS::Region instead of hardcoding us-east-1', () => {
  const template = JSON.parse(
    readFileSync(new URL('../template.release-account.json', import.meta.url), 'utf8')
  );
  const arns = [];
  const visit = value => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (value && typeof value === 'object') {
      if (typeof value['Fn::Sub'] === 'string' && value['Fn::Sub'].startsWith('arn:')) {
        arns.push(value['Fn::Sub']);
      }
      Object.values(value).forEach(visit);
    }
  };
  visit(template.Resources);
  assert.ok(arns.length >= 15, 'template declares the expected IAM and SSM resource ARNs');
  for (const arn of arns) {
    assert.doesNotMatch(arn, /:us-east-1:/, `ARN must not hardcode us-east-1: ${arn}`);
    assert.match(arn, /\$\{AWS::Region\}/, `ARN must use the region pseudo-parameter: ${arn}`);
  }
});
