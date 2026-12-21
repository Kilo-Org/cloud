import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { awsStackProxyEnvVersions } from '@kilocode/worker-utils/aws-stack-proxy';
import {
  renderKiloRoleCaseBlock,
  renderKiloRoleKeysBlock,
  renderTemplateUserData,
  syncKiloRoleSource,
  syncTemplateSource,
} from '../../scripts/sync-aws-proxy-env-contract.js';

const templatePath = new URL('../../deploy/aws/template.ec2.json', import.meta.url);
const kiloRolePath = new URL('../../deploy/aws/ec2-image/kilo-role', import.meta.url);

describe('stack proxy user-data env contract artifacts', () => {
  it('renders ProxyInstance UserData from the canonical versioned contract', () => {
    const templateText = readFileSync(templatePath, 'utf8');
    const template = JSON.parse(templateText);
    const rawSub = template.Resources.ProxyInstance.Properties.UserData['Fn::Base64']['Fn::Sub'][0];
    expect(rawSub).toBe(renderTemplateUserData());
    expect(syncTemplateSource(templateText)).toBe(templateText);

    const lines = rawSub.trimEnd().split('\n');
    expect(lines[0]).toBe(awsStackProxyEnvVersions.v2.header);
    expect(lines.slice(1).map(line => line.split('=')[0])).toEqual([
      ...awsStackProxyEnvVersions.v2.keys,
    ]);
  });

  it('renders the kilo-role version/key allowlist from the canonical contract', () => {
    const kiloRole = readFileSync(kiloRolePath, 'utf8');
    expect(kiloRole).toContain(renderKiloRoleKeysBlock());
    expect(kiloRole).toContain(renderKiloRoleCaseBlock());
    expect(syncKiloRoleSource(kiloRole)).toBe(kiloRole);
  });
});
