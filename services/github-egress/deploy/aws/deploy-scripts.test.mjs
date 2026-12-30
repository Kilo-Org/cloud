import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const deployDir = fileURLToPath(new URL('.', import.meta.url));
const bakeScript = join(deployDir, 'bake-ami.sh');
const workspaceRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const deployScript = join(deployDir, 'deploy.sh');
const verifyMainAncestorScript = join(deployDir, 'verify-main-ancestor.sh');
const stackPolicy = readFileSync(join(deployDir, 'stack-policy.json'), 'utf8');
const egressTemplatePath = join(deployDir, 'template.egress.json');
const bootstrapTemplatePath = join(deployDir, 'template.ci-bootstrap.json');

function writeTemplateVariant(dir, imagePurpose) {
  const template = JSON.parse(readFileSync(egressTemplatePath, 'utf8'));
  if (imagePurpose === undefined) {
    delete template.Metadata.KiloImagePurpose;
  } else {
    template.Metadata.KiloImagePurpose = imagePurpose;
  }
  const templatePath = join(dir, 'template.json');
  writeFileSync(templatePath, JSON.stringify(template));
  return templatePath;
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function makeFakeBin(dir, awsHandlerJs, curlHandlerSh = "#!/bin/sh\nprintf 'ok\\n'\n") {
  const binDir = join(dir, 'bin');
  const logFile = join(dir, 'aws-calls.jsonl');
  const stateFile = join(dir, 'state.json');
  writeFileSync(logFile, '');
  writeFileSync(stateFile, '{}');

  const awsShim = join(binDir, 'aws');
  const curlShim = join(binDir, 'curl');
  const mkdirResult = spawnSync('mkdir', ['-p', binDir]);
  assert.equal(mkdirResult.status, 0);

  writeFileSync(
    awsShim,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};
const stateFile = ${JSON.stringify(stateFile)};
appendFileSync(logFile, JSON.stringify(args) + '\\n');
const state = JSON.parse(readFileSync(stateFile, 'utf8'));
const save = () => writeFileSync(stateFile, JSON.stringify(state));
const getArg = flag => {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
};
${awsHandlerJs}
`
  );
  chmodSync(awsShim, 0o755);

  writeFileSync(curlShim, curlHandlerSh);
  chmodSync(curlShim, 0o755);

  return {
    binDir,
    readCalls: () =>
      readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line)),
  };
}

function ciDeployStatement(template, sid) {
  return template.Resources.CiDeployRole.Properties.Policies[0].PolicyDocument.Statement.find(
    statement => statement.Sid === sid
  );
}

function setBootstrapImagePurpose(template, purpose) {
  ciDeployStatement(template, 'PruneOldEgressAmis').Condition.StringEquals[
    'ec2:ResourceTag/Purpose'
  ] = purpose;
}

function setBootstrapValues(template, { baseAmiParam, prefix, purpose }) {
  ciDeployStatement(template, 'ReadBaseAmiParameter').Resource['Fn::Sub'] =
    `arn:\${AWS::Partition}:ssm:us-east-1::parameter${baseAmiParam}`;
  ciDeployStatement(template, 'StageArtifacts').Resource['Fn::Sub'] =
    `\${StagingBucket.Arn}/${prefix}/*`;
  ciDeployStatement(template, 'ListStagedArtifacts').Condition.StringLike['s3:prefix'] =
    `${prefix}/*`;
  ciDeployStatement(template, 'LaunchBuilderInstanceAndVolume').Condition.StringEquals[
    'aws:RequestTag/Purpose'
  ] = purpose;
  ciDeployStatement(template, 'ManageTaggedBuilders').Condition.StringEquals[
    'ec2:ResourceTag/Purpose'
  ] = purpose;
  template.Resources.BuilderInstanceRole.Properties.Policies.find(
    policy => policy.PolicyName === 'ReadStagedArtifact'
  ).PolicyDocument.Statement[0].Resource['Fn::Sub'] = `\${StagingBucket.Arn}/${prefix}/*`;
}

function writeBootstrapVariant(dir, name, mutate) {
  const template = JSON.parse(readFileSync(bootstrapTemplatePath, 'utf8'));
  mutate(template);
  const templatePath = join(dir, `${name}.json`);
  writeFileSync(templatePath, JSON.stringify(template));
  return templatePath;
}

function bakeHappyAwsHandler(dir) {
  return `
if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
  console.error('An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id github-egress does not exist');
  process.exit(1);
}
if (args[0] === 'ssm' && args[1] === 'get-parameter') {
  console.log('ami-0ba5e1234567890');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-images') {
  console.log('None');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-instances') {
  if (args.includes('--instance-ids')) {
    console.log(JSON.stringify({ State: 'stopped', ReasonCode: 'Client.InstanceInitiatedShutdown' }));
  } else {
    console.log('[]');
  }
  process.exit(0);
}
if (args[0] === 's3' && (args[1] === 'cp' || args[1] === 'rm')) {
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'run-instances') {
  const tagIdx = args.indexOf('--tag-specifications');
  const m = /BuildKey,Value=([0-9a-f]+)/.exec(args[tagIdx + 1]);
  state.buildKey = m ? m[1] : '';
  const udIdx = args.indexOf('--user-data');
  if (udIdx >= 0 && args[udIdx + 1]?.startsWith('file://')) {
    writeFileSync(${JSON.stringify(join(dir, 'captured-userdata.sh'))}, readFileSync(args[udIdx + 1].slice('file://'.length), 'utf8'));
  }
  save();
  console.log('i-0cafe00000000001');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'get-console-output') {
  console.log('booting...\\nKILO-BAKE-OK:' + state.buildKey);
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'create-image') {
  console.log('ami-0de0ba5ed123456');
  process.exit(0);
}
if (args[0] === 'ec2' && (args[1] === 'wait' || args[1] === 'terminate-instances')) {
  process.exit(0);
}
process.exit(1);
`;
}

function assertBakeUsesBootstrapValues(dir, calls, { baseAmiParam, prefix, purpose }) {
  const ssmCall = calls.find(c => c[0] === 'ssm' && c[1] === 'get-parameter');
  assert.equal(ssmCall[ssmCall.indexOf('--name') + 1], baseAmiParam);

  const staleDescribe = calls.find(
    c => c[0] === 'ec2' && c[1] === 'describe-instances' && !c.includes('--instance-ids')
  );
  assert.ok(staleDescribe, 'expected stale builder describe-instances call');
  assert.ok(staleDescribe.includes(`Name=tag:Purpose,Values=${purpose}`));

  const upload = calls.find(c => c[0] === 's3' && c[1] === 'cp');
  assert.ok(upload, 'expected s3 cp call');
  const uploadedKey = upload[3];
  assert.ok(uploadedKey.startsWith(`s3://test-bucket/${prefix}/`), uploadedKey);
  assert.ok(uploadedKey.endsWith('/server.mjs'), uploadedKey);
  const removal = calls.find(c => c[0] === 's3' && c[1] === 'rm');
  assert.equal(removal?.[2], uploadedKey);

  const runInstances = calls.find(c => c[0] === 'ec2' && c[1] === 'run-instances');
  const tagSpecs = runInstances.slice(
    runInstances.indexOf('--tag-specifications') + 1,
    runInstances.indexOf('--query')
  );
  assert.equal(tagSpecs.length, 2);
  for (const spec of tagSpecs) {
    assert.ok(spec.includes(`Key=Purpose,Value=${purpose}`), spec);
  }

  const renderedUserData = readFileSync(join(dir, 'captured-userdata.sh'), 'utf8');
  assert.ok(renderedUserData.includes(uploadedKey));
}

test('bake-ami.sh fails closed on bundle SHA-256 mismatch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-sha-'));
  try {
    const bundle = join(dir, 'server.mjs');
    writeFileSync(bundle, 'console.log("egress");\n');
    const result = spawnSync('bash', [bakeScript], {
      env: {
        ...process.env,
        BUNDLE_PATH: bundle,
        EXPECTED_BUNDLE_SHA256: '0'.repeat(64),
        BAKE_BUCKET: 'test-bucket',
        BAKE_SUBNET_ID: 'subnet-111',
        BAKE_SG_ID: 'sg-111',
        BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
        GIT_SHA: 'abc123def456',
      },
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /SHA-256 mismatch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bake-ami.sh reuses matching BuildKey AMI without launching a builder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-reuse-'));
  try {
    const bundle = join(dir, 'server.mjs');
    const body = 'console.log("reuse");\n';
    writeFileSync(bundle, body);
    const { binDir, readCalls } = makeFakeBin(
      dir,
      `
if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
  console.error('An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id github-egress does not exist');
  process.exit(1);
}
if (args[0] === 'ssm' && args[1] === 'get-parameter') {
  console.log('ami-0ba5e1234567890');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-images') {
  console.log('ami-0ee151111111111');
  process.exit(0);
}
process.exit(1);
`
    );
    const result = spawnSync('bash', [bakeScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        BUNDLE_PATH: bundle,
        EXPECTED_BUNDLE_SHA256: sha256(body),
        BAKE_BUCKET: 'test-bucket',
        BAKE_SUBNET_ID: 'subnet-111',
        BAKE_SG_ID: 'sg-111',
        BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
        GIT_SHA: 'abc123def456',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'ami-0ee151111111111');
    const calls = readCalls();
    const commands = calls.map(c => `${c[0]} ${c[1]}`);
    assert.deepEqual(commands, [
      'cloudformation describe-stacks',
      'ssm get-parameter',
      'ec2 describe-images',
    ]);
    const describeImages = calls.find(c => c[0] === 'ec2' && c[1] === 'describe-images');
    assert.ok(describeImages.includes('Name=tag:Purpose,Values=github-egress'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bake-ami.sh resolves the published AMI Purpose tag from template metadata with a legacy fallback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-purpose-'));
  try {
    const bundle = join(dir, 'server.mjs');
    const body = 'console.log("purpose");\n';
    writeFileSync(bundle, body);
    const handler = `
if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
  console.error('An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id github-egress does not exist');
  process.exit(1);
}
if (args[0] === 'ssm' && args[1] === 'get-parameter') {
  console.log('ami-0ba5e1234567890');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-images') {
  console.log('ami-0ee151111111111');
  process.exit(0);
}
process.exit(1);
`;
    for (const [purpose, bootstrapPurpose, expected] of [
      ['custom-egress', 'custom-egress', 'custom-egress'],
      [undefined, 'github-egress', 'github-egress'],
      [undefined, 'derived-egress', 'derived-egress'],
    ]) {
      const templatePath = writeTemplateVariant(dir, purpose);
      const bootstrapPath = writeBootstrapVariant(dir, `bootstrap-purpose-${expected}`, template =>
        setBootstrapImagePurpose(template, bootstrapPurpose)
      );
      const { binDir, readCalls } = makeFakeBin(dir, handler, "#!/bin/sh\nprintf 'ok\\n'\n");
      const result = spawnSync('bash', [bakeScript], {
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          TEMPLATE_PATH: templatePath,
          BOOTSTRAP_TEMPLATE_PATH: bootstrapPath,
          BUNDLE_PATH: bundle,
          EXPECTED_BUNDLE_SHA256: sha256(body),
          BAKE_BUCKET: 'test-bucket',
          BAKE_SUBNET_ID: 'subnet-111',
          BAKE_SG_ID: 'sg-111',
          BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
          GIT_SHA: 'abc123def456',
        },
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      const describeImages = readCalls().find(c => c[0] === 'ec2' && c[1] === 'describe-images');
      assert.ok(describeImages.includes(`Name=tag:Purpose,Values=${expected}`));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bake-ami.sh fails closed on invalid Metadata.KiloImagePurpose before calling EC2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-bad-purpose-'));
  try {
    const bundle = join(dir, 'server.mjs');
    const body = 'console.log("bad-purpose");\n';
    writeFileSync(bundle, body);
    const templatePath = writeTemplateVariant(dir, 'bad purpose');
    const { binDir, readCalls } = makeFakeBin(dir, 'process.exit(1);');
    const result = spawnSync('bash', [bakeScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        TEMPLATE_PATH: templatePath,
        BUNDLE_PATH: bundle,
        EXPECTED_BUNDLE_SHA256: sha256(body),
        BAKE_BUCKET: 'test-bucket',
        BAKE_SUBNET_ID: 'subnet-111',
        BAKE_SG_ID: 'sg-111',
        BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
        GIT_SHA: 'abc123def456',
      },
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /invalid Metadata\.KiloImagePurpose/);
    assert.deepEqual(readCalls(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bake-ami.sh bakes the effective stack EgressLogGroupName override instead of the template default', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-stack-log-group-'));
  try {
    const bundle = join(dir, 'server.mjs');
    const body = 'console.log("stack-log-group");\n';
    writeFileSync(bundle, body);
    const { binDir, readCalls } = makeFakeBin(
      dir,
      `
if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
  console.log(JSON.stringify({
    Parameters: [
      { ParameterKey: 'EgressLogGroupName', ParameterValue: '/kilo/github-egress-override' },
    ],
    Outputs: [
      { OutputKey: 'LogGroupName', OutputValue: '/kilo/github-egress-override' },
    ],
  }));
  process.exit(0);
}
if (args[0] === 'ssm' && args[1] === 'get-parameter') {
  console.log('ami-0ba5e1234567890');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-images') {
  console.log('None');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-instances') {
  if (args.includes('--instance-ids')) {
    console.log(JSON.stringify({ State: 'stopped', ReasonCode: 'Client.InstanceInitiatedShutdown' }));
  } else {
    console.log('[]');
  }
  process.exit(0);
}
if (args[0] === 's3' && (args[1] === 'cp' || args[1] === 'rm')) {
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'run-instances') {
  const tagIdx = args.indexOf('--tag-specifications');
  const m = /BuildKey,Value=([0-9a-f]+)/.exec(args[tagIdx + 1]);
  state.buildKey = m ? m[1] : '';
  const udIdx = args.indexOf('--user-data');
  if (udIdx >= 0 && args[udIdx + 1]?.startsWith('file://')) {
    writeFileSync(${JSON.stringify(join(dir, 'captured-userdata.sh'))}, readFileSync(args[udIdx + 1].slice('file://'.length), 'utf8'));
  }
  save();
  console.log('i-0cafe00000000002');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'get-console-output') {
  console.log('booting...\\nKILO-BAKE-OK:' + state.buildKey);
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'create-image') {
  console.log('ami-0de0ba5ed123457');
  process.exit(0);
}
if (args[0] === 'ec2' && (args[1] === 'wait' || args[1] === 'terminate-instances')) {
  process.exit(0);
}
process.exit(1);
`
    );
    const result = spawnSync('bash', [bakeScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        BUNDLE_PATH: bundle,
        EXPECTED_BUNDLE_SHA256: sha256(body),
        BAKE_BUCKET: 'test-bucket',
        BAKE_SUBNET_ID: 'subnet-111',
        BAKE_SG_ID: 'sg-111',
        BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
        GIT_SHA: 'abc123def456',
        STACK_NAME: 'custom-egress-stack',
        POLL_INTERVAL_SECONDS: '1',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /logGroup=\/kilo\/github-egress-override/);
    const describeCalls = readCalls().filter(
      c => c[0] === 'cloudformation' && c[1] === 'describe-stacks'
    );
    assert.equal(describeCalls.length, 1);
    assert.equal(
      describeCalls[0][describeCalls[0].indexOf('--stack-name') + 1],
      'custom-egress-stack'
    );
    const renderedUserData = readFileSync(join(dir, 'captured-userdata.sh'), 'utf8');
    assert.match(renderedUserData, /"log_group_name": "\/kilo\/github-egress-override"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bake-ami.sh resolves the candidate template from the workspace when run from .ci-helpers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-template-path-'));
  try {
    const scriptsDir = join(dir, 'scripts');
    mkdirSync(scriptsDir, { recursive: true });
    const copiedScript = join(scriptsDir, 'bake-ami.sh');
    writeFileSync(copiedScript, readFileSync(bakeScript));
    const bundle = join(dir, 'server.mjs');
    const body = 'console.log("workspace-template");\n';
    writeFileSync(bundle, body);
    const { binDir } = makeFakeBin(
      dir,
      `
if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
  console.error('An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id github-egress does not exist');
  process.exit(1);
}
if (args[0] === 'ssm' && args[1] === 'get-parameter') {
  console.log('ami-0ba5e1234567890');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-images') {
  console.log('ami-0ee151111111111');
  process.exit(0);
}
process.exit(1);
`
    );
    const result = spawnSync('bash', [copiedScript], {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        BUNDLE_PATH: bundle,
        EXPECTED_BUNDLE_SHA256: sha256(body),
        BAKE_BUCKET: 'test-bucket',
        BAKE_SUBNET_ID: 'subnet-111',
        BAKE_SG_ID: 'sg-111',
        BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
        GIT_SHA: 'abc123def456',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /logGroup=\/kilo\/github-egress/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bake-ami.sh reads Node version and arm64 checksum from custom metadata paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-node-metadata-'));
  try {
    const bundle = join(dir, 'server.mjs');
    const body = 'console.log("node-metadata");\n';
    writeFileSync(bundle, body);
    const bundleSha = sha256(body);
    const nvmrcPath = join(dir, 'custom.nvmrc');
    writeFileSync(nvmrcPath, '1.2.3\n');
    const checksum = 'a'.repeat(64);
    const checksumsPath = join(dir, 'custom-checksums.json');
    writeFileSync(checksumsPath, JSON.stringify({ 'node-v1.2.3-linux-arm64.tar.xz': checksum }));
    const { binDir, readCalls } = makeFakeBin(
      dir,
      `
if (args[0] === 'ssm' && args[1] === 'get-parameter') {
  console.log('ami-0ba5e1234567890');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-images') {
  console.log('ami-0ee151111111111');
  process.exit(0);
}
process.exit(1);
`
    );
    const result = spawnSync('bash', [bakeScript], {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        BUNDLE_PATH: bundle,
        EXPECTED_BUNDLE_SHA256: bundleSha,
        BAKE_BUCKET: 'test-bucket',
        BAKE_SUBNET_ID: 'subnet-111',
        BAKE_SG_ID: 'sg-111',
        BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
        GIT_SHA: 'abc123def456',
        EGRESS_LOG_GROUP_NAME: '/kilo/custom-egress',
        NVMRC_PATH: nvmrcPath,
        NODE_CHECKSUMS_PATH: checksumsPath,
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'ami-0ee151111111111');
    assert.match(result.stderr, /node=1\.2\.3/);
    const scriptSha = sha256(readFileSync(bakeScript));
    const expectedBuildKey = sha256(
      `${bundleSha}|1.2.3|${checksum}|ami-0ba5e1234567890|${scriptSha}|/kilo/custom-egress`
    );
    assert.match(result.stderr, new RegExp(`BuildKey=${expectedBuildKey}`));
    const commands = readCalls().map(call => `${call[0]} ${call[1]}`);
    assert.equal(commands.includes('ec2 describe-images'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bake-ami.sh reads Node metadata from sparse checkout git objects', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-node-metadata-git-'));
  try {
    const scriptDir = join(dir, 'services/github-egress/deploy/aws');
    mkdirSync(scriptDir, { recursive: true });
    mkdirSync(join(dir, '.github/actions/pnpm-store/node-cache'), { recursive: true });
    const copiedScript = join(scriptDir, 'bake-ami.sh');
    writeFileSync(copiedScript, readFileSync(bakeScript));
    const checksum = 'c'.repeat(64);
    writeFileSync(join(dir, '.nvmrc'), '2.3.4\n');
    writeFileSync(
      join(dir, '.github/actions/pnpm-store/node-cache/checksums.json'),
      JSON.stringify({ 'node-v2.3.4-linux-arm64.tar.xz': checksum })
    );
    const git = (...args) =>
      spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
      });
    assert.equal(git('init', '-q').status, 0);
    assert.equal(git('add', '-A').status, 0);
    assert.equal(git('commit', '-q', '-m', 'metadata').status, 0);
    rmSync(join(dir, '.nvmrc'));
    rmSync(join(dir, '.github'), { recursive: true, force: true });

    const bundle = join(dir, 'server.mjs');
    const body = 'console.log("node-metadata-git");\n';
    writeFileSync(bundle, body);
    const bundleSha = sha256(body);
    const { binDir } = makeFakeBin(
      dir,
      `
if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
  console.error('An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id github-egress does not exist');
  process.exit(1);
}
if (args[0] === 'ssm' && args[1] === 'get-parameter') {
  console.log('ami-0ba5e1234567890');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-images') {
  console.log('ami-0ee151111111111');
  process.exit(0);
}
process.exit(1);
`
    );
    const result = spawnSync('bash', [copiedScript], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        TEMPLATE_PATH: egressTemplatePath,
        BOOTSTRAP_TEMPLATE_PATH: bootstrapTemplatePath,
        BUNDLE_PATH: bundle,
        EXPECTED_BUNDLE_SHA256: bundleSha,
        BAKE_BUCKET: 'test-bucket',
        BAKE_SUBNET_ID: 'subnet-111',
        BAKE_SG_ID: 'sg-111',
        BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
        GIT_SHA: 'abc123def456',
        EGRESS_LOG_GROUP_NAME: '/kilo/git-egress',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'ami-0ee151111111111');
    assert.match(result.stderr, /node=2\.3\.4/);
    const scriptSha = sha256(readFileSync(copiedScript));
    const expectedBuildKey = sha256(
      `${bundleSha}|2.3.4|${checksum}|ami-0ba5e1234567890|${scriptSha}|/kilo/git-egress`
    );
    assert.match(result.stderr, new RegExp(`BuildKey=${expectedBuildKey}`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bake-ami.sh reads base AMI parameter, staging prefix, and builder Purpose tag from a custom bootstrap template', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-bootstrap-custom-'));
  try {
    const baseAmiParam =
      '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64-custom';
    const prefix = 'custom-egress-staging/v1';
    const purpose = 'custom-egress-builder';
    const bootstrapPath = writeBootstrapVariant(dir, 'bootstrap-custom', template => {
      setBootstrapValues(template, { baseAmiParam, prefix, purpose });
    });
    const bundle = join(dir, 'server.mjs');
    const body = 'console.log("custom-bootstrap");\n';
    writeFileSync(bundle, body);
    const { binDir, readCalls } = makeFakeBin(dir, bakeHappyAwsHandler(dir));
    const result = spawnSync('bash', [bakeScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        BOOTSTRAP_TEMPLATE_PATH: bootstrapPath,
        BUNDLE_PATH: bundle,
        EXPECTED_BUNDLE_SHA256: sha256(body),
        BAKE_BUCKET: 'test-bucket',
        BAKE_SUBNET_ID: 'subnet-111',
        BAKE_SG_ID: 'sg-111',
        BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
        GIT_SHA: 'abc123def456',
        POLL_INTERVAL_SECONDS: '1',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'ami-0de0ba5ed123456');
    assertBakeUsesBootstrapValues(dir, readCalls(), { baseAmiParam, prefix, purpose });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bake-ami.sh reads bootstrap policies from sparse checkout git objects', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-bootstrap-git-'));
  try {
    const scriptDir = join(dir, 'services/github-egress/deploy/aws');
    mkdirSync(scriptDir, { recursive: true });
    mkdirSync(join(dir, '.github/actions/pnpm-store/node-cache'), { recursive: true });
    const copiedScript = join(scriptDir, 'bake-ami.sh');
    writeFileSync(copiedScript, readFileSync(bakeScript));
    const checksum = 'd'.repeat(64);
    writeFileSync(join(dir, '.nvmrc'), '4.5.6\n');
    writeFileSync(
      join(dir, '.github/actions/pnpm-store/node-cache/checksums.json'),
      JSON.stringify({ 'node-v4.5.6-linux-arm64.tar.xz': checksum })
    );
    const baseAmiParam = '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64-git';
    const prefix = 'git-egress-staging';
    const purpose = 'git-object-builder';
    const template = JSON.parse(readFileSync(bootstrapTemplatePath, 'utf8'));
    setBootstrapValues(template, { baseAmiParam, prefix, purpose });
    const committedBootstrapPath = join(scriptDir, 'template.ci-bootstrap.json');
    writeFileSync(committedBootstrapPath, JSON.stringify(template));
    const git = (...args) =>
      spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
      });
    assert.equal(git('init', '-q').status, 0);
    assert.equal(git('add', '-A').status, 0);
    assert.equal(git('commit', '-q', '-m', 'bootstrap').status, 0);
    rmSync(committedBootstrapPath);

    const bundle = join(dir, 'server.mjs');
    const body = 'console.log("bootstrap-git");\n';
    writeFileSync(bundle, body);
    const { binDir, readCalls } = makeFakeBin(dir, bakeHappyAwsHandler(dir));
    const result = spawnSync('bash', [copiedScript], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        TEMPLATE_PATH: egressTemplatePath,
        BUNDLE_PATH: bundle,
        EXPECTED_BUNDLE_SHA256: sha256(body),
        BAKE_BUCKET: 'test-bucket',
        BAKE_SUBNET_ID: 'subnet-111',
        BAKE_SG_ID: 'sg-111',
        BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
        GIT_SHA: 'abc123def456',
        POLL_INTERVAL_SECONDS: '1',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'ami-0de0ba5ed123456');
    assertBakeUsesBootstrapValues(dir, readCalls(), { baseAmiParam, prefix, purpose });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bake-ami.sh fails closed on missing, invalid, or mismatched bootstrap policies before calling AWS', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-bootstrap-invalid-'));
  try {
    const bundle = join(dir, 'server.mjs');
    const body = 'console.log("bootstrap-invalid");\n';
    writeFileSync(bundle, body);
    const bundleSha = sha256(body);
    const runBootstrapFailure = (templatePath, expectedMessage) => {
      const { binDir, readCalls } = makeFakeBin(dir, 'process.exit(1);');
      const result = spawnSync('bash', [bakeScript], {
        cwd: workspaceRoot,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          TEMPLATE_PATH: egressTemplatePath,
          BOOTSTRAP_TEMPLATE_PATH: templatePath,
          BUNDLE_PATH: bundle,
          EXPECTED_BUNDLE_SHA256: bundleSha,
          BAKE_BUCKET: 'test-bucket',
          BAKE_SUBNET_ID: 'subnet-111',
          BAKE_SG_ID: 'sg-111',
          BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
          GIT_SHA: 'abc123def456',
          EGRESS_LOG_GROUP_NAME: '/kilo/bootstrap-failure',
        },
        encoding: 'utf8',
      });
      assert.notEqual(result.status, 0, `${templatePath} should fail closed`);
      assert.match(result.stderr, expectedMessage);
      assert.deepEqual(readCalls(), []);
    };

    runBootstrapFailure(join(dir, 'missing-bootstrap.json'), /CI bootstrap template not found/);

    const invalidJsonPath = join(dir, 'invalid-bootstrap.json');
    writeFileSync(invalidJsonPath, '{"Resources":');
    runBootstrapFailure(invalidJsonPath, /invalid CI bootstrap template JSON/);

    runBootstrapFailure(
      writeBootstrapVariant(dir, 'bootstrap-missing-base-ami', template => {
        const policy = template.Resources.CiDeployRole.Properties.Policies[0].PolicyDocument;
        policy.Statement = policy.Statement.filter(
          statement => statement.Sid !== 'ReadBaseAmiParameter'
        );
      }),
      /missing CiDeployRole ReadBaseAmiParameter policy/
    );

    runBootstrapFailure(
      writeBootstrapVariant(dir, 'bootstrap-bad-base-ami', template => {
        ciDeployStatement(template, 'ReadBaseAmiParameter').Resource['Fn::Sub'] =
          'arn:${AWS::Partition}:ssm:us-west-2::parameter/aws/service/ami';
      }),
      /invalid ReadBaseAmiParameter resource/
    );

    runBootstrapFailure(
      writeBootstrapVariant(dir, 'bootstrap-bad-builder-staged', template => {
        template.Resources.BuilderInstanceRole.Properties.Policies.find(
          policy => policy.PolicyName === 'ReadStagedArtifact'
        ).PolicyDocument.Statement[0].Resource['Fn::Sub'] = '${StagingBucket.Arn}/github-egress';
      }),
      /invalid BuilderInstanceRole ReadStagedArtifact resource/
    );

    runBootstrapFailure(
      writeBootstrapVariant(dir, 'bootstrap-mismatched-stage', template => {
        ciDeployStatement(template, 'StageArtifacts').Resource['Fn::Sub'] =
          '${StagingBucket.Arn}/other-egress/*';
      }),
      /S3 staging prefix mismatch/
    );

    runBootstrapFailure(
      writeBootstrapVariant(dir, 'bootstrap-mismatched-list', template => {
        ciDeployStatement(template, 'ListStagedArtifacts').Condition.StringLike['s3:prefix'] =
          'other-egress/*';
      }),
      /S3 staging prefix mismatch/
    );

    runBootstrapFailure(
      writeBootstrapVariant(dir, 'bootstrap-invalid-prefix', template => {
        setBootstrapValues(template, {
          baseAmiParam: '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64',
          prefix: 'bad prefix',
          purpose: 'github-egress-builder',
        });
      }),
      /invalid S3 staging prefix/
    );

    runBootstrapFailure(
      writeBootstrapVariant(dir, 'bootstrap-mismatched-purpose', template => {
        ciDeployStatement(template, 'ManageTaggedBuilders').Condition.StringEquals[
          'ec2:ResourceTag/Purpose'
        ] = 'other-builder';
      }),
      /builder Purpose mismatch/
    );

    runBootstrapFailure(
      writeBootstrapVariant(dir, 'bootstrap-invalid-purpose', template => {
        ciDeployStatement(template, 'LaunchBuilderInstanceAndVolume').Condition.StringEquals[
          'aws:RequestTag/Purpose'
        ] = 'bad purpose';
        ciDeployStatement(template, 'ManageTaggedBuilders').Condition.StringEquals[
          'ec2:ResourceTag/Purpose'
        ] = 'bad purpose';
      }),
      /invalid builder Purpose/
    );

    runBootstrapFailure(
      writeBootstrapVariant(dir, 'bootstrap-missing-image-purpose', template => {
        delete ciDeployStatement(template, 'PruneOldEgressAmis').Condition;
      }),
      /missing CiDeployRole PruneOldEgressAmis ec2:ResourceTag\/Purpose condition/
    );

    runBootstrapFailure(
      writeBootstrapVariant(dir, 'bootstrap-invalid-image-purpose', template => {
        setBootstrapImagePurpose(template, 'bad purpose');
      }),
      /invalid image Purpose/
    );

    runBootstrapFailure(
      writeBootstrapVariant(dir, 'bootstrap-mismatched-image-purpose', template => {
        setBootstrapImagePurpose(template, 'other-egress');
      }),
      /AMI Purpose mismatch/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bake-ami.sh fails closed on missing or invalid Node metadata before calling AWS', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-node-metadata-invalid-'));
  try {
    const bundle = join(dir, 'server.mjs');
    const body = 'console.log("node-metadata-invalid");\n';
    writeFileSync(bundle, body);
    const bundleSha = sha256(body);
    const nvmrcPath = join(dir, 'custom.nvmrc');
    const checksumsPath = join(dir, 'custom-checksums.json');
    const run = () => {
      const { binDir, readCalls } = makeFakeBin(dir, 'process.exit(1);');
      const result = spawnSync('bash', [bakeScript], {
        cwd: workspaceRoot,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          BUNDLE_PATH: bundle,
          EXPECTED_BUNDLE_SHA256: bundleSha,
          BAKE_BUCKET: 'test-bucket',
          BAKE_SUBNET_ID: 'subnet-111',
          BAKE_SG_ID: 'sg-111',
          BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
          GIT_SHA: 'abc123def456',
          NVMRC_PATH: nvmrcPath,
          NODE_CHECKSUMS_PATH: checksumsPath,
        },
        encoding: 'utf8',
      });
      return { result, calls: readCalls() };
    };

    writeFileSync(nvmrcPath, 'v24.24.0\n');
    writeFileSync(
      checksumsPath,
      JSON.stringify({ 'node-v24.24.0-linux-arm64.tar.xz': 'b'.repeat(64) })
    );
    const invalidVersion = run();
    assert.notEqual(invalidVersion.result.status, 0);
    assert.match(invalidVersion.result.stderr, /invalid Node version/);
    assert.equal(invalidVersion.calls.length, 0);

    writeFileSync(nvmrcPath, '24.24.0\n');
    writeFileSync(checksumsPath, JSON.stringify({}));
    const missingChecksum = run();
    assert.notEqual(missingChecksum.result.status, 0);
    assert.match(missingChecksum.result.stderr, /missing Node arm64 checksum/);
    assert.equal(missingChecksum.calls.length, 0);

    writeFileSync(
      checksumsPath,
      JSON.stringify({ 'node-v24.24.0-linux-arm64.tar.xz': 'B'.repeat(64) })
    );
    const invalidChecksum = run();
    assert.notEqual(invalidChecksum.result.status, 0);
    assert.match(invalidChecksum.result.stderr, /invalid Node arm64 checksum/);
    assert.equal(invalidChecksum.calls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bake-ami.sh refuses to snapshot when console marker is KILO-BAKE-FAILED and cleans up builder + S3', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-fail-'));
  try {
    const bundle = join(dir, 'server.mjs');
    const body = 'console.log("bad");\n';
    writeFileSync(bundle, body);
    const { binDir, readCalls } = makeFakeBin(
      dir,
      `
if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
  console.error('An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id github-egress does not exist');
  process.exit(1);
}
if (args[0] === 'ssm' && args[1] === 'get-parameter') {
  console.log('ami-0ba5e1234567890');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-images') {
  console.log('None');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-instances') {
  if (args.includes('--instance-ids')) {
    console.log(JSON.stringify({ State: 'running', ReasonCode: '' }));
  } else {
    console.log('[]');
  }
  process.exit(0);
}
if (args[0] === 's3' && (args[1] === 'cp' || args[1] === 'rm')) {
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'run-instances') {
  const tagIdx = args.indexOf('--tag-specifications');
  const tagArg = args[tagIdx + 1];
  const m = /BuildKey,Value=([0-9a-f]+)/.exec(tagArg);
  state.buildKey = m ? m[1] : '';
  save();
  console.log('i-0bad000000000001');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'get-console-output') {
  console.log('KILO-BAKE-FAILED:' + state.buildKey);
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'terminate-instances') {
  process.exit(0);
}
process.exit(1);
`
    );
    const result = spawnSync('bash', [bakeScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        BUNDLE_PATH: bundle,
        EXPECTED_BUNDLE_SHA256: sha256(body),
        BAKE_BUCKET: 'test-bucket',
        BAKE_SUBNET_ID: 'subnet-111',
        BAKE_SG_ID: 'sg-111',
        BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
        GIT_SHA: 'abc123def456',
        POLL_INTERVAL_SECONDS: '1',
        CONSOLE_POLL_SECONDS: '5',
      },
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /KILO-BAKE-FAILED/);
    const calls = readCalls();
    const commands = calls.map(c => `${c[0]} ${c[1]}`);
    assert.equal(commands.includes('ec2 create-image'), false);
    assert.equal(commands.includes('ec2 terminate-instances'), true);
    assert.equal(commands.includes('s3 rm'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bake-ami.sh accepts KILO-BAKE-OK seen while running even when post-stop console is cleared', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-running-ok-'));
  try {
    const bundle = join(dir, 'server.mjs');
    const body = 'console.log("running-ok");\n';
    writeFileSync(bundle, body);
    const { binDir, readCalls } = makeFakeBin(
      dir,
      `
if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
  console.error('An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id github-egress does not exist');
  process.exit(1);
}
if (args[0] === 'ssm' && args[1] === 'get-parameter') {
  console.log('ami-0ba5e1234567890');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-images') {
  console.log('None');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-instances') {
  if (args.includes('--instance-ids')) {
    state.describeCalls = (state.describeCalls || 0) + 1;
    save();
    if (state.describeCalls === 1) {
      console.log(JSON.stringify({ State: 'running', ReasonCode: '' }));
    } else {
      console.log(JSON.stringify({ State: 'stopped', ReasonCode: 'Client.InstanceInitiatedShutdown' }));
    }
  } else {
    console.log('[]');
  }
  process.exit(0);
}
if (args[0] === 's3' && (args[1] === 'cp' || args[1] === 'rm')) {
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'run-instances') {
  const tagIdx = args.indexOf('--tag-specifications');
  const m = /BuildKey,Value=([0-9a-f]+)/.exec(args[tagIdx + 1]);
  state.buildKey = m ? m[1] : '';
  save();
  console.log('i-0cafe00000000002');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'get-console-output') {
  state.consoleCalls = (state.consoleCalls || 0) + 1;
  save();
  if (state.consoleCalls === 1) {
    console.log('booting...\\nKILO-BAKE-OK:' + state.buildKey);
  } else {
    console.log('None');
  }
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'create-image') {
  console.log('ami-0de0ba5ed123456');
  process.exit(0);
}
if (args[0] === 'ec2' && (args[1] === 'wait' || args[1] === 'terminate-instances')) {
  process.exit(0);
}
process.exit(1);
`
    );
    const result = spawnSync('bash', [bakeScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        BUNDLE_PATH: bundle,
        EXPECTED_BUNDLE_SHA256: sha256(body),
        BAKE_BUCKET: 'test-bucket',
        BAKE_SUBNET_ID: 'subnet-111',
        BAKE_SG_ID: 'sg-111',
        BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
        GIT_SHA: 'abc123def456',
        POLL_INTERVAL_SECONDS: '1',
        CONSOLE_POLL_SECONDS: '60',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'ami-0de0ba5ed123456');
    const runningOkLogs = result.stderr.match(/observed KILO-BAKE-OK:/g) || [];
    assert.equal(runningOkLogs.length, 1);
    assert.equal(
      readCalls().filter(c => c[0] === 'ec2' && c[1] === 'get-console-output').length,
      1
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bake-ami.sh falls back to post-stop console output without --latest after --latest returns None', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-post-stop-fallback-'));
  try {
    const bundle = join(dir, 'server.mjs');
    const body = 'console.log("post-stop-fallback");\n';
    writeFileSync(bundle, body);
    const { binDir, readCalls } = makeFakeBin(
      dir,
      `
if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
  console.error('An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id github-egress does not exist');
  process.exit(1);
}
if (args[0] === 'ssm' && args[1] === 'get-parameter') {
  console.log('ami-0ba5e1234567890');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-images') {
  console.log('None');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-instances') {
  if (args.includes('--instance-ids')) {
    state.describeCalls = (state.describeCalls || 0) + 1;
    save();
    if (state.describeCalls === 1) {
      console.log(JSON.stringify({ State: 'running', ReasonCode: '' }));
    } else {
      console.log(JSON.stringify({ State: 'stopped', ReasonCode: 'Client.InstanceInitiatedShutdown' }));
    }
  } else {
    console.log('[]');
  }
  process.exit(0);
}
if (args[0] === 's3' && (args[1] === 'cp' || args[1] === 'rm')) {
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'run-instances') {
  const tagIdx = args.indexOf('--tag-specifications');
  const m = /BuildKey,Value=([0-9a-f]+)/.exec(args[tagIdx + 1]);
  state.buildKey = m ? m[1] : '';
  save();
  console.log('i-0cafe00000000003');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'get-console-output') {
  if (args.includes('--latest')) {
    console.log('None');
  } else {
    console.log('persisted...\\nKILO-BAKE-OK:' + state.buildKey);
  }
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'create-image') {
  console.log('ami-0de0ba5ed123459');
  process.exit(0);
}
if (args[0] === 'ec2' && (args[1] === 'wait' || args[1] === 'terminate-instances')) {
  process.exit(0);
}
process.exit(1);
`
    );
    const result = spawnSync('bash', [bakeScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        BUNDLE_PATH: bundle,
        EXPECTED_BUNDLE_SHA256: sha256(body),
        BAKE_BUCKET: 'test-bucket',
        BAKE_SUBNET_ID: 'subnet-111',
        BAKE_SG_ID: 'sg-111',
        BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
        GIT_SHA: 'abc123def456',
        POLL_INTERVAL_SECONDS: '1',
        CONSOLE_POLL_SECONDS: '5',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'ami-0de0ba5ed123459');
    const consoleCalls = readCalls().filter(c => c[0] === 'ec2' && c[1] === 'get-console-output');
    assert.ok(consoleCalls.some(c => c.includes('--latest')));
    assert.ok(
      consoleCalls.some(c => !c.includes('--latest')),
      'expected a post-stop get-console-output call without --latest'
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bake-ami.sh logs transient EC2 API errors and keeps polling the live console', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-transient-'));
  try {
    const bundle = join(dir, 'server.mjs');
    const body = 'console.log("transient");\n';
    writeFileSync(bundle, body);
    const { binDir, readCalls } = makeFakeBin(
      dir,
      `
if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
  console.error('An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id github-egress does not exist');
  process.exit(1);
}
if (args[0] === 'ssm' && args[1] === 'get-parameter') {
  console.log('ami-0ba5e1234567890');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-images') {
  console.log('None');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-instances') {
  if (!args.includes('--instance-ids')) {
    console.log('[]');
    process.exit(0);
  }
  state.describeCalls = (state.describeCalls || 0) + 1;
  save();
  if (state.describeCalls === 1) {
    console.error('An error occurred (ThrottlingException) when calling DescribeInstances');
    process.exit(1);
  }
  if (state.describeCalls === 2) {
    console.log(JSON.stringify({ State: 'running', ReasonCode: '' }));
  } else {
    console.log(JSON.stringify({ State: 'stopped', ReasonCode: 'Client.InstanceInitiatedShutdown' }));
  }
  process.exit(0);
}
if (args[0] === 's3' && (args[1] === 'cp' || args[1] === 'rm')) {
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'run-instances') {
  const tagIdx = args.indexOf('--tag-specifications');
  const m = /BuildKey,Value=([0-9a-f]+)/.exec(args[tagIdx + 1]);
  state.buildKey = m ? m[1] : '';
  save();
  console.log('i-0cafe00000000004');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'get-console-output') {
  state.consoleCalls = (state.consoleCalls || 0) + 1;
  save();
  if (state.consoleCalls === 1) {
    console.error('An error occurred (ServiceUnavailableException) when calling GetConsoleOutput');
    process.exit(1);
  }
  console.log('booting...\\nKILO-BAKE-OK:' + state.buildKey);
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'create-image') {
  console.log('ami-0de0ba5ed123460');
  process.exit(0);
}
if (args[0] === 'ec2' && (args[1] === 'wait' || args[1] === 'terminate-instances')) {
  process.exit(0);
}
process.exit(1);
`
    );
    const result = spawnSync('bash', [bakeScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        BUNDLE_PATH: bundle,
        EXPECTED_BUNDLE_SHA256: sha256(body),
        BAKE_BUCKET: 'test-bucket',
        BAKE_SUBNET_ID: 'subnet-111',
        BAKE_SG_ID: 'sg-111',
        BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
        GIT_SHA: 'abc123def456',
        POLL_INTERVAL_SECONDS: '1',
        CONSOLE_POLL_SECONDS: '5',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'ami-0de0ba5ed123460');
    assert.match(result.stderr, /ThrottlingException/);
    assert.match(result.stderr, /ServiceUnavailableException/);
    assert.match(result.stderr, /observed KILO-BAKE-OK:/);
    const commands = readCalls().map(c => `${c[0]} ${c[1]}`);
    assert.ok(commands.includes('ec2 create-image'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bake-ami.sh fails closed when post-stop console marker is KILO-BAKE-FAILED', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-post-stop-fail-'));
  try {
    const bundle = join(dir, 'server.mjs');
    const body = 'console.log("post-stop-bad");\n';
    writeFileSync(bundle, body);
    const { binDir, readCalls } = makeFakeBin(
      dir,
      `
if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
  console.error('An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id github-egress does not exist');
  process.exit(1);
}
if (args[0] === 'ssm' && args[1] === 'get-parameter') {
  console.log('ami-0ba5e1234567890');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-images') {
  console.log('None');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-instances') {
  if (args.includes('--instance-ids')) {
    console.log(JSON.stringify({ State: 'stopped', ReasonCode: 'Client.InstanceInitiatedShutdown' }));
  } else {
    console.log('[]');
  }
  process.exit(0);
}
if (args[0] === 's3' && (args[1] === 'cp' || args[1] === 'rm')) {
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'run-instances') {
  const tagIdx = args.indexOf('--tag-specifications');
  const m = /BuildKey,Value=([0-9a-f]+)/.exec(args[tagIdx + 1]);
  state.buildKey = m ? m[1] : '';
  save();
  console.log('i-0bad000000000002');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'get-console-output') {
  console.log('KILO-BAKE-FAILED:' + state.buildKey);
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'terminate-instances') {
  process.exit(0);
}
process.exit(1);
`
    );
    const result = spawnSync('bash', [bakeScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        BUNDLE_PATH: bundle,
        EXPECTED_BUNDLE_SHA256: sha256(body),
        BAKE_BUCKET: 'test-bucket',
        BAKE_SUBNET_ID: 'subnet-111',
        BAKE_SG_ID: 'sg-111',
        BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
        GIT_SHA: 'abc123def456',
        POLL_INTERVAL_SECONDS: '1',
        CONSOLE_POLL_SECONDS: '5',
      },
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /KILO-BAKE-FAILED/);
    const commands = readCalls().map(c => `${c[0]} ${c[1]}`);
    assert.equal(commands.includes('ec2 create-image'), false);
    assert.equal(commands.includes('ec2 terminate-instances'), true);
    assert.equal(commands.includes('s3 rm'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bake-ami.sh fails closed when post-stop console deadline expires without KILO-BAKE-OK', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-post-stop-timeout-'));
  try {
    const bundle = join(dir, 'server.mjs');
    const body = 'console.log("post-stop-timeout");\n';
    writeFileSync(bundle, body);
    const { binDir, readCalls } = makeFakeBin(
      dir,
      `
if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
  console.error('An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id github-egress does not exist');
  process.exit(1);
}
if (args[0] === 'ssm' && args[1] === 'get-parameter') {
  console.log('ami-0ba5e1234567890');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-images') {
  console.log('None');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-instances') {
  if (args.includes('--instance-ids')) {
    console.log(JSON.stringify({ State: 'stopped', ReasonCode: 'Client.InstanceInitiatedShutdown' }));
  } else {
    console.log('[]');
  }
  process.exit(0);
}
if (args[0] === 's3' && (args[1] === 'cp' || args[1] === 'rm')) {
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'run-instances') {
  console.log('i-0dead000000000001');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'get-console-output') {
  console.log('None');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'terminate-instances') {
  process.exit(0);
}
process.exit(1);
`
    );
    const result = spawnSync('bash', [bakeScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        BUNDLE_PATH: bundle,
        EXPECTED_BUNDLE_SHA256: sha256(body),
        BAKE_BUCKET: 'test-bucket',
        BAKE_SUBNET_ID: 'subnet-111',
        BAKE_SG_ID: 'sg-111',
        BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
        GIT_SHA: 'abc123def456',
        POLL_INTERVAL_SECONDS: '1',
        CONSOLE_POLL_SECONDS: '1',
      },
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /console output missing KILO-BAKE-OK/);
    const calls = readCalls();
    const commands = calls.map(c => `${c[0]} ${c[1]}`);
    assert.equal(commands.includes('ec2 create-image'), false);
    assert.ok(calls.filter(c => c[0] === 'ec2' && c[1] === 'get-console-output').length >= 1);
    assert.equal(commands.includes('ec2 terminate-instances'), true);
    assert.equal(commands.includes('s3 rm'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bake-ami.sh happy path creates tagged AMI after verifying KILO-BAKE-OK and cleans up', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-bake-ok-'));
  try {
    const bundle = join(dir, 'server.mjs');
    const body = 'console.log("ok");\n';
    writeFileSync(bundle, body);
    const { binDir, readCalls } = makeFakeBin(
      dir,
      `
if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
  console.error('An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id github-egress does not exist');
  process.exit(1);
}
if (args[0] === 'ssm' && args[1] === 'get-parameter') {
  console.log('ami-0ba5e1234567890');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-images') {
  console.log('None');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-instances') {
  if (args.includes('--instance-ids')) {
    console.log(JSON.stringify({ State: 'stopped', ReasonCode: 'Client.InstanceInitiatedShutdown' }));
  } else {
    console.log('[]');
  }
  process.exit(0);
}
if (args[0] === 's3' && (args[1] === 'cp' || args[1] === 'rm')) {
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'run-instances') {
  const tagIdx = args.indexOf('--tag-specifications');
  const m = /BuildKey,Value=([0-9a-f]+)/.exec(args[tagIdx + 1]);
  state.buildKey = m ? m[1] : '';
  const udIdx = args.indexOf('--user-data');
  if (udIdx >= 0 && args[udIdx + 1]?.startsWith('file://')) {
    writeFileSync(${JSON.stringify(join(dir, 'captured-userdata.sh'))}, readFileSync(args[udIdx + 1].slice('file://'.length), 'utf8'));
  }
  save();
  console.log('i-0cafe00000000001');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'get-console-output') {
  console.log('booting...\\nKILO-BAKE-OK:' + state.buildKey);
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'create-image') {
  console.log('ami-0de0ba5ed123456');
  process.exit(0);
}
if (args[0] === 'ec2' && (args[1] === 'wait' || args[1] === 'terminate-instances')) {
  process.exit(0);
}
process.exit(1);
`
    );
    const result = spawnSync('bash', [bakeScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        BUNDLE_PATH: bundle,
        EXPECTED_BUNDLE_SHA256: sha256(body),
        BAKE_BUCKET: 'test-bucket',
        BAKE_SUBNET_ID: 'subnet-111',
        BAKE_SG_ID: 'sg-111',
        BUILDER_INSTANCE_PROFILE_ARN: 'arn:aws:iam::111122223333:instance-profile/builder',
        GIT_SHA: 'abc123def456',
        POLL_INTERVAL_SECONDS: '1',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'ami-0de0ba5ed123456');
    const calls = readCalls();
    const commands = calls.map(c => `${c[0]} ${c[1]}`);
    assert.equal(commands.includes('ec2 create-image'), true);
    assert.equal(commands.includes('ec2 wait'), true);
    const createImage = calls.find(c => c[0] === 'ec2' && c[1] === 'create-image');
    const tagSpecs = createImage.slice(
      createImage.indexOf('--tag-specifications') + 1,
      createImage.indexOf('--query')
    );
    assert.equal(tagSpecs.length, 2);
    for (const spec of tagSpecs) {
      assert.match(spec, /Key=Purpose,Value=github-egress\b/);
    }
    const renderedUserData = readFileSync(join(dir, 'captured-userdata.sh'), 'utf8');
    assert.match(renderedUserData, /"log_group_name": "\/kilo\/github-egress"/);
    const syntax = spawnSync('bash', ['-n', join(dir, 'captured-userdata.sh')], {
      encoding: 'utf8',
    });
    assert.equal(syntax.status, 0, syntax.stderr);
    assert.match(
      renderedUserData,
      /systemd-run[\s\S]*--property=User=kilo-egress[\s\S]*--property=ProtectSystem=strict[\s\S]*--property=PrivateDevices=yes[\s\S]*--property=StandardOutput=null/
    );
    assert.equal(commands.includes('ec2 terminate-instances'), true);
    assert.equal(commands.includes('s3 rm'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function deployAwsHandler(overridesJs = '') {
  return `
const policy = ${JSON.stringify(stackPolicy)};
${overridesJs}
if (args[0] === 'cloudformation' && args[1] === 'get-stack-policy') {
  console.log(policy);
  process.exit(0);
}
if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
  if (args.includes('Stacks[0].Outputs')) {
    console.log(JSON.stringify([
      { OutputKey: 'EgressAddressA', OutputValue: '203.0.113.10' },
      { OutputKey: 'EgressAddressB', OutputValue: '203.0.113.11' },
      { OutputKey: 'LogGroupName', OutputValue: '/kilo/github-egress' },
    ]));
  } else {
    console.log(JSON.stringify({
      Parameters: [
        { ParameterKey: 'AmiId', ParameterValue: 'ami-0b0000000000001' },
        { ParameterKey: 'PublicUrl', ParameterValue: 'https://egress.example.invalid' },
        { ParameterKey: 'CertificateArn', ParameterValue: 'arn:aws:acm:us-east-1:111122223333:certificate/abc' },
      ],
      Outputs: [
        { OutputKey: 'EgressAddressA', OutputValue: '203.0.113.10' },
        { OutputKey: 'EgressAddressB', OutputValue: '203.0.113.11' },
        { OutputKey: 'LogGroupName', OutputValue: '/kilo/github-egress' },
      ],
    }));
  }
  process.exit(0);
}
if (args[0] === 'cloudformation' && args[1] === 'describe-stack-resources') {
  console.log(JSON.stringify([
    { LogicalResourceId: 'TargetGroup', PhysicalResourceId: 'arn:aws:elasticloadbalancing:us-east-1:111122223333:targetgroup/egress/123' },
    { LogicalResourceId: 'LaunchTemplate', PhysicalResourceId: 'lt-0123456789abcdef0' },
  ]));
  process.exit(0);
}
if (args[0] === 'cloudformation' && args[1] === 'get-template') {
  console.log(JSON.stringify({ AWSTemplateFormatVersion: '2010-09-09', Resources: {} }));
  process.exit(0);
}
if (args[0] === 'cloudformation' && (args[1] === 'create-change-set' || args[1] === 'delete-change-set' || args[1] === 'execute-change-set' || args[1] === 'wait')) {
  process.exit(0);
}
if (args[0] === 'cloudformation' && args[1] === 'describe-change-set') {
  console.log(JSON.stringify({
    Status: 'CREATE_COMPLETE',
    Changes: [
      { ResourceChange: { Action: 'Modify', LogicalResourceId: 'LaunchTemplate', Replacement: 'False' } },
      {
        ResourceChange: {
          Action: 'Modify',
          LogicalResourceId: 'EgressGroupA',
          Replacement: 'Conditional',
          Details: [
            {
              Target: { Attribute: 'Properties', Name: 'LaunchTemplate', RequiresRecreation: 'Conditionally' },
              CausingEntity: 'LaunchTemplate.LatestVersionNumber',
            },
          ],
        },
      },
      {
        ResourceChange: {
          Action: 'Modify',
          LogicalResourceId: 'EgressGroupB',
          Replacement: 'Conditional',
          Details: [
            {
              Target: { Attribute: 'Properties', Name: 'LaunchTemplate', RequiresRecreation: 'Conditionally' },
              CausingEntity: 'LaunchTemplate.LatestVersionNumber',
            },
          ],
        },
      },
    ],
  }));
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-launch-templates') {
  console.log('5');
  process.exit(0);
}
if (args[0] === 'autoscaling' && args[1] === 'describe-auto-scaling-groups') {
  if (args.includes('text')) {
    console.log('i-0old00000000001\ti-0old00000000002');
    process.exit(0);
  }
  console.log(JSON.stringify([
    { AutoScalingGroupName: 'github-egress-egress-a', Instances: [{ InstanceId: 'i-0a0000000000001', LifecycleState: 'InService', LaunchTemplate: { Version: '5' } }] },
    { AutoScalingGroupName: 'github-egress-egress-b', Instances: [{ InstanceId: 'i-0b0000000000002', LifecycleState: 'InService', LaunchTemplate: { Version: '5' } }] },
  ]));
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-instances') {
  if (args.includes('--instance-ids')) {
    console.log(JSON.stringify([
      { Id: 'i-0a0000000000001', ImageId: 'ami-0a0000000000002', State: 'running' },
      { Id: 'i-0b0000000000002', ImageId: 'ami-0a0000000000002', State: 'running' },
    ]));
  } else {
    console.log(JSON.stringify(['ami-0a0000000000002']));
  }
  process.exit(0);
}
if (args[0] === 'elbv2' && args[1] === 'describe-target-health') {
  console.log(JSON.stringify([
    { Target: { Id: 'i-0a0000000000001' }, TargetHealth: { State: 'healthy' } },
    { Target: { Id: 'i-0b0000000000002' }, TargetHealth: { State: 'healthy' } },
    { Target: { Id: 'i-0old00000000001' }, TargetHealth: { State: 'draining' } },
  ]));
  process.exit(0);
}
if (args[0] === 'logs' && args[1] === 'filter-log-events') {
  console.log('1');
  process.exit(0);
}
if (args[0] === 'ec2' && args[1] === 'describe-images') {
  console.log(JSON.stringify([
    { ImageId: 'ami-0c0000000000003', CreationDate: '2026-12-01T00:00:00.000Z', BlockDeviceMappings: [{ Ebs: { SnapshotId: 'snap-3' } }] },
    { ImageId: 'ami-0a0000000000002', CreationDate: '2026-12-15T00:00:00.000Z', BlockDeviceMappings: [{ Ebs: { SnapshotId: 'snap-2' } }] },
    { ImageId: 'ami-0b0000000000001', CreationDate: '2026-12-10T00:00:00.000Z', BlockDeviceMappings: [{ Ebs: { SnapshotId: 'snap-1' } }] },
  ]));
  process.exit(0);
}
if (args[0] === 'ec2' && (args[1] === 'deregister-image' || args[1] === 'delete-snapshot')) {
  process.exit(0);
}
process.exit(1);
`;
}

test('deploy.sh fails closed when stack policy is missing or drifted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-deploy-policy-'));
  try {
    const { binDir, readCalls } = makeFakeBin(
      dir,
      deployAwsHandler(`
if (args[0] === 'cloudformation' && args[1] === 'get-stack-policy') {
  console.log('None');
  process.exit(0);
}
`)
    );
    const result = spawnSync('bash', [deployScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        AMI_ID: 'ami-0a0000000000002',
      },
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /no stack policy/);
    assert.deepEqual(
      readCalls().map(c => `${c[0]} ${c[1]}`),
      ['cloudformation get-stack-policy']
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy.sh rejects and deletes any change set that touches disallowed resources or replaces a resource', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-deploy-guard-'));
  try {
    const { binDir, readCalls } = makeFakeBin(
      dir,
      deployAwsHandler(`
if (args[0] === 'cloudformation' && args[1] === 'describe-change-set') {
  console.log(JSON.stringify({
    Status: 'CREATE_COMPLETE',
    Changes: [
      { ResourceChange: { Action: 'Modify', LogicalResourceId: 'AlbSecurityGroup', Replacement: 'True' } },
    ],
  }));
  process.exit(0);
}
`)
    );
    const result = spawnSync('bash', [deployScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        AMI_ID: 'ami-0a0000000000002',
      },
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /disallowed infrastructure changes/);
    const commands = readCalls().map(c => `${c[0]} ${c[1]}`);
    assert.equal(commands.includes('cloudformation delete-change-set'), true);
    assert.equal(commands.includes('cloudformation execute-change-set'), false);
    assert.equal(commands.includes('cloudformation get-template'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy.sh skips fetching the previous template when the change set has no changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-deploy-no-changes-'));
  try {
    const { binDir, readCalls } = makeFakeBin(
      dir,
      deployAwsHandler(`
if (args[0] === 'cloudformation' && args[1] === 'describe-change-set') {
  console.log(JSON.stringify({
    Status: 'FAILED',
    StatusReason: "The submitted information didn't contain changes. Submit different information to create a change set.",
  }));
  process.exit(0);
}
`)
    );
    const result = spawnSync('bash', [deployScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        AMI_ID: 'ami-0a0000000000002',
        POLL_INTERVAL_SECONDS: '1',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const commands = readCalls().map(c => `${c[0]} ${c[1]}`);
    assert.equal(commands.includes('cloudformation get-template'), false);
    assert.equal(commands.includes('cloudformation execute-change-set'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy.sh derives the change-set modify allow-list from the stack policy', () => {
  for (const [label, policy] of [
    [
      'narrowed policy omits a previously hardcoded resource',
      {
        Statement: [
          {
            Effect: 'Allow',
            Action: 'Update:Modify',
            Principal: '*',
            Resource: ['LogicalResourceId/LaunchTemplate', 'LogicalResourceId/EgressGroupA'],
          },
          {
            Effect: 'Deny',
            Action: ['Update:Replace', 'Update:Delete'],
            Principal: '*',
            Resource: '*',
          },
        ],
      },
    ],
    [
      'widened policy allows an additional non-ASG resource',
      {
        Statement: [
          {
            Effect: 'Allow',
            Action: 'Update:Modify',
            Principal: '*',
            Resource: [
              'LogicalResourceId/LaunchTemplate',
              'LogicalResourceId/EgressGroupA',
              'LogicalResourceId/EgressGroupB',
              'LogicalResourceId/TargetGroup',
            ],
          },
          {
            Effect: 'Deny',
            Action: ['Update:Replace', 'Update:Delete'],
            Principal: '*',
            Resource: '*',
          },
        ],
      },
    ],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'egress-deploy-policy-derive-'));
    try {
      const policyPath = join(dir, 'stack-policy.json');
      writeFileSync(policyPath, JSON.stringify(policy));
      const alteredResource = label.startsWith('narrowed') ? 'EgressGroupB' : 'TargetGroup';
      const { binDir, readCalls } = makeFakeBin(
        dir,
        deployAwsHandler(`
if (args[0] === 'cloudformation' && args[1] === 'get-stack-policy') {
  console.log(${JSON.stringify(JSON.stringify(policy))});
  process.exit(0);
}
if (args[0] === 'cloudformation' && args[1] === 'describe-change-set') {
  console.log(JSON.stringify({
    Status: 'CREATE_COMPLETE',
    Changes: [
      { ResourceChange: { Action: 'Modify', LogicalResourceId: ${JSON.stringify(alteredResource)}, Replacement: 'False' } },
    ],
  }));
  process.exit(0);
}
`)
      );
      const result = spawnSync('bash', [deployScript], {
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          STACK_POLICY_PATH: policyPath,
          AMI_ID: 'ami-0a0000000000002',
          KEEP_AMIS: '2',
          POLL_INTERVAL_SECONDS: '1',
        },
        encoding: 'utf8',
      });
      const commands = readCalls().map(c => `${c[0]} ${c[1]}`);
      if (label.startsWith('narrowed')) {
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /disallowed infrastructure changes/);
        assert.equal(commands.includes('cloudformation delete-change-set'), true);
        assert.equal(commands.includes('cloudformation execute-change-set'), false);
      } else {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(commands.includes('cloudformation execute-change-set'), true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('deploy.sh keeps Replacement=Conditional scoped to the ASG resources for newly allowed resources', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-deploy-policy-conditional-'));
  try {
    const policy = {
      Statement: [
        {
          Effect: 'Allow',
          Action: 'Update:Modify',
          Principal: '*',
          Resource: [
            'LogicalResourceId/LaunchTemplate',
            'LogicalResourceId/EgressGroupA',
            'LogicalResourceId/EgressGroupB',
            'LogicalResourceId/TargetGroup',
          ],
        },
        {
          Effect: 'Deny',
          Action: ['Update:Replace', 'Update:Delete'],
          Principal: '*',
          Resource: '*',
        },
      ],
    };
    const policyPath = join(dir, 'stack-policy.json');
    writeFileSync(policyPath, JSON.stringify(policy));
    const { binDir, readCalls } = makeFakeBin(
      dir,
      deployAwsHandler(`
if (args[0] === 'cloudformation' && args[1] === 'get-stack-policy') {
  console.log(${JSON.stringify(JSON.stringify(policy))});
  process.exit(0);
}
if (args[0] === 'cloudformation' && args[1] === 'describe-change-set') {
  console.log(JSON.stringify({
    Status: 'CREATE_COMPLETE',
    Changes: [
      {
        ResourceChange: {
          Action: 'Modify',
          LogicalResourceId: 'TargetGroup',
          Replacement: 'Conditional',
          Details: [
            {
              Target: { Attribute: 'Properties', Name: 'Name', RequiresRecreation: 'Conditionally' },
              CausingEntity: 'TargetGroup.Name',
            },
          ],
        },
      },
    ],
  }));
  process.exit(0);
}
`)
    );
    const result = spawnSync('bash', [deployScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        STACK_POLICY_PATH: policyPath,
        AMI_ID: 'ami-0a0000000000002',
        KEEP_AMIS: '2',
        POLL_INTERVAL_SECONDS: '1',
      },
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /disallowed infrastructure changes/);
    const commands = readCalls().map(c => `${c[0]} ${c[1]}`);
    assert.equal(commands.includes('cloudformation delete-change-set'), true);
    assert.equal(commands.includes('cloudformation execute-change-set'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy.sh fails closed on invalid stack policy Allow rules before calling AWS', () => {
  const invalidPolicies = [
    {
      Statement: [
        { Effect: 'Allow', Action: 'Update:Modify', Principal: '*', Resource: [] },
        {
          Effect: 'Deny',
          Action: ['Update:Replace', 'Update:Delete'],
          Principal: '*',
          Resource: '*',
        },
      ],
    },
    {
      Statement: [
        {
          Effect: 'Allow',
          Action: 'Update:Replace',
          Principal: '*',
          Resource: 'LogicalResourceId/LaunchTemplate',
        },
        {
          Effect: 'Deny',
          Action: ['Update:Replace', 'Update:Delete'],
          Principal: '*',
          Resource: '*',
        },
      ],
    },
    {
      Statement: [
        { Effect: 'Allow', Action: 'Update:Modify', Principal: '*', Resource: '*' },
        {
          Effect: 'Deny',
          Action: ['Update:Replace', 'Update:Delete'],
          Principal: '*',
          Resource: '*',
        },
      ],
    },
  ];
  for (const policy of invalidPolicies) {
    const dir = mkdtempSync(join(tmpdir(), 'egress-deploy-policy-invalid-'));
    try {
      const policyPath = join(dir, 'stack-policy.json');
      writeFileSync(policyPath, JSON.stringify(policy));
      const { binDir, readCalls } = makeFakeBin(dir, 'process.exit(1);');
      const result = spawnSync('bash', [deployScript], {
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          STACK_POLICY_PATH: policyPath,
          AMI_ID: 'ami-0a0000000000002',
        },
        encoding: 'utf8',
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /failed to derive allowed modify resources/);
      assert.deepEqual(readCalls(), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('deploy.sh executes approved change set, verifies live stack, and prunes only excess old AMIs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-deploy-ok-'));
  try {
    const { binDir, readCalls } = makeFakeBin(dir, deployAwsHandler());
    const result = spawnSync('bash', [deployScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        AMI_ID: 'ami-0a0000000000002',
        KEEP_AMIS: '2',
        POLL_INTERVAL_SECONDS: '1',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const calls = readCalls();
    const logCall = calls.find(c => c[0] === 'logs' && c[1] === 'filter-log-events');
    assert.ok(logCall);
    assert.equal(
      logCall[logCall.indexOf('--filter-pattern') + 1],
      '{ $.body.MESSAGE = "*github_egress_*" }'
    );
    const deregistered = calls
      .filter(c => c[0] === 'ec2' && c[1] === 'deregister-image')
      .map(c => c[c.indexOf('--image-id') + 1]);
    const deletedSnaps = calls
      .filter(c => c[0] === 'ec2' && c[1] === 'delete-snapshot')
      .map(c => c[c.indexOf('--snapshot-id') + 1]);
    assert.deepEqual(deregistered, ['ami-0c0000000000003']);
    assert.deepEqual(deletedSnaps, ['snap-3']);
    const pruneDescribe = calls.find(c => c[0] === 'ec2' && c[1] === 'describe-images');
    assert.ok(pruneDescribe.includes('Name=tag:Purpose,Values=github-egress'));
    const getTemplateIndex = calls.findIndex(
      c => c[0] === 'cloudformation' && c[1] === 'get-template'
    );
    const executeIndex = calls.findIndex(
      c => c[0] === 'cloudformation' && c[1] === 'execute-change-set'
    );
    assert.ok(getTemplateIndex >= 0);
    assert.ok(executeIndex > getTemplateIndex);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy.sh resolves the published AMI Purpose tag from template metadata with a legacy fallback', () => {
  for (const [purpose, bootstrapPurpose, expected] of [
    ['custom-egress', 'custom-egress', 'custom-egress'],
    [undefined, 'github-egress', 'github-egress'],
    [undefined, 'derived-egress', 'derived-egress'],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'egress-deploy-purpose-'));
    try {
      const templatePath = writeTemplateVariant(dir, purpose);
      const bootstrapPath = writeBootstrapVariant(dir, `bootstrap-purpose-${expected}`, template =>
        setBootstrapImagePurpose(template, bootstrapPurpose)
      );
      const { binDir, readCalls } = makeFakeBin(dir, deployAwsHandler());
      const result = spawnSync('bash', [deployScript], {
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          TEMPLATE_PATH: templatePath,
          BOOTSTRAP_TEMPLATE_PATH: bootstrapPath,
          AMI_ID: 'ami-0a0000000000002',
          KEEP_AMIS: '2',
          POLL_INTERVAL_SECONDS: '1',
        },
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      const pruneDescribe = readCalls().find(c => c[0] === 'ec2' && c[1] === 'describe-images');
      assert.ok(pruneDescribe.includes(`Name=tag:Purpose,Values=${expected}`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('deploy.sh fails closed on bootstrap image Purpose drift before calling AWS', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-deploy-bootstrap-purpose-'));
  try {
    const run = (bootstrapPath, expectedMessage) => {
      const { binDir, readCalls } = makeFakeBin(dir, 'process.exit(1);');
      const result = spawnSync('bash', [deployScript], {
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          BOOTSTRAP_TEMPLATE_PATH: bootstrapPath,
          AMI_ID: 'ami-0a0000000000002',
        },
        encoding: 'utf8',
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, expectedMessage);
      assert.deepEqual(readCalls(), []);
    };

    run(join(dir, 'missing-bootstrap.json'), /CI bootstrap template not found/);
    run(
      writeBootstrapVariant(dir, 'deploy-missing-image-purpose', template => {
        delete ciDeployStatement(template, 'PruneOldEgressAmis').Condition;
      }),
      /missing CiDeployRole PruneOldEgressAmis ec2:ResourceTag\/Purpose condition/
    );
    run(
      writeBootstrapVariant(dir, 'deploy-invalid-image-purpose', template => {
        setBootstrapImagePurpose(template, 'bad purpose');
      }),
      /invalid image Purpose/
    );
    run(
      writeBootstrapVariant(dir, 'deploy-mismatched-image-purpose', template => {
        setBootstrapImagePurpose(template, 'other-egress');
      }),
      /AMI Purpose mismatch/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy.sh fails closed on invalid Metadata.KiloImagePurpose before calling AWS', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-deploy-bad-purpose-'));
  try {
    const templatePath = writeTemplateVariant(dir, 'bad purpose');
    const { binDir, readCalls } = makeFakeBin(dir, 'process.exit(1);');
    const result = spawnSync('bash', [deployScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        TEMPLATE_PATH: templatePath,
        AMI_ID: 'ami-0a0000000000002',
      },
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /invalid Metadata\.KiloImagePurpose/);
    assert.deepEqual(readCalls(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy.sh prints why resources failed when the stack update fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-deploy-events-'));
  try {
    const { binDir } = makeFakeBin(
      dir,
      deployAwsHandler(`
if (args[0] === 'cloudformation' && args[1] === 'wait') {
  process.exit(255);
}
if (args[0] === 'cloudformation' && args[1] === 'describe-stack-events') {
  const now = new Date(Date.now() + 1000).toISOString().replace('Z', '000+00:00');
  console.log(JSON.stringify({ StackEvents: [
    { Timestamp: now, LogicalResourceId: 'github-egress', ResourceStatus: 'UPDATE_ROLLBACK_COMPLETE' },
    { Timestamp: now, LogicalResourceId: 'github-egress', ResourceStatus: 'UPDATE_ROLLBACK_IN_PROGRESS', ResourceStatusReason: 'stack reason' },
    { Timestamp: now, LogicalResourceId: 'LaunchTemplate', ResourceStatus: 'UPDATE_FAILED', ResourceStatusReason: 'example reason' },
    { Timestamp: '2020-01-01T00:00:00.000000+00:00', LogicalResourceId: 'EgressGroupA', ResourceStatus: 'UPDATE_FAILED', ResourceStatusReason: 'old reason' },
  ] }));
  process.exit(0);
}
`)
    );
    const result = spawnSync('bash', [deployScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        AMI_ID: 'ami-0a0000000000002',
        POLL_INTERVAL_SECONDS: '1',
      },
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /LaunchTemplate UPDATE_FAILED: example reason/);
    assert.match(result.stderr, /github-egress UPDATE_ROLLBACK_IN_PROGRESS: stack reason/);
    assert.doesNotMatch(result.stderr, /old reason|UPDATE_ROLLBACK_COMPLETE/);
    assert.match(result.stderr, /stack update of github-egress failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy.sh rolls back to previous AMI and template when post-deploy verification fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-deploy-rollback-'));
  try {
    const { binDir, readCalls } = makeFakeBin(
      dir,
      deployAwsHandler(),
      "#!/bin/sh\nprintf 'unhealthy\\n'\n"
    );
    const result = spawnSync('bash', [deployScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        AMI_ID: 'ami-0a0000000000002',
        POLL_INTERVAL_SECONDS: '1',
        HEALTH_POLL_SECONDS: '2',
        PUBLIC_HEALTH_POLL_SECONDS: '2',
        LOG_POLL_SECONDS: '2',
      },
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /rolling back github-egress to previous AMI ami-0b0000000000001/);
    const executeCalls = readCalls().filter(
      c => c[0] === 'cloudformation' && c[1] === 'execute-change-set'
    );
    assert.equal(executeCalls.length, 2);
    assert.match(executeCalls[1].join(' '), /github-egress-rollback-/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy.sh fails immediately when create-change-set fails without polling describe-change-set', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-deploy-cs-fail-'));
  try {
    const { binDir, readCalls } = makeFakeBin(
      dir,
      deployAwsHandler(`
if (args[0] === 'cloudformation' && args[1] === 'create-change-set') {
  console.error('AccessDeniedException');
  process.exit(254);
}
`)
    );
    const result = spawnSync('bash', [deployScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        AMI_ID: 'ami-0a0000000000002',
        POLL_INTERVAL_SECONDS: '1',
        CHANGESET_POLL_SECONDS: '2',
      },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /create-change-set failed/);
    const calls = readCalls().map(c => `${c[0]} ${c[1]}`);
    assert.ok(!calls.includes('cloudformation describe-change-set'));
    assert.ok(!calls.includes('cloudformation execute-change-set'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy.sh fails closed when describe-change-set returns malformed JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-deploy-cs-badjson-'));
  try {
    const { binDir, readCalls } = makeFakeBin(
      dir,
      deployAwsHandler(`
if (args[0] === 'cloudformation' && args[1] === 'describe-change-set') {
  console.log('not-json');
  process.exit(0);
}
`)
    );
    const result = spawnSync('bash', [deployScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        AMI_ID: 'ami-0a0000000000002',
        POLL_INTERVAL_SECONDS: '1',
        CHANGESET_POLL_SECONDS: '2',
      },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /failed to parse change set status/);
    const calls = readCalls().map(c => `${c[0]} ${c[1]}`);
    assert.ok(!calls.includes('cloudformation execute-change-set'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy.sh retries transient public /healthz errors before succeeding without rollback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-deploy-health-retry-'));
  const counterFile = join(dir, 'curl-attempts.txt');
  try {
    const flakyCurl = `#!/bin/sh
count=0
if [ -f "${counterFile}" ]; then
  count=$(cat "${counterFile}")
fi
count=$((count + 1))
printf '%s' "$count" >"${counterFile}"
if [ "$count" -lt 3 ]; then
  exit 22
fi
printf 'ok\\n'
`;
    const { binDir, readCalls } = makeFakeBin(dir, deployAwsHandler(), flakyCurl);
    const result = spawnSync('bash', [deployScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        AMI_ID: 'ami-0a0000000000002',
        KEEP_AMIS: '2',
        POLL_INTERVAL_SECONDS: '0',
        HEALTH_POLL_SECONDS: '5',
        PUBLIC_HEALTH_POLL_SECONDS: '5',
        LOG_POLL_SECONDS: '5',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(counterFile, 'utf8'), '3');
    const executeCalls = readCalls().filter(
      c => c[0] === 'cloudformation' && c[1] === 'execute-change-set'
    );
    assert.equal(executeCalls.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy.sh fails verification and rolls back when describe-launch-templates fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-deploy-lt-fail-'));
  try {
    const { binDir, readCalls } = makeFakeBin(
      dir,
      deployAwsHandler(`
if (args[0] === 'ec2' && args[1] === 'describe-launch-templates') {
  console.error('AccessDenied');
  process.exit(254);
}
`)
    );
    const result = spawnSync('bash', [deployScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        AMI_ID: 'ami-0a0000000000002',
        POLL_INTERVAL_SECONDS: '1',
        HEALTH_POLL_SECONDS: '2',
        PUBLIC_HEALTH_POLL_SECONDS: '2',
        LOG_POLL_SECONDS: '2',
      },
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /describe-launch-templates failed/);
    const calls = readCalls();
    const executeCalls = calls.filter(
      c => c[0] === 'cloudformation' && c[1] === 'execute-change-set'
    );
    assert.equal(executeCalls.length, 2);
    assert.match(executeCalls[1].join(' '), /github-egress-rollback-/);
    assert.ok(!calls.some(c => c[0] === 'ec2' && c[1] === 'deregister-image'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy.sh skips fresh CloudWatch log requirement for unchanged instances on metadata-only ASG updates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-deploy-no-replace-'));
  try {
    const { binDir, readCalls } = makeFakeBin(
      dir,
      deployAwsHandler(`
if (args[0] === 'autoscaling' && args[1] === 'describe-auto-scaling-groups' && args.includes('text')) {
  console.log('i-0a0000000000001\\ti-0b0000000000002');
  process.exit(0);
}
if (args[0] === 'logs' && args[1] === 'filter-log-events') {
  console.log('0');
  process.exit(0);
}
`)
    );
    const result = spawnSync('bash', [deployScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        AMI_ID: 'ami-0a0000000000002',
        KEEP_AMIS: '2',
        POLL_INTERVAL_SECONDS: '0',
        HEALTH_POLL_SECONDS: '2',
        PUBLIC_HEALTH_POLL_SECONDS: '2',
        LOG_POLL_SECONDS: '2',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const calls = readCalls();
    assert.ok(!calls.some(c => c[0] === 'logs' && c[1] === 'filter-log-events'));
    const executeCalls = calls.filter(
      c => c[0] === 'cloudformation' && c[1] === 'execute-change-set'
    );
    assert.equal(executeCalls.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify-main-ancestor.sh accepts main HEAD and main ancestors, and rejects off-main, orphan, non-SHA, and missing origin/main inputs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-ancestry-'));
  const remoteDir = join(dir, 'origin.git');
  const cloneDir = join(dir, 'work');
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
  const runGit = (cwd, args) => {
    const res = spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  try {
    runGit(dir, ['init', '--bare', '--initial-branch=main', remoteDir]);
    runGit(dir, ['clone', remoteDir, cloneDir]);

    writeFileSync(join(cloneDir, 'file.txt'), 'v1\n');
    runGit(cloneDir, ['add', 'file.txt']);
    runGit(cloneDir, ['commit', '-m', 'main-1']);
    const mainAncestorSha = runGit(cloneDir, ['rev-parse', 'HEAD']);

    writeFileSync(join(cloneDir, 'file.txt'), 'v2\n');
    runGit(cloneDir, ['add', 'file.txt']);
    runGit(cloneDir, ['commit', '-m', 'main-2']);
    const mainHeadSha = runGit(cloneDir, ['rev-parse', 'HEAD']);
    runGit(cloneDir, ['push', '-u', 'origin', 'main']);

    // Off-main feature branch commit pushed to origin (reachable in repo, not on main).
    runGit(cloneDir, ['checkout', '-b', 'feature/unmerged', mainAncestorSha]);
    writeFileSync(join(cloneDir, 'file.txt'), 'evil\n');
    runGit(cloneDir, ['add', 'file.txt']);
    runGit(cloneDir, ['commit', '-m', 'off-main-feature']);
    const offMainSha = runGit(cloneDir, ['rev-parse', 'HEAD']);
    runGit(cloneDir, ['push', 'origin', 'feature/unmerged']);

    // Orphan commit completely unrelated to main.
    runGit(cloneDir, ['checkout', '--orphan', 'orphan-branch']);
    writeFileSync(join(cloneDir, 'file.txt'), 'orphan\n');
    runGit(cloneDir, ['add', 'file.txt']);
    runGit(cloneDir, ['commit', '-m', 'orphan']);
    const orphanSha = runGit(cloneDir, ['rev-parse', 'HEAD']);

    // Refresh refs/remotes/origin/main explicitly.
    runGit(cloneDir, ['fetch', 'origin']);

    const check = (checkoutRef, sourceSha = '') => {
      runGit(cloneDir, ['checkout', '--detach', checkoutRef]);
      return spawnSync('bash', [verifyMainAncestorScript], {
        env: { ...gitEnv, REPO_DIR: cloneDir, SOURCE_SHA: sourceSha },
        encoding: 'utf8',
      });
    };

    // 1. main HEAD accepted with empty SOURCE_SHA and explicit SOURCE_SHA.
    const okHeadDefault = check(mainHeadSha, '');
    assert.equal(okHeadDefault.status, 0, okHeadDefault.stderr);
    assert.equal(okHeadDefault.stdout.trim(), mainHeadSha);

    const okAncestor = check(mainAncestorSha, mainAncestorSha);
    assert.equal(okAncestor.status, 0, okAncestor.stderr);
    assert.equal(okAncestor.stdout.trim(), mainAncestorSha);

    // 2. Off-main feature commit rejected even when checked out directly by SHA.
    const rejectOffMain = check(offMainSha, offMainSha);
    assert.notEqual(rejectOffMain.status, 0);
    assert.match(rejectOffMain.stderr, /is not an ancestor of refs\/remotes\/origin\/main/);

    // 3. Off-main orphan commit rejected.
    const rejectOrphan = check(orphanSha, orphanSha);
    assert.notEqual(rejectOrphan.status, 0);
    assert.match(rejectOrphan.stderr, /is not an ancestor of refs\/remotes\/origin\/main/);

    // 4. Non-SHA input (branch name / ref) rejected.
    const rejectBranchName = check(mainHeadSha, 'feature/unmerged');
    assert.notEqual(rejectBranchName.status, 0);
    assert.match(rejectBranchName.stderr, /40-character lowercase hex commit SHA/);

    // 4b. ANCESTRY_ONLY=1 proves SOURCE_SHA against origin/main in the helper
    // repo AND requires the candidate workspace HEAD to be exactly SOURCE_SHA.
    runGit(cloneDir, ['checkout', '--detach', mainAncestorSha]);
    const ancestryOnly = (sourceSha, workspaceDir = cloneDir) =>
      spawnSync('bash', [verifyMainAncestorScript], {
        env: {
          ...gitEnv,
          REPO_DIR: cloneDir,
          SOURCE_SHA: sourceSha,
          ANCESTRY_ONLY: '1',
          ...(workspaceDir === null ? {} : { WORKSPACE_DIR: workspaceDir }),
        },
        encoding: 'utf8',
      });
    const okAncestryOnly = ancestryOnly(mainAncestorSha);
    assert.equal(okAncestryOnly.status, 0, okAncestryOnly.stderr);
    assert.equal(okAncestryOnly.stdout.trim(), mainAncestorSha);
    // Candidate workspace checked out at a different commit than SOURCE_SHA fails.
    const rejectWorkspaceMismatch = ancestryOnly(mainHeadSha, cloneDir);
    assert.notEqual(rejectWorkspaceMismatch.status, 0);
    assert.match(rejectWorkspaceMismatch.stderr, /does not match SOURCE_SHA/);
    const rejectAncestryOnlyNoWorkspace = ancestryOnly(mainAncestorSha, null);
    assert.notEqual(rejectAncestryOnlyNoWorkspace.status, 0);
    assert.match(rejectAncestryOnlyNoWorkspace.stderr, /ANCESTRY_ONLY=1 requires WORKSPACE_DIR/);
    runGit(cloneDir, ['checkout', '--detach', offMainSha]);
    const rejectAncestryOnlyOffMain = ancestryOnly(offMainSha, cloneDir);
    assert.notEqual(rejectAncestryOnlyOffMain.status, 0);
    assert.match(
      rejectAncestryOnlyOffMain.stderr,
      /is not an ancestor of refs\/remotes\/origin\/main/
    );
    const rejectAncestryOnlyEmpty = ancestryOnly('', cloneDir);
    assert.notEqual(rejectAncestryOnlyEmpty.status, 0);
    assert.match(rejectAncestryOnlyEmpty.stderr, /ANCESTRY_ONLY=1 requires SOURCE_SHA/);

    // 5. Missing origin/main ref fails closed.
    runGit(cloneDir, ['update-ref', '-d', 'refs/remotes/origin/main']);
    const rejectNoOriginMain = check(mainHeadSha, mainHeadSha);
    assert.notEqual(rejectNoOriginMain.status, 0);
    assert.match(rejectNoOriginMain.stderr, /unable to resolve main ref/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
