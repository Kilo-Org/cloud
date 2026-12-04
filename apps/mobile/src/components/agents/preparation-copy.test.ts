import { type PreparationStepSnapshot } from '@kilocode/cloud-agent-sdk';
import { beforeEach, describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import { SUPPORTED_LANGUAGES } from '@/i18n/languages';

import {
  preparationDetailText,
  preparationErrorText,
  preparationStepLabel,
  splitFailureSentence,
} from './preparation-copy';

const { t } = i18n;

function step(key: string): PreparationStepSnapshot {
  return {
    id: `phase:${key}`,
    key,
    kind: 'phase',
    label: key.replaceAll('_', ' '),
    status: 'running',
    startedAt: 1000,
    revision: 1,
  };
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

describe('preparationStepLabel', () => {
  it('names every control-plane phase in the app language', () => {
    expect(
      [
        'workspace_setup',
        'disk_check',
        'cloning',
        'branch',
        'devcontainer_setup',
        'setup_commands',
        'session_setup_commands',
        'start_commands',
        'workspace_restore',
        'workspace_backup',
        'sandbox_provision',
        'sandbox_boot',
        'snapshot_fallback',
        'kilo_server',
        'kilo_session',
        'restore_incomplete',
        'ready',
        'failed',
      ].map(key => preparationStepLabel(step(key), t))
    ).toEqual([
      'Workspace setup',
      'Disk check',
      'Repository clone',
      'Branch setup',
      'Dev container setup',
      'Running setup commands',
      'Running setup commands',
      'Running commands',
      'Workspace restore',
      'Workspace save',
      'Sandbox provisioning',
      'Sandbox start',
      'Retrying without a snapshot',
      'Kilo start',
      'Session preparation',
      'Session restore incomplete',
      'Environment ready',
      'Environment setup failed',
    ]);
  });

  it('names the stage as a noun, so a failed group reads as a failed step', () => {
    // The header composes this label after its own failure wording; a stage
    // named as a running process would claim the step is still in progress.
    expect(
      t('agentChat.preparation.preparationStageFailed', {
        stage: preparationStepLabel(step('sandbox_provision'), t),
      })
    ).toBe('Sandbox provisioning failed');
  });

  it('never shows a phase key the app does not know', () => {
    expect(preparationStepLabel(step('a_new_phase'), t)).toBe('Environment setup');
  });

  it('treats an inherited object member as an unknown key', () => {
    expect(preparationStepLabel(step('constructor'), t)).toBe('Environment setup');
    expect(preparationStepLabel(step('toString'), t)).toBe('Environment setup');
  });

  it('reads the label from the active catalog, not the server label', async () => {
    await i18n.changeLanguage('ja');
    expect(preparationStepLabel(step('sandbox_provision'), t)).not.toBe('Sandbox provisioning');
    expect(preparationStepLabel(step('sandbox_provision'), t)).toBe(
      i18n.getFixedT('ja')('agentChat.preparation.stepSandboxProvision')
    );
    await i18n.changeLanguage('en');
  });
});

describe('preparationDetailText', () => {
  it('matches the control plane sentences in both of their endings', () => {
    expect(preparationDetailText('Cloning repository...', t)).toBe('Cloning repository');
    expect(preparationDetailText('Cloning repository', t)).toBe('Cloning repository');
    expect(preparationDetailText('Retrying sandbox creation', t)).toBe('Retrying sandbox creation');
    expect(preparationDetailText('Warm workspace reused', t)).toBe('Warm workspace reused');
    expect(preparationDetailText('Importing session...', t)).toBe('Importing session');
    expect(preparationDetailText('Running build commands', t)).toBe('Running setup commands');
  });

  it('reads every phase whose row is now a noun as the activity it is doing', () => {
    // The row name is the stage ("Sandbox start"); the line under it says what
    // the stage is doing, so the two never read as the same label repeated.
    expect(preparationDetailText('Starting sandbox', t)).toBe('Starting sandbox');
    expect(preparationDetailText('Setting up branch', t)).toBe('Setting up branch');
    expect(preparationDetailText('Starting Kilo', t)).toBe('Starting Kilo');
  });

  it('reads a clone retry and git progress with localized numbers', async () => {
    expect(preparationDetailText('Retrying clone (attempt 2 of 3)', t)).toBe(
      'Retrying clone (attempt 2 of 3)'
    );
    expect(preparationDetailText('Cloning repository... Receiving objects: 45%', t)).toBe(
      '45% complete'
    );
    await i18n.changeLanguage('ja');
    expect(preparationDetailText('Cloning repository... Receiving objects: 45%', t)).toBe(
      i18n.getFixedT('ja')('agentChat.preparation.detailProgressPercent', { percent: '45' })
    );
    await i18n.changeLanguage('en');
  });

  it('falls back to a generic line for a sentence it has no copy for', () => {
    expect(preparationDetailText('Installing the flux capacitor', t)).toBe('Still preparing');
  });
});

describe('preparationErrorText', () => {
  it('names a route failure code', () => {
    expect(preparationErrorText('preparation_timeout', t)).toBe(
      'Environment preparation timed out'
    );
    expect(preparationErrorText('sandbox_lost', t)).toBe('The sandbox was lost');
  });

  it('names a repository access failure of a multi-repository environment, not its raw code', () => {
    expect(preparationErrorText('repository_access_failed', t)).toBe('Workspace setup failed');
  });

  it('names a GitHub credential denial by its reason and by the sentence the API returns', () => {
    const copy = 'GitHub did not issue a repository credential. Try again shortly.';
    expect(preparationErrorText('github_installation_token_rejected', t)).toBe(copy);
    expect(preparationErrorText(copy, t)).toBe(copy);
  });

  it('names an unanswered sandbox service with existing connection copy, not its raw code', () => {
    expect(preparationErrorText('sandbox_unreachable', t)).toBe('The sandbox connection was lost');
  });

  it('names the wrapper sentences a step failure carries', () => {
    expect(preparationErrorText('Setup command 2 failed', t)).toBe('Setup command 2 failed');
    expect(preparationErrorText('Setup command 1 timed out', t)).toBe('Setup command 1 timed out');
    expect(preparationErrorText('Session setup command 1 failed', t)).toBe(
      'Setup command 1 failed'
    );
    expect(preparationErrorText('Start command 3 timed out', t)).toBe('Setup command 3 timed out');
    expect(preparationErrorText('Build command 2 failed', t)).toBe('Setup command 2 failed');
  });

  it('falls back to the attempt failure title for an unknown value', () => {
    expect(preparationErrorText('clone failed', t)).toBe('Preparation failed');
  });

  it('reads a user-cancelled preparation as a stopped session, not a failure', () => {
    expect(preparationErrorText('preparation_cancelled', t)).toBe('Session stopped');
    expect(preparationErrorText('Environment preparation was stopped', t)).toBe('Session stopped');
  });
});

describe('splitFailureSentence', () => {
  it('splits a two-sentence cause into what failed and what to do', () => {
    expect(
      splitFailureSentence(
        'Container limit reached. Stop an existing container before starting another.'
      )
    ).toEqual({
      title: 'Container limit reached',
      detail: 'Stop an existing container before starting another.',
    });
  });

  it('keeps a one-sentence cause whole and never breaks at a decimal point', () => {
    expect(splitFailureSentence('Environment preparation timed out')).toEqual({
      title: 'Environment preparation timed out',
    });
    expect(splitFailureSentence('Restored 1.5 files after the retry')).toEqual({
      title: 'Restored 1.5 files after the retry',
    });
  });

  it('ends a title without a full stop, like the stage titles beside it', () => {
    expect(splitFailureSentence('The sandbox was lost.')).toEqual({
      title: 'The sandbox was lost',
    });
    expect(splitFailureSentence('Is the sandbox running? Start it again.')).toEqual({
      title: 'Is the sandbox running?',
      detail: 'Start it again.',
    });
  });

  it('breaks at the stop a script writes, not only the Latin one', () => {
    expect(splitFailureSentence('कंटेनर सीमा तक पहुँच गई। नया कंटेनर शुरू करने से पहले रोकें।')).toEqual({
      title: 'कंटेनर सीमा तक पहुँच गई',
      detail: 'नया कंटेनर शुरू करने से पहले रोकें।',
    });
    expect(splitFailureSentence('เซสชันนี้ขาดการอัปเกรดที่จำเป็น เริ่มเซสชันใหม่เพื่อดำเนินการต่อ')).toEqual({
      title: 'เซสชันนี้ขาดการอัปเกรดที่จำเป็น',
      detail: 'เริ่มเซสชันใหม่เพื่อดำเนินการต่อ',
    });
  });

  // A catalog loads on `changeLanguage`, not on `getFixedT`, so each tag is
  // activated by its own case before its sentence stops are the ones under test.
  it.each(SUPPORTED_LANGUAGES)('splits the two-sentence failure copy in %s', async tag => {
    await i18n.changeLanguage(tag);
    for (const [code, key] of [
      ['container_limit_reached', 'agentChat.preparation.errorContainerLimitReached'],
      ['credential_upgrade_required', 'agentChat.preparation.errorCredentialUpgradeRequired'],
      [
        'github_installation_token_rejected',
        'agentChat.preparation.errorGithubInstallationTokenRejected',
      ],
    ] as const) {
      const catalogValue = i18n.getResource(tag, 'translation', key);
      expect(catalogValue, `${tag} did not load its own catalog`).toBeTypeOf('string');
      const text = preparationErrorText(code, i18n.t);
      expect(text, `${tag} ${code} is not its catalog value`).toBe(catalogValue);
      const sentence = splitFailureSentence(text);
      expect(sentence.title.length, `${tag} ${code} has no headline`).toBeGreaterThan(0);
      expect(sentence.detail, `${tag} ${code} lost its second sentence`).toBeTruthy();
    }
  });
});

describe('restore-incomplete report', () => {
  it('localizes the counts, the reason words and the missing paths', () => {
    expect(
      preparationErrorText(
        'Session restore incomplete: 2 of 5 files were not restored (the patch did not apply, the file could not be written). Missing: a.ts, b.ts',
        t
      )
    ).toBe(
      '2 of 5 files were not restored (the patch did not apply, the file could not be written). Missing: a.ts, b.ts'
    );
  });

  it('summarises the paths the wrapper capped', () => {
    expect(
      preparationErrorText(
        'Session restore incomplete: 12 of 20 files were not restored (the path is outside the workspace). Missing: a.ts, b.ts and 10 more',
        t
      )
    ).toBe(
      '12 of 20 files were not restored (the path is outside the workspace). Missing: a.ts, b.ts and 10 more'
    );
  });

  it('reports an unrecognised skip reason generically', () => {
    expect(
      preparationErrorText(
        'Session restore incomplete: 1 of 5 files were not restored (binary file).',
        t
      )
    ).toBe('1 of 5 files were not restored (an unknown reason).');
  });
});

describe('cold restore progress', () => {
  it('reads the applied and total counts', () => {
    expect(preparationDetailText('Cold restore, snapshot applied, 12/20 files restored', t)).toBe(
      'Cold restore, snapshot applied, 12 of 20 files restored'
    );
  });
});
