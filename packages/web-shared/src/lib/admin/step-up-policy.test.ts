import { describe, expect, test } from '@jest/globals';
import { PRIVILEGED_ACTION_CLASSES } from '@kilocode/web-shared/lib/admin/privileged-access';
import {
  checkAdminStepUpForDeployment,
  isOperationStepUpClass,
} from '@kilocode/web-shared/lib/admin/step-up-policy';

describe('step-up policy', () => {
  test('the classes that change another account or the platform need an operation proof', () => {
    expect(PRIVILEGED_ACTION_CLASSES.filter(isOperationStepUpClass)).toEqual([
      'sensitive_write',
      'support_write',
      'worker_admin',
    ]);
  });
});

describe('checkAdminStepUpForDeployment', () => {
  test('skips every build without a Vercel deployment', () => {
    expect(checkAdminStepUpForDeployment({})).toEqual({ kind: 'skipped' });
    expect(
      checkAdminStepUpForDeployment({ ADMIN_STEP_UP_ENABLED: 'nonsense' })
    ).toEqual({ kind: 'skipped' });
  });

  test('a production build requires the literal true', () => {
    const env = { VERCEL: '1', VERCEL_ENV: 'production' };
    expect(checkAdminStepUpForDeployment(env)).toMatchObject({ kind: 'refused' });
    expect(
      checkAdminStepUpForDeployment({ ...env, ADMIN_STEP_UP_ENABLED: 'TRUE' })
    ).toMatchObject({ kind: 'refused' });
    expect(
      checkAdminStepUpForDeployment({ ...env, ADMIN_STEP_UP_ENABLED: 'true' })
    ).toEqual({ kind: 'valid' });
  });

  test('a preview build accepts unset, true and false but refuses a typo', () => {
    const env = { VERCEL: '1', VERCEL_ENV: 'preview' };
    expect(checkAdminStepUpForDeployment(env)).toEqual({ kind: 'valid' });
    expect(
      checkAdminStepUpForDeployment({ ...env, ADMIN_STEP_UP_ENABLED: 'true' })
    ).toEqual({ kind: 'valid' });
    expect(
      checkAdminStepUpForDeployment({ ...env, ADMIN_STEP_UP_ENABLED: 'false' })
    ).toEqual({ kind: 'valid' });
    expect(
      checkAdminStepUpForDeployment({ ...env, ADMIN_STEP_UP_ENABLED: 'true ' })
    ).toMatchObject({ kind: 'refused' });
  });
});
