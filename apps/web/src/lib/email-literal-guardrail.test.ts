import { join } from 'path';
import { SECURITY_EMAIL, SUPPORT_EMAIL } from '@kilocode/app-shared/support';

import {
  mailgunProviderFiles,
  productionSourceEmailFindings,
  readSharedSupportEmails,
  sharedEmailDefinitionFindings,
} from '../../../../scripts/email-literal-guardrail.mjs';

const REPOSITORY_ROOT = join(process.cwd(), '../..');

describe('email literal guardrail', () => {
  it('keeps production source email literals limited to placeholders and approved aliases', () => {
    expect(productionSourceEmailFindings(REPOSITORY_ROOT)).toEqual([]);
  });

  it('defines shared support and security emails only in the shared support module', () => {
    expect(readSharedSupportEmails(REPOSITORY_ROOT)).toEqual([SUPPORT_EMAIL, SECURITY_EMAIL]);
    expect(sharedEmailDefinitionFindings(REPOSITORY_ROOT, [SUPPORT_EMAIL, SECURITY_EMAIL])).toEqual(
      []
    );
  });

  it('keeps Mailgun provider access behind the environment-aware transport', () => {
    expect(mailgunProviderFiles(REPOSITORY_ROOT)).toEqual([
      'packages/web-shared/src/lib/email-mailgun.ts',
    ]);
  });
});
