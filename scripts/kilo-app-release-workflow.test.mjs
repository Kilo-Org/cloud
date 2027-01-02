import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { load } from 'js-yaml';

import { APP_LOCAL_EXCLUDES } from './kilo-app-release-notes.mjs';

const workflowPath = '.github/workflows/kilo-app-release.yml';
const ciWorkflowPath = '.github/workflows/kilo-app-ci.yml';

function readWorkflow() {
  return load(readFileSync(new URL(`../${workflowPath}`, import.meta.url), 'utf8'));
}

function step(workflow, jobName, id) {
  return workflow.jobs[jobName].steps.find(item => item.id === id);
}

const mobilePackagePath = 'apps/mobile/package.json';
const easConfigPath = 'apps/mobile/eas.json';
const lockfilePath = 'pnpm-lock.yaml';

function readJson(rel) {
  return JSON.parse(readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8'));
}

function readLockfile() {
  return load(readFileSync(new URL(`../${lockfilePath}`, import.meta.url), 'utf8'));
}

// A build or a submission runs the EAS CLI the workspace installs, so the
// version recorded in the lockfile is the version that drives it. The manifest,
// eas.json, the lockfile and the workflow all have to name that same tool.
function validateEasCli(workflow, mobilePackage, easConfig, lockfile) {
  const declared = mobilePackage.devDependencies?.['eas-cli'];
  assert.match(
    declared ?? '',
    /^\d+\.\d+\.\d+$/,
    'eas-cli must be an exact development dependency'
  );
  assert.equal(
    easConfig.cli?.version,
    declared,
    'eas.json must select the CLI version the workspace declares'
  );

  // A frozen install refuses a manifest the graph does not carry, so the
  // recorded specifier has to be the exact version and the resolution has to
  // be that same release, not a peer-suffixed variant of another one.
  const recorded = lockfile.importers?.['apps/mobile']?.devDependencies?.['eas-cli'];
  assert.equal(
    recorded?.specifier,
    declared,
    'the lockfile must record the exact CLI version the manifest declares'
  );
  assert.equal(
    recorded?.version?.split('(')[0],
    declared,
    'the lockfile must resolve the CLI version the manifest declares'
  );
  assert.ok(
    lockfile.packages?.[`eas-cli@${declared}`],
    'the lockfile must resolve the CLI package the manifest declares'
  );

  for (const [name, command] of Object.entries(mobilePackage.scripts ?? {})) {
    if (!/\beas\b/.test(command)) continue;
    assert.equal(
      command.split(/\s+/)[0],
      'eas',
      `mobile script ${name} must run the workspace eas binary`
    );
  }

  const lines = Object.values(workflow.jobs)
    .flatMap(job => job.steps ?? [])
    .flatMap(item => (item.run ?? '').split('\n'))
    .filter(line => /\beas(?:-cli\b| (?:env:|build|submit)\b)/.test(line))
    .filter(line => !/^\s*echo\b/.test(line));
  assert.ok(lines.length > 0, 'the workflow must run the EAS CLI');
  for (const line of lines) {
    assert.match(
      line,
      /\.\/node_modules\/\.bin\/eas (?:env:|build|submit)\b/,
      `the workflow must run the installed CLI: ${line.trim()}`
    );
    // A step may nest one call inside another, as the build does inside
    // env:exec, so every call on the line has to name the installed binary.
    assert.doesNotMatch(
      line.replace(/\.\/node_modules\/\.bin\/eas (?=env:|build|submit)/g, ''),
      /\b(?:pnpx\s+)?eas(?:-cli)?\b/,
      `every EAS CLI call must run the installed binary: ${line.trim()}`
    );
  }
}

function validate(workflow) {
  // Trigger: two scheduled runs a day pick up a merged change and resume a held
  // release, and a manual dispatch is the override. Nothing else may submit: a
  // push, a pull request or any other event would spend a capped upload.
  assert.deepEqual(
    Object.keys(workflow.on).sort(),
    ['schedule', 'workflow_dispatch'],
    'the release must trigger on the schedule and a manual dispatch alone'
  );
  assert.equal(workflow.on.push, undefined, 'a push must never release');
  assert.notEqual(workflow.on.workflow_dispatch, undefined, 'a manual run must stay available');
  // The exact off-peak twice-daily cron: 06:41 and 18:41 UTC. One assertion pins
  // the minute, the two hours and their 12-hour spacing, and it rejects a
  // top-of-the-hour minute, shifted or uneven hours, a third run, another
  // schedule entry, and a `timezone` override (omitting it keeps the UTC default).
  assert.deepEqual(
    workflow.on.schedule,
    [{ cron: '41 6,18 * * *' }],
    'the release must run at 06:41 and 18:41 UTC'
  );
  assert.deepEqual(workflow.permissions, {}, 'top-level permissions must grant no write default');

  const checkChanges = workflow.jobs['check-changes'];
  const check = step(workflow, 'check-changes', 'check');

  // The tag marks the pre-changelog commit, so the exclusion keeps the next
  // scheduled check from reading the changelog-only diff of the merged
  // version-bump PR as an app change; without it every release starts the next.
  // The other entries are app-local files that cannot reach the bundle: a range
  // of only those changes no app byte, so it must not spend an upload. The whole
  // pathspec is read from the one diff command, so a relocation into another
  // command would fail here instead of passing on a stale match.
  const diffMatch = /git diff --name-only[\s\S]*?\)\n/.exec(check.run);
  assert.ok(diffMatch, 'check-changes: the change detection diff is missing');
  const diff = diffMatch[0];
  const declared = [...diff.matchAll(/'(:[^']+)'/g)].map(match => match[1]);
  assert.deepEqual(
    [...declared].sort(),
    [':(exclude)apps/mobile/CHANGELOG.md', ...APP_LOCAL_EXCLUDES].sort(),
    'the release diff must skip exactly the app-local files the notes step skips'
  );
  for (const kept of [
    'apps/mobile/',
    'packages/trpc/',
    'packages/app-shared/',
    'packages/event-service/',
    'packages/notifications/',
    'packages/cloud-agent-sdk/',
  ]) {
    assert.ok(diff.includes(`${kept} \\`), `change detection must still cover ${kept}`);
  }

  // LAST_TAG feeds the notes range, so a dispatch must compute it too.
  const lastTagIndex = check.run.indexOf('LAST_TAG=$(git tag');
  const dispatchIndex = check.run.indexOf('workflow_dispatch');
  assert.ok(
    lastTagIndex >= 0 && lastTagIndex < dispatchIndex,
    'LAST_TAG must be computed before the manual override'
  );
  assert.match(check.run, /version=\$VERSION/, 'the check step must print the submitted version');

  // The cap and the notes are the job outputs the downstream jobs and the
  // changelog job consume.
  assert.equal(checkChanges.outputs.allowed, '${{ steps.cap.outputs.allowed }}');
  assert.equal(checkChanges.outputs.version, '${{ steps.check.outputs.version }}');
  assert.equal(checkChanges.outputs.notes, '${{ steps.notes.outputs.notes }}');

  const notes = step(workflow, 'check-changes', 'notes');
  assert.ok(notes, 'check-changes: the notes step (id notes) is missing');
  assert.match(
    notes.run,
    /kilo-app-release-notes\.mjs body/,
    'the notes step must run the body subcommand'
  );
  assert.match(
    notes.run,
    /notes<<NOTES_EOF/,
    'the notes must reach the changelog job as a heredoc output'
  );
  assert.equal(
    notes.env?.KILO_CHANGELOG_API_KEY,
    '${{ steps.mint-notes.outputs.token }}',
    'the notes step must receive the minted gateway token'
  );

  // An unavailable credential leaves the notes on the deterministic block without failing the release.
  const mint = step(workflow, 'check-changes', 'mint-notes');
  assert.ok(mint, 'check-changes: the notes token mint step (id mint-notes) is missing');
  assert.equal(mint['continue-on-error'], true, 'a failed mint must not fail the release');
  assert.equal(mint.if, "steps.check.outputs.should_build == 'true'");
  assert.equal(mint.env, undefined, 'the mint reads no shared secret');
  assert.equal(mint.run, 'bash scripts/ci/mcp-catalog-token.sh');
  assert.equal(workflow.jobs['check-changes'].environment.name, 'release-catalog-notes');
  assert.equal(workflow.jobs['check-changes'].permissions['id-token'], 'write');
  assert.match(workflow.jobs['check-changes'].if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(notes.run, /env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL/);
  const checkChangesSteps = workflow.jobs['check-changes'].steps;
  assert.ok(
    checkChangesSteps.indexOf(mint) < checkChangesSteps.indexOf(notes),
    'the mint must run before the notes step'
  );

  const cap = step(workflow, 'check-changes', 'cap');
  assert.ok(cap, 'check-changes: the cap step (id cap) is missing');
  assert.match(
    cap.run,
    /kilo-app-release-upload-cap\.mjs --cap 10(?!\d)/,
    'the cap step must run the upload-cap script with --cap 10'
  );
  assert.match(
    cap.run,
    /--prefix kilo-app-upload\//,
    'the cap must count the iOS upload markers, not the release tags'
  );
  assert.match(cap.run, /\^allowed=/, 'the cap step must read the allowed= line');
  assert.match(
    cap.run,
    /allowed=\$ALLOWED" >> "\$GITHUB_OUTPUT"/,
    'the cap must be published as a job output'
  );

  // Every admitted release runs the full mobile suite through workflow_call:
  // no push-run polling or partial native-check shortcut may skip the shards.
  assert.equal(workflow.jobs.reuse, undefined, 'no reuse gate remains');
  assert.equal(
    checkChanges.steps.some(item => item.id === 'suite'),
    false,
    'check-changes must not poll or read a suite run of the commit'
  );
  for (const output of ['reuse', 'suite_run', 'suite_check_run']) {
    assert.equal(
      checkChanges.outputs[output],
      undefined,
      `check-changes must not publish ${output}`
    );
  }
  assert.equal(
    checkChanges.permissions?.actions,
    'read',
    'check-changes keeps actions: read for the deploy-gate issuer contract'
  );
  assert.equal(
    checkChanges.permissions?.checks,
    undefined,
    'check-changes needs no checks read after removing the suite lookup'
  );
  const releaseWorkflowText = readFileSync(
    new URL('../.github/workflows/kilo-app-release.yml', import.meta.url),
    'utf8'
  );
  assert.doesNotMatch(
    releaseWorkflowText,
    /event=push|check-runs\?|kwf\/kilo-app-ci|mobile-test \(1\/24\)|seq 1 12/,
    'the release must not poll removed push runs or trust partial native checks'
  );
  assert.equal(
    workflow.jobs.validate.uses,
    './.github/workflows/kilo-app-ci.yml',
    'every admitted release runs the full mobile suite through workflow_call'
  );
  assert.equal(
    workflow.jobs.validate.with?.force_full,
    undefined,
    'the release caller must not request force_full'
  );
  assert.deepEqual(
    workflow.jobs.validate.permissions,
    { contents: 'read', actions: 'read' },
    'validate must grant only contents: read and actions: read (needed by mobile-changes main reuse)'
  );
  assert.deepEqual(
    workflow.jobs.validate.needs,
    ['check-changes'],
    'the in-workflow suite needs only the change decision'
  );
  assert.match(
    workflow.jobs.validate.if,
    /\${{ !cancelled\(\)/,
    'the in-workflow suite needs a status function because the change decision is often skipped'
  );
  assert.doesNotMatch(workflow.jobs.validate.if, /reuse/);

  // The mobile workflow keeps one concurrency group per pull request and
  // unique groups on main for the in-workflow suite call.
  const mobileWorkflow = load(
    readFileSync(new URL(`../${ciWorkflowPath}`, import.meta.url), 'utf8')
  );
  assert.equal(
    mobileWorkflow.concurrency?.group,
    "${{ inputs.force_full && 'mobile-full-' || '' }}${{ github.workflow }}-${{ github.event_name == 'pull_request' && !inputs.force_full && github.event.pull_request.number || github.run_id }}",
    'the mobile workflow must keep one concurrency group per pull request and unique run groups on main'
  );
  assert.equal(
    mobileWorkflow.concurrency?.['cancel-in-progress'],
    "${{ github.event_name == 'pull_request' && !inputs.force_full }}",
    'the mobile workflow must cancel only a superseded pull request run'
  );

  // The cost gate is the last thing before any build: every job that builds or
  // submits needs it, not only the build itself.
  for (const jobName of [
    'validate',
    'app-workspace',
    'preflight',
    'build-and-submit',
    'bump-version',
  ]) {
    assert.match(
      workflow.jobs[jobName].if ?? '',
      /needs\.check-changes\.outputs\.allowed == 'true'/,
      `${jobName} must require the upload cap`
    );
  }
  assert.ok(
    (workflow.jobs.validate.needs ?? []).includes('check-changes'),
    'validate must depend on check-changes'
  );

  // The Expo bundle is the only source of EXPO_TOKEN. The install job cannot
  // request OIDC, and a failed read never falls back to a stored secret.
  const selectedExpoToken = '${{ steps.sts.outputs.EXPO_TOKEN }}';
  // The preflight holds EXPO_TOKEN alone, so the build's release bundle can
  // later carry the release App key without the preflight receiving it.
  const tokenJobs = {
    preflight: {
      environment: 'release-expo-preflight',
      workload: 'ci-kilo-app-release-preflight',
    },
    'build-and-submit': { environment: 'release', workload: 'ci-kilo-app-release' },
  };
  assert.equal(workflow.jobs['app-workspace'].permissions?.['id-token'], undefined);
  assert.equal(workflow.jobs.preflight.environment?.name, 'release-expo-preflight');
  assert.equal(workflow.jobs.preflight.environment?.deployment, false);
  assert.equal(workflow.jobs['build-and-submit'].environment, 'release');
  for (const [jobName, expected] of Object.entries(tokenJobs)) {
    const job = workflow.jobs[jobName];
    assert.equal(
      job.environment?.name ?? job.environment,
      expected.environment,
      `${jobName}: the policy names this environment`
    );
    assert.equal(job.permissions?.['id-token'], 'write', `${jobName} must read the bundle`);
    const read = job.steps.find(item => item.id === 'sts');
    assert.ok(read, `${jobName}: the STS bundle read is missing`);
    assert.equal(read.uses, './.github/actions/sts-bundle', `${jobName}: the read uses the action`);
    assert.equal(read.with?.workload, expected.workload, `${jobName}: the workload is scoped`);
    assert.deepEqual(
      read.with?.secrets.trim().split('\n'),
      ['EXPO_TOKEN'],
      `${jobName}: only required keys are requested`
    );
    assert.equal(read.if, undefined, `${jobName}: the read runs in the main-only job`);
    assert.equal(
      read['continue-on-error'],
      undefined,
      `${jobName}: an STS failure must fail the job, never fall back`
    );
    const consumers = job.steps.filter(item => item.env?.EXPO_TOKEN);
    assert.ok(consumers.length > 0, `${jobName}: no step consumes EXPO_TOKEN`);
    for (const item of consumers) {
      assert.equal(
        item.env.EXPO_TOKEN,
        selectedExpoToken,
        `${jobName}: ${item.name} must use the selected token`
      );
    }
  }
  for (const id of ['marker-token', 'release-token']) {
    const mint = step(workflow, 'build-and-submit', id);
    assert.equal(mint.uses, './.github/actions/sts-github-app-token');
    assert.equal(mint.with.repositories, 'Kilo-Org/cloud');
    assert.equal(mint.with.permissions.trim(), 'contents: write\nworkflows: write');
  }
  // The token cannot leave the job that mints it: the action masks it and the
  // runner drops a masked job output, so open-pr mints its own.
  assert.equal(
    workflow.jobs['build-and-submit'].outputs.pr_token,
    undefined,
    'a masked token must never be a job output'
  );

  // The store identity is read from the built IPA after the build and before the
  // upload, so a mismatched artifact fails before the stores.
  const buildJob = workflow.jobs['build-and-submit'];
  const names = buildJob.steps.map(item => item.name);
  const buildIndex = names.indexOf('Build iOS and Android');
  const identityIndex = buildJob.steps.findIndex(item => item.id === 'identity');
  const submitIndex = names.indexOf('Submit iOS');
  assert.ok(buildIndex >= 0, 'build-and-submit: the build step is missing');
  assert.ok(
    identityIndex > buildIndex,
    'the store identity must be read after Build iOS and Android'
  );
  assert.ok(
    submitIndex >= 0 && identityIndex < submitIndex,
    'the store identity must be read before Submit iOS'
  );
  assert.match(
    buildJob.steps[identityIndex].run,
    /kilo-app-release-notes\.mjs identity/,
    'the identity step must run the identity subcommand'
  );
  assert.equal(buildJob.outputs.ios_build, '${{ steps.identity.outputs.ios_build }}');
  assert.equal(buildJob.outputs.android_build, '${{ steps.identity.outputs.android_build }}');

  // The build starts only after the full mobile suite ran here and passed. A
  // skipped need skips this job without a status function, and the status
  // function alone would ignore a failed validation, so the condition carries
  // both.
  assert.deepEqual(
    [...(buildJob.needs ?? [])].sort(),
    ['app-workspace', 'check-changes', 'preflight', 'validate'],
    'the build must need the full suite validation, the change check, the preflight and the installed closure'
  );
  assert.match(
    buildJob.if,
    /\${{ !cancelled\(\)/,
    'the build condition needs a status function because a gate is always skipped'
  );
  assert.match(
    buildJob.if,
    /needs\.preflight\.result == 'success'/,
    'a failed preflight must block the build'
  );
  assert.match(
    buildJob.if,
    /needs\.app-workspace\.result == 'success'/,
    'a failed install must block the build'
  );
  assert.match(
    buildJob.if,
    /needs\.validate\.result == 'success'/,
    'the full mobile suite must pass before the build'
  );
  assert.doesNotMatch(buildJob.if, /reuse/, 'the build must not depend on a reused suite run');

  // The cap counts iOS submissions, and a run that uploads the IPA and then
  // fails at Submit Android is a real App Store Connect upload that writes no
  // release tag. The marker is pushed before Submit iOS, so an accepted upload
  // can never be missing from the ledger, and it is annotated so its
  // creatordate is the submission moment.
  const submitIosIndex = names.indexOf('Submit iOS');
  const submitAndroidIndex = names.indexOf('Submit Android');
  const markerIndex = buildJob.steps.findIndex(item => /kilo-app-upload\//.test(item.run ?? ''));
  assert.ok(submitIosIndex >= 0, 'build-and-submit: the Submit iOS step is missing');
  assert.ok(submitAndroidIndex >= 0, 'build-and-submit: the Submit Android step is missing');
  assert.ok(markerIndex >= 0, 'build-and-submit: the iOS upload marker step is missing');
  assert.ok(
    markerIndex < submitIosIndex && markerIndex < submitAndroidIndex,
    'the iOS upload marker must be pushed before Submit iOS, so an upload the stores accepted is never missing from the cap ledger'
  );
  const marker = buildJob.steps[markerIndex];
  assert.match(
    marker.run,
    /git config user\.email "41898282\+github-actions\[bot\]@users\.noreply\.github\.com"[\s\S]*git tag -a "\$MARKER"/,
    'the annotated marker needs a tagger identity before it is created'
  );
  assert.match(
    marker.run,
    /git tag -a "\$MARKER" -m "\$MARKER"/,
    'the marker must be annotated, so its creatordate is the submission moment'
  );
  assert.match(marker.run, /git push origin "\$MARKER"/, 'the marker must be pushed');
  assert.match(
    marker.run,
    /GITHUB_RUN_ID.*GITHUB_RUN_ATTEMPT/,
    'the marker name must be unique per run, so a retried upload does not collide'
  );

  // KWF's continuous mobile E2E runner consumes the latest universal APK from
  // GCS. Publication runs in its own best-effort job after build-and-submit so
  // conversion or upload stalls never consume the release job's timeout budget.
  const apkJob = workflow.jobs['publish-kwf-e2e-apk'];
  assert.ok(apkJob, 'publish-kwf-e2e-apk job must exist');
  assert.deepEqual(apkJob.needs, ['build-and-submit']);
  assert.equal(apkJob['continue-on-error'], true, 'publish-kwf-e2e-apk must be best-effort');
  assert.equal(apkJob['timeout-minutes'], 15);
  assert.deepEqual(apkJob.permissions, { contents: 'read', 'id-token': 'write' });
  assert.match(
    buildJob.outputs.e2e_aab_artifact ?? '',
    /steps\.kwf-e2e-aab\.outputs\.artifact-id/,
    'build-and-submit must publish the retained AAB artifact name for retries'
  );
  const apkDownload = apkJob.steps.find(item => item.name === 'Download submitted Android AAB');
  assert.equal(
    apkDownload?.with?.name,
    '${{ needs.build-and-submit.outputs.e2e_aab_artifact }}',
    'publish-kwf-e2e-apk must download the artifact name published by build-and-submit'
  );
  const apkAuth = step(workflow, 'publish-kwf-e2e-apk', 'kwf-e2e-apk-auth');
  const apkPublish = apkJob.steps.find(
    item => item.name === 'Publish universal Android APK for KWF E2E'
  );
  assert.ok(apkAuth, 'publish-kwf-e2e-apk: WIF auth step is missing');
  assert.ok(apkPublish, 'publish-kwf-e2e-apk: publish step is missing');
  assert.equal(apkAuth.with.token_format, 'access_token');
  assert.equal(apkAuth.with.create_credentials_file, false);
  assert.equal(
    apkAuth.with.service_account,
    'kwf-e2e-mobile-apk-publisher@kilocode.iam.gserviceaccount.com'
  );
  const inspectSource = readFileSync(
    new URL('./inspect-mobile-artifacts.mjs', import.meta.url),
    'utf8'
  );
  const pinnedBundletoolSha = /BUNDLETOOL_SHA256\s*=\s*'([0-9a-f]{64})'/.exec(inspectSource)?.[1];
  assert.equal(
    apkPublish.env.BUNDLETOOL_SHA256,
    pinnedBundletoolSha,
    'publish-kwf-e2e-apk must pin the same bundletool SHA-256 as inspect-mobile-artifacts.mjs'
  );
  assert.match(apkPublish.run, /sha256sum -c -/);
  assert.match(apkPublish.run, /--mode=universal/);
  assert.match(apkPublish.run, /cacheControl:"no-cache, max-age=0"/);
  assert.match(apkPublish.run, /apkSha256:\$apkSha256/);
  assert.match(apkPublish.run, /tolower\(\$0\) ~ \/\^location:\//);
  assert.doesNotMatch(apkPublish.run, /IGNORECASE/);
  assert.match(apkPublish.run, /e2e-mobile%2Fkilo-prod-latest\.apk/);

  // The version-bump job publishes the branch the changelog section lands on.
  // It pushes the branch but never opens the PR: a PR opened during the build
  // window can be merged (and the branch auto-deleted) before the section
  // lands, which loses the build's changelog line for ever.
  const bumpJob = workflow.jobs['bump-version'];
  assert.equal(
    bumpJob.outputs.branch,
    '${{ steps.pending.outputs.branch || steps.bump.outputs.branch }}',
    'bump-version must publish the branch it opens or reuses'
  );
  for (const item of bumpJob.steps) {
    assert.ok(
      !/\bgh pr create\b/.test(item.run ?? ''),
      'bump-version must not open the PR; the changelog job opens it after the section lands'
    );
  }
  assert.match(
    step(workflow, 'bump-version', 'bump').run,
    /branch=kilo-app-version-bump-\$NEW/,
    'the bump step must record the branch it created'
  );
  // cloud main requires signed commits on every PR head: the branch commit is
  // created through the API, never pushed as a local object.
  const bumpCommit = bumpJob.steps.find(item => /createCommitOnBranch/.test(item.run ?? ''));
  assert.ok(bumpCommit, 'bump-version must create its commit through the GitHub API');
  assert.equal(bumpCommit.env.GH_TOKEN, '${{ secrets.GITHUB_TOKEN }}');
  assert.match(bumpCommit.run, /repos\/\$GITHUB_REPOSITORY\/git\/refs/);
  assert.match(bumpCommit.run, /repositoryNameWithOwner: \$repository/);
  assert.match(bumpCommit.run, /expectedHeadOid: \$parent/);
  for (const item of bumpJob.steps) {
    assert.doesNotMatch(item.run ?? '', /\bgit (?:push|commit)\b/, item.name);
  }

  const changelog = workflow.jobs.changelog;
  assert.ok(changelog, 'the changelog job is missing');
  for (const need of ['check-changes', 'bump-version', 'build-and-submit']) {
    assert.ok((changelog.needs ?? []).includes(need), `changelog must need ${need}`);
  }

  const writeIndex = changelog.steps.findIndex(item =>
    /kilo-app-release-notes\.mjs write/.test(item.run ?? '')
  );
  const write = changelog.steps[writeIndex];
  assert.ok(write, 'changelog must run the write subcommand');
  // The branch reaches the shell as an environment value, never as an
  // interpolated ${{ }}, and only the exact name this pipeline creates passes:
  // a crafted ref name must not become command substitution.
  assert.equal(
    write.env?.BRANCH,
    '${{ needs.bump-version.outputs.branch }}',
    'the changelog must receive the branch as an environment value'
  );
  assert.ok(
    !/\$\{\{\s*needs\.bump-version\.outputs\.branch\s*\}\}/.test(write.run),
    'the branch must never be interpolated into the changelog shell'
  );
  assert.match(
    write.run,
    /grep -qE '\^kilo-app-version-bump-\[0-9\.\]\+\$'/,
    'the changelog step must reject an unexpected branch before use'
  );
  assert.match(
    write.run,
    /--land "origin:\$BRANCH"/,
    'the section must land on the version-bump branch'
  );
  assert.equal(write.env?.VERSION, '${{ needs.check-changes.outputs.version }}');
  assert.equal(write.env?.IOS_BUILD, '${{ needs.build-and-submit.outputs.ios_build }}');
  assert.equal(write.env?.ANDROID_BUILD, '${{ needs.build-and-submit.outputs.android_build }}');
  assert.match(write.run, /--version "\$VERSION"/);
  assert.match(write.run, /--ios-build "\$IOS_BUILD"/);
  assert.match(write.run, /--android-build "\$ANDROID_BUILD"/);
  assert.ok(!write.run.includes('${{'), 'changelog shell must read values from env, never ${{');
  // A branch that was merged during the build must not lose the section: it is
  // carried to the pending branch, and the land step publishes whether it
  // landed so the PR step is skipped.
  assert.match(write.run, /--pending "\$PENDING"/, 'the section must carry a failed land');
  assert.match(
    write.env?.PENDING ?? '',
    /^kilo-app-changelog-pending$/,
    'the pending branch is fixed'
  );
  assert.equal(write.id, 'land', 'the land step must publish an output the PR step can read');
  assert.match(
    write.run,
    /grep -q '\^changelog: landed '[\s\S]*echo "landed=true" >> "\$GITHUB_OUTPUT"/,
    'the land step must report a landed section'
  );

  // The token cannot cross jobs: the App action masks it and the runner drops a
  // masked job output. So the job that opens the PR mints its own, and the job
  // that lands the section — which runs repository code — holds no PR scope.
  assert.equal(changelog.permissions?.['pull-requests'], undefined);
  assert.equal(changelog.permissions?.issues, undefined);
  assert.equal(
    changelog.steps.some(item => /\bgh pr create\b/.test(item.run ?? '')),
    false,
    'the changelog job must not open the PR'
  );
  assert.equal(changelog.outputs.landed, '${{ steps.land.outputs.landed }}');
  assert.equal(workflow.jobs['build-and-submit'].outputs.pr_token, undefined);

  const open = workflow.jobs['open-pr'];
  assert.ok(open, 'the open-pr job is missing');
  for (const need of ['check-changes', 'bump-version', 'build-and-submit', 'changelog']) {
    assert.ok((open.needs ?? []).includes(need), `open-pr must need ${need}`);
  }
  // The PR is opened or refreshed only after the section landed, so the version
  // line and the section are on the branch together before a human merges.
  assert.match(
    open.if,
    /needs\.changelog\.outputs\.landed == 'true'/,
    'the PR must not be opened when the section did not land'
  );
  assert.match(open.if, /github\.ref == 'refs\/heads\/main'/);
  assert.equal(open.environment, 'release');
  assert.equal(open.permissions?.['id-token'], 'write');
  assert.equal(open.permissions?.['pull-requests'], 'write');
  assert.equal(open.permissions?.issues, 'write');
  assert.equal(open.outputs, undefined, 'no token leaves the job');
  assert.equal(
    open.steps.some(item => item.uses === './.github/actions/sts-bundle'),
    false,
    'open-pr mints its token directly from STS'
  );
  const openMint = open.steps.find(item => item.id === 'token');
  assert.equal(openMint.uses, './.github/actions/sts-github-app-token');
  assert.equal(openMint.with.repositories, 'Kilo-Org/cloud');
  assert.equal(openMint.with.permissions.trim(), 'contents: read\npull_requests: write');
  for (const item of open.steps) {
    assert.doesNotMatch(
      item.run ?? '',
      /\b(?:pnpm|npm|npx|yarn|node|bun)\b/,
      `open-pr must run no repository code: ${item.name}`
    );
  }
  const pr = open.steps.find(item => /\bgh pr create\b/.test(item.run ?? ''));
  assert.ok(pr, 'open-pr must open the version-bump PR');
  assert.match(
    pr.run,
    /gh pr edit "\$PR" --body-file "\$RUNNER_TEMP\/kilo-app-bump-pr\.md"/,
    'an already open PR must be refreshed, not duplicated'
  );
  // The lookup asks for the head repository relationship and keeps only a PR
  // that comes from this repository before it refreshes anything.
  assert.match(
    pr.run,
    /gh pr list --head "\$BRANCH"[^\n]*--json number,isCrossRepository/,
    'the version-bump PR lookup must request the head repository relationship'
  );
  assert.match(
    pr.run,
    /\[\.\[\] \| select\(\.isCrossRepository \| not\)\]\[0\]\.number/,
    'the version-bump PR lookup must keep only a PR from this repository'
  );
  assert.ok(
    pr.run.indexOf('gh pr list') < pr.run.indexOf('gh pr edit'),
    'the version-bump PR must be selected before it is refreshed'
  );
  // This job checks out the workflow commit, and `gh pr create` reads the head
  // from the checked-out commit when --head is absent: the API then refuses the
  // PR with "No commits between main and main" and the version bump is never
  // offered.
  assert.match(
    pr.run,
    /gh pr create[\s\S]*?--head "\$BRANCH"/,
    'the version-bump PR must name the branch it carries, not the checked-out commit'
  );
  assert.equal(
    pr.env?.BRANCH,
    '${{ needs.bump-version.outputs.branch }}',
    'the PR step must receive the branch as an environment value'
  );
  assert.equal(pr.env?.OLD, '${{ needs.check-changes.outputs.version }}');
  assert.equal(
    pr.env?.HEAD_SHA,
    '${{ needs.changelog.outputs.head }}',
    'the body reports the head the land verified'
  );
  assert.equal(pr.env?.FILES, '${{ needs.changelog.outputs.files }}');
  assert.ok(
    !/\$\{\{\s*needs\.bump-version\.outputs\.branch\s*\}\}/.test(pr.run),
    'the branch must never be interpolated into the PR shell'
  );
  // The create uses the App token: the repository refuses a GITHUB_TOKEN
  // pull-request create. The assignee is not part of that refusal, so it keeps
  // GITHUB_TOKEN and this job's Issues scope.
  assert.equal(
    pr.env?.PR_TOKEN,
    '${{ steps.token.outputs.token }}',
    'the PR create must use the token this job minted'
  );
  assert.match(pr.run, /GH_TOKEN="\$PR_TOKEN" gh pr create/, 'the create runs with the App token');
  assert.match(pr.run, /gh pr edit "\$PR_URL" --add-assignee iscekic/);
}

test('the release workflow gates the build on the upload cap and lands the changelog section', () => {
  validate(readWorkflow());
});

// The release jobs read the EAS CLI and the evaluated Expo config only. `eas-cli`
// is the app's development dependency, and `app.config.ts` with
// scripts/assert-expo-config.mjs resolves app-local modules, so the app closure
// carries every input of the jobs. One job installs it without id-token; the
// two jobs that read EXPO_TOKEN install nothing and run no package manager
// (.github/actions/sts-bundle/README.md).
const appInstall =
  "pnpm install --frozen-lockfile --filter 'kilo-app...' --filter kilocode-monorepo";

test('the release installs the app closure once, outside the jobs that hold EXPO_TOKEN', () => {
  const workflow = readWorkflow();
  const installs = workflow.jobs['app-workspace'].steps.filter(item =>
    /^pnpm\b.*\binstall\b/.test(item.run ?? '')
  );
  assert.deepEqual(
    installs.map(item => item.run),
    [appInstall],
    'one install links the app closure and the root project'
  );
  assert.equal(workflow.jobs['app-workspace'].permissions?.['id-token'], undefined);
  for (const name of ['preflight', 'build-and-submit']) {
    const job = workflow.jobs[name];
    assert.equal(job.permissions?.['id-token'], 'write', `${name} reads the STS bundle`);
    assert.ok(job.needs.includes('app-workspace'), `${name} needs the installed closure`);
    for (const item of job.steps) {
      assert.doesNotMatch(item.uses ?? '', /pnpm\/action-setup|setup-bun/, `${name}: ${item.name}`);
      assert.doesNotMatch(item.run ?? '', /\b(?:pnpm|npm|npx|yarn|bun)\b/, `${name}: ${item.name}`);
      assert.equal(item.with?.cache, undefined, `${name}: ${item.name} restores no package cache`);
    }
  }
  const assertion = workflow.jobs.preflight.steps.find(
    item => item.name === 'Assert production config contract'
  );
  assert.ok(
    assertion.run.includes(
      `SENTRY_AUTH_TOKEN=preflight-placeholder ${readJson(mobilePackagePath).scripts['assert:config']}'`
    ),
    'the config assertion runs the app assert:config script'
  );
});

test('release retries preserve shipped sections on a bump branch without a PR', () => {
  const work = mkdtempSync(join(tmpdir(), 'kilo-app-bump-'));
  const repo = join(work, 'repo');
  const remote = join(work, 'remote.git');
  const output = join(work, 'output');
  const workflow = readWorkflow();
  const env = { ...process.env, GITHUB_OUTPUT: output };
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: repo,
      env,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  const run = (body, cwd = repo) => {
    writeFileSync(output, '');
    execFileSync('bash', ['-e', '-o', 'pipefail', '-c', body], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return Object.fromEntries(
      readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => line.split('='))
    );
  };
  const runBump = previousPending => {
    const outputs = previousPending ? { pending: previousPending } : {};
    for (const item of workflow.jobs['bump-version'].steps.filter(item => item.run)) {
      if (item.id === 'pending' && previousPending) {
        continue;
      }
      if (item.if) {
        const condition = /^steps\.([^.]+)\.outputs\.([a-z_]+) == '([^']*)'$/.exec(item.if);
        assert.ok(condition, `Unsupported fixture condition: ${item.if}`);
        if (outputs[condition[1]]?.[condition[2]] !== condition[3]) {
          continue;
        }
      }
      const body = item.run.replaceAll(
        /\$\{\{\s*steps\.([^.]+)\.outputs\.([a-z_]+)\s*\}\}/g,
        (_, id, key) => outputs[id][key]
      );
      // The bump commit is created through the GitHub API so GitHub signs it, so
      // this fixture makes the same branch locally: the test covers the land
      // retries, and the validator above pins the API commit.
      if (/createCommitOnBranch/.test(body)) {
        const branch = outputs.bump.branch;
        git('checkout', '-b', branch);
        git('add', '.');
        git('commit', '-m', `bump ${branch}`);
        git('push', 'origin', branch);
        continue;
      }
      const result = run(
        body,
        item['working-directory'] ? join(repo, item['working-directory']) : repo
      );
      if (item.id) {
        outputs[item.id] = result;
      }
    }
    return outputs;
  };
  try {
    mkdirSync(join(repo, 'apps/mobile'), { recursive: true });
    execFileSync('git', ['init', '--bare', remote], { stdio: 'pipe' });
    git('init', '-b', 'main');
    git('config', 'user.name', 'Release Test');
    git('config', 'user.email', 'release@example.invalid');
    git('remote', 'add', 'origin', remote);
    writeFileSync(
      join(repo, 'apps/mobile/app.config.ts'),
      "export default {\n  version: '1.2.3',\n};\n"
    );
    writeFileSync(join(repo, 'apps/mobile/CHANGELOG.md'), '# Changelog\n');
    git('add', '.');
    git('commit', '-m', 'Initial app');
    const base = git('rev-parse', 'HEAD');

    const first = runBump();
    assert.equal(first.pending.open, '0');
    const branch = first.bump.branch;
    assert.equal(
      git('show', `${branch}:apps/mobile/app.config.ts`),
      "export default {\n  version: '1.2.4',\n};"
    );

    const shipped = '# Changelog\n\n## shipped build\n\n- A shipped change.\n';
    writeFileSync(join(repo, 'apps/mobile/CHANGELOG.md'), shipped);
    git('add', '.');
    git('commit', '-m', 'Document shipped build');
    git('push', 'origin', branch);
    const documented = git('rev-parse', 'HEAD');
    git('checkout', '--detach', base);
    git('branch', '-D', branch);
    const retry = runBump();
    assert.equal(retry.pending.open, '1');
    assert.equal(retry.pending.branch, branch);
    assert.equal(
      git('ls-remote', '--heads', 'origin', `refs/heads/${branch}`).split(/\s/)[0],
      documented
    );
    assert.equal(git('show', `${documented}:apps/mobile/CHANGELOG.md`), shipped.trim());

    assert.throws(
      () => runBump(first.pending),
      error => error.status === 1 && /non-fast-forward|fetch first/.test(error.stderr.toString())
    );
    assert.equal(
      git('ls-remote', '--heads', 'origin', `refs/heads/${branch}`).split(/\s/)[0],
      documented
    );

    git('remote', 'set-url', 'origin', join(work, 'missing.git'));
    assert.throws(
      () => runBump(),
      error =>
        error.status === 128 &&
        /missing\.git.*does not appear to be a git repository/.test(error.stderr.toString())
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('the changelog land step reports the verified head and refuses an unverified branch', () => {
  const work = mkdtempSync(join(tmpdir(), 'kilo-app-land-'));
  const output = join(work, 'output');
  const runnerTemp = join(work, 'temp');
  const branch = 'kilo-app-version-bump-1.0.13';
  const land = step(readWorkflow(), 'changelog', 'land');
  // The step runs the script from the checkout root, so each fixture repo needs
  // the real script and the shared note classification inputs copied in at the
  // same paths.
  const scriptSource = new URL('../scripts/kilo-app-release-notes.mjs', import.meta.url);
  const scriptPath = 'scripts/kilo-app-release-notes.mjs';
  const areaSource = new URL('../apps/mobile/src/components/changelog-areas.json', import.meta.url);
  const areaPath = 'apps/mobile/src/components/changelog-areas.json';
  const classifierSource = new URL(
    '../apps/mobile/src/components/changelog-note-classification.mjs',
    import.meta.url
  );
  const classifierPath = 'apps/mobile/src/components/changelog-note-classification.mjs';
  const outputs = {
    'check-changes': { version: '1.0.13', notes: '- a shipped change (#91)' },
    'bump-version': { branch },
    'build-and-submit': { ios_build: '43', android_build: '43' },
  };
  const stepEnv = Object.fromEntries(
    Object.entries(land.env ?? {}).map(([name, value]) => [
      name,
      String(value).replaceAll(
        /\$\{\{\s*needs\.([^.]+)\.outputs\.([a-z_]+)\s*\}\}/g,
        (_, job, key) => outputs[job][key]
      ),
    ])
  );
  const git = (cwd, args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

  // A repository whose main carries the app, the script and a conforming
  // version-bump branch; `extra` adds one more commit to that branch.
  const makeRepo = (name, extra) => {
    const repo = join(work, name);
    const remote = join(work, `${name}-remote.git`);
    execFileSync('git', ['init', '-q', '--bare', remote], { stdio: 'pipe' });
    execFileSync('git', ['clone', '-q', remote, repo], { stdio: 'pipe' });
    git(repo, ['config', 'user.name', 'Release Test']);
    git(repo, ['config', 'user.email', 'release@example.invalid']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    mkdirSync(join(repo, 'apps/mobile'), { recursive: true });
    mkdirSync(join(repo, 'apps/mobile/src/components'), { recursive: true });
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    copyFileSync(scriptSource, join(repo, scriptPath));
    copyFileSync(areaSource, join(repo, areaPath));
    copyFileSync(classifierSource, join(repo, classifierPath));
    writeFileSync(join(repo, 'apps/mobile/CHANGELOG.md'), '# Kilo App Changelog\n\nprose\n');
    writeFileSync(join(repo, 'apps/mobile/app.config.ts'), "  version: '1.0.12',\n");
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'chore: seed']);
    git(repo, ['branch', '-M', 'main']);
    git(repo, ['push', '-q', 'origin', 'main']);

    git(repo, ['checkout', '-q', '-b', branch]);
    writeFileSync(join(repo, 'apps/mobile/app.config.ts'), "  version: '1.0.13',\n");
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'chore(kilo-app): bump version to 1.0.13']);
    if (extra) {
      mkdirSync(join(repo, 'apps/mobile/src'), { recursive: true });
      writeFileSync(join(repo, 'apps/mobile/src/a.ts'), 'export const a = 1;\n');
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-q', '-m', 'feat(kilo-app): extra change']);
    }
    git(repo, ['push', '-q', 'origin', branch]);
    git(repo, ['checkout', '-q', 'main']);
    const tip = () => git(remote, ['rev-parse', `refs/heads/${branch}`]);
    return { repo, remote, tip };
  };

  const runLand = repo => {
    writeFileSync(output, '');
    try {
      execFileSync('bash', ['-e', '-o', 'pipefail', '-c', land.run], {
        cwd: repo,
        env: {
          ...process.env,
          ...stepEnv,
          GITHUB_OUTPUT: output,
          RUNNER_TEMP: runnerTemp,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      return { status: 0, stderr: '' };
    } catch (error) {
      return { status: error.status, stderr: error.stderr.toString() };
    }
  };

  try {
    mkdirSync(runnerTemp, { recursive: true });

    const conforming = makeRepo('conforming', false);
    const before = conforming.tip();
    const landed = runLand(conforming.repo);
    assert.equal(landed.status, 0, landed.stderr);
    const published = Object.fromEntries(
      readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => line.split('='))
    );
    assert.equal(published.landed, 'true');
    assert.match(published.head ?? '', /^[0-9a-f]{40}$/);
    assert.equal(published.head, conforming.tip());
    assert.notEqual(published.head, before);
    const files = (published.files ?? '').split(', ');
    assert.equal(files.length, 2, `expected two files, got ${published.files}`);
    assert.deepEqual(
      [...files].sort(),
      ['apps/mobile/CHANGELOG.md', 'apps/mobile/app.config.ts'].sort()
    );

    const unverified = makeRepo('unverified', true);
    const unverifiedTip = unverified.tip();
    const refused = runLand(unverified.repo);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /refusing to land ## 1\.0\.13 \(build 43\)/);
    assert.match(refused.stderr, /apps\/mobile\/src\/a\.ts/);
    assert.doesNotMatch(readFileSync(output, 'utf8'), /^landed=true$/m);
    assert.equal(unverified.tip(), unverifiedTip);
    // The refused section is carried, not dropped, so the next build can write
    // it above its own.
    git(unverified.repo, ['fetch', '-q', 'origin', 'kilo-app-changelog-pending']);
    const carried = git(unverified.repo, ['show', 'FETCH_HEAD:apps/mobile/CHANGELOG.pending.md']);
    assert.match(carried, /## 1\.0\.13 \(build 43\)/);
    assert.match(carried, /- a shipped change \(#91\)/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// A merge that touches only app-local tools or docs changes no app byte, and
// every submission it starts spends one of the capped App Store Connect
// uploads. The decision is the step's own shell, so run that shell on fixture
// ranges and read what it publishes.
test('an app-local tooling or docs range does not release', () => {
  const work = mkdtempSync(join(tmpdir(), 'kilo-app-changes-'));
  const repo = join(work, 'repo');
  const output = join(work, 'output');
  const envFile = join(work, 'env');
  const check = step(readWorkflow(), 'check-changes', 'check');
  const env = {
    ...process.env,
    GITHUB_ENV: envFile,
    GITHUB_OUTPUT: output,
    GITHUB_EVENT_NAME: 'schedule',
  };
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: repo,
      env,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  const write = (rel, body = 'fixture\n') => {
    mkdirSync(join(repo, rel.slice(0, rel.lastIndexOf('/'))), { recursive: true });
    writeFileSync(join(repo, rel), body);
  };
  const commit = message => {
    git('add', '-A');
    git('commit', '-qm', message);
  };
  const decide = () => {
    writeFileSync(output, '');
    execFileSync('bash', ['-e', '-o', 'pipefail', '-c', check.run], {
      cwd: repo,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const published = Object.fromEntries(
      readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => {
          const at = line.indexOf('=');
          return [line.slice(0, at), line.slice(at + 1)];
        })
    );
    return published.should_build;
  };

  try {
    execFileSync('git', ['init', '-q', '-b', 'main', repo], { stdio: 'pipe' });
    git('config', 'user.name', 'Release Test');
    git('config', 'user.email', 'release@example.invalid');
    write('apps/mobile/app.config.ts', "export default {\n  version: '1.2.3',\n};\n");
    write('apps/mobile/package.json', '{}\n');
    write('apps/mobile/src/components/composer.tsx', 'export const A = 1;\n');
    write('apps/mobile/.oxlintrc.json', '{}\n');
    write('apps/mobile/.oxlintrc.i18n.json', '{}\n');
    write('apps/mobile/vitest.config.ts', 'export default {};\n');
    write('apps/mobile/vitest.setup.ts', 'export const setup = 1;\n');
    write('apps/mobile/scripts/assert-theme-colors.mjs', '// initial\n');
    write('apps/mobile/tools/sync-i18n-assets.mjs', '// initial\n');
    write('apps/mobile/e2e/github-api-stub/server.mjs', '// initial\n');
    write('apps/mobile/AGENTS.md', '# Initial\n');
    write('apps/mobile/README.md', '# Initial\n');
    write('apps/mobile/CHANGELOG.md', '# Changelog\n');
    write('packages/trpc/src/router.ts', 'export const R = 1;\n');
    commit('Fixture app');
    git('tag', 'kilo-app-release/1.0.0');
    const released = git('rev-parse', 'HEAD');
    const reset = () => git('reset', '-q', '--hard', released);

    assert.equal(decide(), 'false', 'an unchanged range must not release');

    for (const [rel, body] of [
      ['apps/mobile/.oxlintrc.json', '{ "rules": { "a": 1 } }\n'],
      ['apps/mobile/.oxlintrc.i18n.json', '{ "rules": { "a": 1 } }\n'],
      ['apps/mobile/vitest.config.ts', 'export default { test: {} };\n'],
      ['apps/mobile/vitest.setup.ts', 'export const setup = 2;\n'],
      ['apps/mobile/src/components/composer.test.ts', 'export const t = 1;\n'],
      ['apps/mobile/src/components/chat/message.mounted.test.tsx', 'export const t = 1;\n'],
      ['apps/mobile/scripts/assert-theme-colors.mjs', '// changed\n'],
      ['apps/mobile/e2e/github-api-stub/server.mjs', '// changed\n'],
      ['apps/mobile/AGENTS.md', '# Changed\n'],
      ['apps/mobile/README.md', '# Changed\n'],
      ['apps/mobile/src/lib/lifecycle.md', '# Nested docs\n'],
      ['apps/mobile/CHANGELOG.md', '# Changelog\n\n## next\n'],
    ]) {
      write(rel, body);
      commit(`App-local: ${rel}`);
      assert.equal(decide(), 'false', `${rel} alone must not release`);
      reset();
    }

    write('apps/mobile/vitest.setup.ts', 'export const setup = 3;\n');
    write('apps/mobile/AGENTS.md', '# Also changed\n');
    write('apps/mobile/src/lib/only-tested.test.ts', 'export const t = 2;\n');
    commit('App-local only, three families');
    assert.equal(decide(), 'false', 'app-local files together must not release');
    reset();

    for (const [rel, body] of [
      ['apps/mobile/src/components/composer.tsx', 'export const A = 2;\n'],
      ['apps/mobile/package.json', '{ "dependencies": { "x": "1.0.0" } }\n'],
      ['apps/mobile/tools/sync-i18n-assets.mjs', '// changed\n'],
      ['packages/trpc/src/router.ts', 'export const R = 2;\n'],
      [
        'apps/mobile/app.config.ts',
        "export default {\n  version: '1.2.3',\n  name: 'kilo-app',\n};\n",
      ],
    ]) {
      write(rel, body);
      commit(`App change: ${rel}`);
      assert.equal(decide(), 'true', `${rel} must release`);
      reset();
    }

    write('apps/mobile/.oxlintrc.json', '{ "rules": { "b": 2 } }\n');
    write('apps/mobile/src/components/composer.tsx', 'export const A = 3;\n');
    commit('App-local beside a source change');
    assert.equal(decide(), 'true', 'a source change releases beside an app-local one');
    reset();

    write('apps/mobile/app.config.ts', "export default {\n  version: '1.2.4',\n};\n");
    commit('Version line only');
    assert.equal(decide(), 'false', 'the version bump alone must not release');
    reset();

    write('apps/mobile/app.config.ts', "export default {\n  version: '1.2.4', extra: true,\n};\n");
    commit('Tampered version line');
    assert.equal(
      decide(),
      'true',
      'extra changes on the version line must not be treated as a pure version bump'
    );
    reset();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// The change-detection diff is the only list of paths a release can submit: the
// schedule carries no paths filter. Every positive pathspec is read strictly, so
// an entry this parser cannot understand fails the check instead of being
// skipped, and each one must be inside kilo-app CI's change detection.
function releasePathPrefixes(workflow) {
  const check = step(workflow, 'check-changes', 'check');
  const block = /git diff --name-only[\s\S]*?\)\n/.exec(check.run);
  assert.ok(block, 'check-changes: the change detection diff is missing');
  const tokens = block[0]
    .replace(/\\\n/g, ' ') // join the shell line continuations
    .trimEnd()
    .replace(/\)$/, '') // the command substitution's closing paren
    .split(/\s+/);
  const at = tokens.indexOf('--');
  assert.ok(at >= 0, 'the change detection diff must list its pathspec after --');
  const prefixes = [];
  for (const token of tokens.slice(at + 1)) {
    const unquoted = token.replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1');
    if (unquoted.startsWith(':(exclude')) continue;
    assert.match(
      unquoted,
      /^[A-Za-z0-9.*_-][A-Za-z0-9.*_/-]*\/$/,
      `the release pathspec must be a tracked directory: ${token}`
    );
    prefixes.push(unquoted);
  }
  assert.ok(prefixes.length > 0, 'the release must track the app paths');
  return prefixes;
}

function validateReleasePathCoverage(workflow, ciWorkflow) {
  const detect = ciWorkflow.jobs['mobile-changes'].steps.find(item => item.id === 'detect');
  assert.ok(detect, 'kilo-app CI must detect the mobile changes');
  for (const pattern of releasePathPrefixes(workflow)) {
    const prefix = pattern.replace(/\/$/, '');
    const explicit = new RegExp(`\\^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`).test(
      detect.run
    );
    if (explicit) continue;
    if (prefix === 'packages/trpc') {
      assert.ok(
        detect.run.includes('scripts/affected-workspaces.mjs') &&
          detect.run.includes('--also-omit-reader-edge apps/mobile:packages/trpc'),
        'packages/trpc/ must select the app through the workspace selector; its trpc_only push run skips every shard, so the release is not reused and runs its own suite'
      );
      continue;
    }
    assert.fail(
      `kilo-app CI must run the suite for ${pattern}: the release reuses that run instead of executing the suite`
    );
  }
}

test('every path that triggers a release is inside kilo-app CI change detection', () => {
  const ci = load(readFileSync(new URL(`../${ciWorkflowPath}`, import.meta.url), 'utf8'));
  validateReleasePathCoverage(readWorkflow(), ci);
});

test('the release path coverage check rejects an uncovered or unparseable pathspec', () => {
  const ci = load(readFileSync(new URL(`../${ciWorkflowPath}`, import.meta.url), 'utf8'));
  const inject = entry => {
    const workflow = readWorkflow();
    const check = step(workflow, 'check-changes', 'check');
    check.run = check.run.replace(/-- \\\n/, `-- \\\n  ${entry} \\\n`);
    return workflow;
  };
  // A tracked directory the CI detection does not name.
  assert.throws(
    () => validateReleasePathCoverage(inject('packages/other/'), ci),
    /kilo-app CI must run the suite for packages\/other\//
  );
  // The same path quoted is parsed, not skipped.
  assert.throws(
    () => validateReleasePathCoverage(inject("'packages/other/'"), ci),
    /kilo-app CI must run the suite for packages\/other\//
  );
  // A pathspec that is not a tracked directory cannot pass unread.
  assert.throws(
    () => validateReleasePathCoverage(inject("'packages/other/**'"), ci),
    /must be a tracked directory/
  );
  // The final pathspec carries no trailing backslash; it is parsed too.
  const last = readWorkflow();
  const check = step(last, 'check-changes', 'check');
  check.run = check.run.replace(
    "':(exclude)apps/mobile/vitest*.ts')",
    "':(exclude)apps/mobile/vitest*.ts' \\\n  packages/other/)"
  );
  assert.ok(check.run.includes('packages/other/)'), 'the fixture must place the final pathspec');
  assert.throws(
    () => validateReleasePathCoverage(last, ci),
    /kilo-app CI must run the suite for packages\/other\//
  );
  // A covered path injected the same way passes: the check can both fail and pass.
  assert.doesNotThrow(() => validateReleasePathCoverage(inject('packages/trpc/'), ci));
  const withoutProbe = load(readFileSync(new URL(`../${ciWorkflowPath}`, import.meta.url), 'utf8'));
  const detect = withoutProbe.jobs['mobile-changes'].steps.find(item => item.id === 'detect');
  detect.run = detect.run.replace('--also-omit-reader-edge apps/mobile:packages/trpc', '');
  assert.throws(
    () => validateReleasePathCoverage(readWorkflow(), withoutProbe),
    /packages\/trpc\/ must select the app through the workspace selector; its trpc_only push run skips every shard, so the release is not reused/
  );
});

test('the mobile build tooling runs the EAS CLI the workspace installs', () => {
  validateEasCli(
    readWorkflow(),
    readJson(mobilePackagePath),
    readJson(easConfigPath),
    readLockfile()
  );
});
// The one step that opens the version-bump PR. It lives in open-pr, never in
// the job that runs repository code.
function openPrStep(workflow) {
  const job = workflow.jobs['open-pr'];
  assert.ok(job, 'the open-pr job is missing');
  const create = job.steps.find(item => /\bgh pr create\b/.test(item.run ?? ''));
  assert.ok(create, 'open-pr must hold the gh pr create step');
  return create;
}

const mutations = {
  'change detection keeps CHANGELOG.md': workflow => {
    const check = step(workflow, 'check-changes', 'check');
    check.run = check.run.replace(" ':(exclude)apps/mobile/CHANGELOG.md'", '');
  },
  'change detection releases on app-local tooling': workflow => {
    const check = step(workflow, 'check-changes', 'check');
    check.run = check.run.replace(" ':(exclude,glob)apps/mobile/**/*.test.tsx'", '');
  },
  'LAST_TAG is computed after the manual override': workflow => {
    const check = step(workflow, 'check-changes', 'check');
    const lines = check.run.split('\n');
    const index = lines.findIndex(line => line.includes('LAST_TAG=$(git tag'));
    lines.push(...lines.splice(index, 1));
    check.run = lines.join('\n');
  },
  'the submitted version is not printed': workflow => {
    const check = step(workflow, 'check-changes', 'check');
    check.run = check.run.replace('version=$VERSION', 'value=$VERSION');
  },
  'the allowed output is dropped': workflow => {
    delete workflow.jobs['check-changes'].outputs.allowed;
  },
  'the version output is dropped': workflow => {
    delete workflow.jobs['check-changes'].outputs.version;
  },
  'the notes output is dropped': workflow => {
    delete workflow.jobs['check-changes'].outputs.notes;
  },
  'the notes step loses the body subcommand': workflow => {
    const notes = step(workflow, 'check-changes', 'notes');
    notes.run = notes.run.replaceAll(
      'kilo-app-release-notes.mjs body',
      'kilo-app-release-notes.mjs render'
    );
  },
  'the notes step loses the heredoc': workflow => {
    const notes = step(workflow, 'check-changes', 'notes');
    notes.run = notes.run.replace('notes<<NOTES_EOF', 'notes=');
  },
  'the cap is raised': workflow => {
    const cap = step(workflow, 'check-changes', 'cap');
    cap.run = cap.run.replace('--cap 10', '--cap 100');
  },
  'the cap step ignores the allowed line': workflow => {
    const cap = step(workflow, 'check-changes', 'cap');
    cap.run = cap.run.replace('^allowed=', '^xallowed=');
  },
  'the cap output is not published': workflow => {
    const cap = step(workflow, 'check-changes', 'cap');
    cap.run = cap.run.replace(' >> "$GITHUB_OUTPUT"', '');
  },
  'the cap counts release tags instead of upload markers': workflow => {
    const cap = step(workflow, 'check-changes', 'cap');
    cap.run = cap.run.replace('--prefix kilo-app-upload/', '--prefix kilo-app-release/');
  },
  'the build runs without a status function': workflow => {
    const job = workflow.jobs['build-and-submit'];
    job.if = job.if.replace('!cancelled() && ', '');
  },
  'the build ignores a failed preflight': workflow => {
    const job = workflow.jobs['build-and-submit'];
    job.if = job.if.replace("needs.preflight.result == 'success' && ", '');
  },
  'the build ignores a failed validation': workflow => {
    const job = workflow.jobs['build-and-submit'];
    job.if = job.if.replace("needs.validate.result == 'success' && ", '');
  },
  'the build drops the validation gate': workflow => {
    const job = workflow.jobs['build-and-submit'];
    job.needs = job.needs.filter(need => need !== 'validate');
  },
  'the release keeps a stored-secret fallback': workflow => {
    const consumer = workflow.jobs.preflight.steps.find(item => item.env?.EXPO_TOKEN);
    consumer.env.EXPO_TOKEN = '${{ steps.sts.outputs.EXPO_TOKEN || secrets.EXPO_TOKEN }}';
  },
  'the release falls back when the STS read fails': workflow => {
    const read = workflow.jobs['build-and-submit'].steps.find(item => item.id === 'sts');
    read['continue-on-error'] = true;
  },
  'the install job may read the bundle': workflow => {
    workflow.jobs['app-workspace'].permissions['id-token'] = 'write';
  },
  'validate drops its dependency': workflow => {
    delete workflow.jobs.validate.needs;
  },
  'the identity step runs after the store upload': workflow => {
    const steps = workflow.jobs['build-and-submit'].steps;
    const index = steps.findIndex(item => item.id === 'identity');
    steps.push(...steps.splice(index, 1));
  },
  'the identity step loses the identity subcommand': workflow => {
    const identity = step(workflow, 'build-and-submit', 'identity');
    identity.run = identity.run.replace(
      'kilo-app-release-notes.mjs identity',
      'kilo-app-release-notes.mjs read'
    );
  },
  'the identity step loses its ios_build output': workflow => {
    delete workflow.jobs['build-and-submit'].outputs.ios_build;
  },
  'the identity step loses its android_build output': workflow => {
    delete workflow.jobs['build-and-submit'].outputs.android_build;
  },
  'the iOS upload marker is dropped': workflow => {
    const steps = workflow.jobs['build-and-submit'].steps;
    steps.splice(
      steps.findIndex(item => /kilo-app-upload\//.test(item.run ?? '')),
      1
    );
  },
  'the iOS upload marker is pushed after Submit Android': workflow => {
    const steps = workflow.jobs['build-and-submit'].steps;
    const index = steps.findIndex(item => /kilo-app-upload\//.test(item.run ?? ''));
    const [marker] = steps.splice(index, 1);
    const android = steps.findIndex(item => item.name === 'Submit Android');
    steps.splice(android + 1, 0, marker);
  },
  'the iOS upload marker is pushed after Submit iOS': workflow => {
    const steps = workflow.jobs['build-and-submit'].steps;
    const index = steps.findIndex(item => /kilo-app-upload\//.test(item.run ?? ''));
    const [marker] = steps.splice(index, 1);
    const ios = steps.findIndex(item => item.name === 'Submit iOS');
    steps.splice(ios + 1, 0, marker);
  },
  'the iOS upload marker is not annotated': workflow => {
    const marker = workflow.jobs['build-and-submit'].steps.find(item =>
      /kilo-app-upload\//.test(item.run ?? '')
    );
    marker.run = marker.run.replace('git tag -a "$MARKER" -m "$MARKER"', 'git tag "$MARKER"');
  },
  'the iOS upload marker has no tagger identity': workflow => {
    const marker = workflow.jobs['build-and-submit'].steps.find(item =>
      /kilo-app-upload\//.test(item.run ?? '')
    );
    marker.run = marker.run.replace(/^\s*git config user\.(name|email).*\n/gm, '');
  },
  'the iOS upload marker is not unique per run': workflow => {
    const marker = workflow.jobs['build-and-submit'].steps.find(item =>
      /kilo-app-upload\//.test(item.run ?? '')
    );
    marker.run = marker.run.replace(
      '${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}',
      '${GITHUB_RUN_ATTEMPT}'
    );
  },
  'bump-version drops its branch output': workflow => {
    delete workflow.jobs['bump-version'].outputs.branch;
  },
  'the created branch is not recorded': workflow => {
    const bump = step(workflow, 'bump-version', 'bump');
    bump.run = bump.run.replace('branch=kilo-app-version-bump-$NEW', '');
  },
  'changelog drops build-and-submit': workflow => {
    workflow.jobs.changelog.needs = workflow.jobs.changelog.needs.filter(
      need => need !== 'build-and-submit'
    );
  },
  'bump-version opens the PR itself': workflow => {
    workflow.jobs['bump-version'].steps.push({
      name: 'Open bump PR',
      run: 'gh pr create --base main --title x --body y',
    });
  },
  'the PR is opened before the section lands': workflow => {
    const open = workflow.jobs['open-pr'];
    open.needs = (open.needs ?? []).filter(need => need !== 'changelog');
  },
  'the PR is opened even when the section did not land': workflow => {
    const open = workflow.jobs['open-pr'];
    open.if = open.if.replace("needs.changelog.outputs.landed == 'true' && ", '');
  },
  'the PR is never refreshed when one is open': workflow => {
    const pr = openPrStep(workflow);
    pr.run = pr.run.replace('gh pr edit "$PR" --body-file', 'true "$PR" --body-file');
  },
  'the PR is opened on the checked-out commit': workflow => {
    const pr = openPrStep(workflow);
    pr.run = pr.run.replace(/(gh pr create[\s\S]*?)--head "\$BRANCH" \\\n/, '$1');
  },
  'the PR lookup keeps any branch head': workflow => {
    const pr = openPrStep(workflow);
    pr.run = pr.run.replace('--json number,isCrossRepository', '--json number');
  },
  'the PR lookup keeps a cross-repository PR': workflow => {
    const pr = openPrStep(workflow);
    pr.run = pr.run.replace('select(.isCrossRepository | not)', 'select(true)');
  },
  'the changelog drops the pending carry': workflow => {
    const write = workflow.jobs.changelog.steps.find(item =>
      /kilo-app-release-notes\.mjs write/.test(item.run ?? '')
    );
    write.run = write.run.replace('--pending "$PENDING"', '');
  },
  'the changelog does not report whether the section landed': workflow => {
    const write = workflow.jobs.changelog.steps.find(item =>
      /kilo-app-release-notes\.mjs write/.test(item.run ?? '')
    );
    write.run = write.run.replace(
      'echo "landed=true" >> "$GITHUB_OUTPUT"',
      'echo "landed=yes" >> "$GITHUB_OUTPUT"'
    );
  },
  'the changelog does not receive the branch as an environment value': workflow => {
    delete workflow.jobs.changelog.steps.find(item => item.env?.BRANCH).env.BRANCH;
  },
  'the changelog branch is interpolated into the shell': workflow => {
    const write = workflow.jobs.changelog.steps.find(item =>
      /kilo-app-release-notes\.mjs write/.test(item.run ?? '')
    );
    write.run = write.run.replace(
      '--land "origin:$BRANCH"',
      '--land "origin:${{ needs.bump-version.outputs.branch }}"'
    );
  },
  'the changelog accepts any branch': workflow => {
    const write = workflow.jobs.changelog.steps.find(item =>
      /kilo-app-release-notes\.mjs write/.test(item.run ?? '')
    );
    write.run = write.run.replace(
      "grep -qE '^kilo-app-version-bump-[0-9.]+$'",
      "grep -qE '^kilo-app-version-bump-'"
    );
  },
  'the changelog section lands on main': workflow => {
    const write = workflow.jobs.changelog.steps.find(item =>
      /kilo-app-release-notes\.mjs write/.test(item.run ?? '')
    );
    write.run = write.run.replace('--land "origin:$BRANCH"', '--land "origin:main"');
  },
  'the schedule is removed': workflow => {
    delete workflow.on.schedule;
  },
  'push trigger is re-added': workflow => {
    workflow.on.push = { branches: ['main'] };
  },
  'schedule reverts to hourly': workflow => {
    workflow.on.schedule = [{ cron: '41 * * * *' }];
  },
  'schedule runs once a day': workflow => {
    workflow.on.schedule = [{ cron: '41 6 * * *' }];
  },
  'schedule runs at the top of the hour': workflow => {
    workflow.on.schedule = [{ cron: '0 6,18 * * *' }];
  },
  'schedule hours are shifted': workflow => {
    workflow.on.schedule = [{ cron: '41 7,19 * * *' }];
  },
  'a second schedule entry is added': workflow => {
    workflow.on.schedule = [{ cron: '41 6,18 * * *' }, { cron: '41 6,18 * * *' }];
  },
  'an unexpected trigger is added': workflow => {
    workflow.on.pull_request = {};
  },
  'the schedule gains a timezone override': workflow => {
    workflow.on.schedule = [{ cron: '41 6,18 * * *', timezone: 'Europe/Belgrade' }];
  },
  'the schedule hours are uneven': workflow => {
    workflow.on.schedule = [{ cron: '41 6,7 * * *' }];
  },
  'top-level workflow grants contents write': workflow => {
    workflow.permissions = { contents: 'write' };
  },
  'validate receives write permission': workflow => {
    workflow.jobs.validate.permissions = { contents: 'write' };
  },
};

for (const jobName of ['validate', 'preflight', 'build-and-submit', 'bump-version']) {
  mutations[`${jobName} ignores the upload cap`] = workflow => {
    const job = workflow.jobs[jobName];
    job.if = job.if.replace(" && needs.check-changes.outputs.allowed == 'true'", '');
  };
}

for (const [name, mutate] of Object.entries(mutations)) {
  test(`the release workflow validator rejects: ${name}`, () => {
    const workflow = readWorkflow();
    mutate(workflow);
    assert.throws(() => validate(workflow), assert.AssertionError);
  });
}

const toolchainMutations = {
  'a mobile script calls another binary': ({ mobilePackage }) => {
    mobilePackage.scripts.build = mobilePackage.scripts.build.replace(/^eas /, 'eas-cli ');
  },
  'eas.json selects another CLI version': ({ mobilePackage, easConfig }) => {
    easConfig.cli.version = `${mobilePackage.devDependencies['eas-cli']}.1`;
  },
  'eas-cli is declared as a range': ({ mobilePackage }) => {
    mobilePackage.devDependencies['eas-cli'] = `^${mobilePackage.devDependencies['eas-cli']}`;
  },
  'a workflow step calls the CLI directly': ({ workflow }) => {
    const build = workflow.jobs['build-and-submit'].steps.find(item =>
      /\beas build\b/.test(item.run ?? '')
    );
    build.run = build.run.replace('./node_modules/.bin/eas build', 'eas build');
  },
  'a workflow step bypasses the installed CLI': ({ workflow, mobilePackage }) => {
    const build = workflow.jobs['build-and-submit'].steps.find(item =>
      /\beas build\b/.test(item.run ?? '')
    );
    build.run = build.run.replace(
      './node_modules/.bin/eas build',
      `pnpx eas-cli@${mobilePackage.devDependencies['eas-cli']} build`
    );
  },
  'a mobile script bypasses the installed CLI': ({ mobilePackage }) => {
    mobilePackage.scripts.build = `pnpx eas-cli@${mobilePackage.devDependencies['eas-cli']} ${mobilePackage.scripts.build}`;
  },
  'the lockfile records another CLI version': ({ lockfile }) => {
    lockfile.importers['apps/mobile'].devDependencies['eas-cli'].version = '24.8.0';
  },
  'the lockfile records a range for the CLI': ({ lockfile, mobilePackage }) => {
    lockfile.importers['apps/mobile'].devDependencies['eas-cli'].specifier =
      `^${mobilePackage.devDependencies['eas-cli']}`;
  },
  'the lockfile drops the CLI package': ({ lockfile, mobilePackage }) => {
    delete lockfile.packages[`eas-cli@${mobilePackage.devDependencies['eas-cli']}`];
  },
};

for (const [name, mutate] of Object.entries(toolchainMutations)) {
  test(`the mobile toolchain validator rejects: ${name}`, () => {
    const workflow = readWorkflow();
    const mobilePackage = readJson(mobilePackagePath);
    const easConfig = readJson(easConfigPath);
    const lockfile = readLockfile();
    mutate({ workflow, mobilePackage, easConfig, lockfile });
    assert.throws(
      () => validateEasCli(workflow, mobilePackage, easConfig, lockfile),
      assert.AssertionError
    );
  });
}

test('the changelog history workflow rewrites through the mint and opens a PR', () => {
  const history = load(
    readFileSync(
      new URL('../.github/workflows/kilo-app-changelog-history.yml', import.meta.url),
      'utf8'
    )
  );
  assert.ok(history.on.workflow_dispatch !== undefined, 'the rewrite must be manual only');
  assert.equal(history.on.push, undefined, 'a push must never rewrite the shipped notes');
  const job = history.jobs.rewrite;
  assert.equal(job.permissions.contents, 'write');
  assert.equal(job.permissions['pull-requests'], undefined, 'the rewrite holds no PR scope');
  assert.equal(job.permissions.issues, undefined);
  assert.equal(job.permissions['id-token'], 'write');
  assert.equal(job.environment.name, 'release-catalog-notes');
  assert.match(job.if, /github\.ref == 'refs\/heads\/main'/);
  const jobSteps = job.steps;
  const mint = jobSteps.find(item => item.id === 'mint');
  assert.ok(mint, 'the history workflow must mint its own token');
  assert.equal(mint['continue-on-error'], true);
  assert.equal(mint.if, undefined);
  assert.equal(mint.env, undefined, 'the mint reads no shared secret');
  assert.equal(mint.run, 'bash scripts/ci/mcp-catalog-token.sh');

  const rewrite = jobSteps.find(item =>
    item.run?.includes('kilo-app-changelog-rewrite-history.mjs')
  );
  assert.ok(rewrite, 'the history workflow must run the rewrite script');
  assert.equal(rewrite.env.KILO_CHANGELOG_API_KEY, '${{ steps.mint.outputs.token }}');
  assert.match(
    rewrite.run,
    /env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL/
  );
  // A partial rewrite (exit 3) is recorded and the PR step still lands what it
  // has; any other failure code fails the job before the PR is opened.
  assert.match(rewrite.run, /set \+e/, 'the rewrite step must read the exit code itself');
  assert.match(rewrite.run, /status=\$\{PIPESTATUS\[0\]\}/);
  assert.match(rewrite.run, /\[ "\$status" -ne 3 \][\s\S]*exit "\$status"/);
  assert.match(rewrite.run, />> "\$GITHUB_STEP_SUMMARY"/);

  // The PR is opened by a job that runs no repository code and mints its own
  // token: a job output drops a masked value, so the token cannot cross jobs.
  assert.equal(
    jobSteps.some(item => /\bgh pr create\b/.test(item.run ?? '')),
    false,
    'the rewrite job must not open the PR'
  );
  assert.ok(
    jobSteps.indexOf(mint) < jobSteps.indexOf(rewrite),
    'the history workflow must mint, then rewrite'
  );
  // cloud main requires signed commits: the rewrite branch is a commit GitHub
  // creates through the API, never a forced push of a local object.
  const rewriteCommit = jobSteps.find(item => /createCommitOnBranch/.test(item.run ?? ''));
  assert.ok(rewriteCommit, 'the rewrite must create its commit through the GitHub API');
  assert.equal(rewriteCommit.env.GH_TOKEN, '${{ secrets.GITHUB_TOKEN }}');
  assert.match(rewriteCommit.run, /repositoryNameWithOwner: \$repository/);
  assert.match(rewriteCommit.run, /expectedHeadOid: \$parent/);
  assert.match(rewriteCommit.run, /git\/refs\/heads\/\$BRANCH/, 'the branch is replaced at main');
  assert.doesNotMatch(rewriteCommit.run, /\bgit (?:push|commit)\b/);
  const openJob = history.jobs['open-pr'];
  assert.ok(openJob, 'the history workflow needs an open-pr job');
  assert.deepEqual(openJob.needs, ['rewrite']);
  assert.equal(openJob.environment.name, 'kilo-app-changelog-pr');
  assert.equal(openJob.permissions['id-token'], 'write');
  assert.equal(openJob.permissions['pull-requests'], 'write');
  assert.equal(openJob.permissions.issues, 'write');
  assert.equal(
    openJob.steps.some(item => item.uses === './.github/actions/sts-bundle'),
    false,
    'open-pr mints its token directly from STS'
  );
  const appMint = openJob.steps.find(
    item => item.uses === './.github/actions/sts-github-app-token'
  );
  assert.ok(appMint, 'open-pr must mint its PR token from STS');
  assert.equal(appMint.if, undefined, 'the STS mint has no legacy arm in this workflow');
  assert.equal(appMint.with.repositories, 'Kilo-Org/cloud');
  assert.equal(appMint.with.permissions.trim(), 'contents: read\npull_requests: write');
  for (const item of openJob.steps) {
    assert.doesNotMatch(
      item.run ?? '',
      /\b(?:pnpm|npm|npx|yarn|node|bun)\b/,
      `open-pr must run no repository code: ${item.name}`
    );
  }
  const open = openJob.steps.find(item => /\bgh pr create\b/.test(item.run ?? ''));
  assert.ok(open, 'the history workflow must open the changelog PR');
  assert.equal(open.env.PR_TOKEN, '${{ steps.token.outputs.token }}');
  assert.match(open.run, /apps\/mobile\/CHANGELOG\.md/);
  assert.match(open.run, /GH_TOKEN="\$PR_TOKEN" gh pr create[\s\S]*?--head "\$BRANCH"/);
  assert.match(open.run, /gh pr edit "\$PR_URL" --add-assignee iscekic/);
  assert.match(
    open.run,
    /git ls-remote --exit-code --heads origin "refs\/heads\/\$BRANCH" > \/dev\/null \|\| status=\$\?/,
    'the branch lookup captures the exit status'
  );
  assert.match(open.run, /if \[ "\$status" -eq 2 \]/, 'only a missing ref means nothing to land');
  assert.match(
    open.run,
    /\[ "\$status" -eq 0 \] \|\| exit "\$status"/,
    'a lookup failure fails the job instead of reporting success'
  );
});
