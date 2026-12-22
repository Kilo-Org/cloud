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
  it('renders both branch versions of ProxyInstance UserData from the canonical contract', () => {
    const templateText = readFileSync(templatePath, 'utf8');
    const template = JSON.parse(templateText);
    const [condition, currentBranch, overrideBranch] =
      template.Resources.ProxyInstance.Properties.UserData['Fn::If'];
    expect(condition).toBe('UsesV3ProxyEnv');
    const rawSub = currentBranch['Fn::Base64']['Fn::Sub'][0];
    expect(rawSub).toBe(renderTemplateUserData('v3'));
    expect(overrideBranch['Fn::Base64']['Fn::Sub'][0]).toBe(renderTemplateUserData('v2'));
    expect(syncTemplateSource(templateText)).toBe(templateText);

    for (const [branch, version] of [
      [rawSub, 'v3'],
      [overrideBranch['Fn::Base64']['Fn::Sub'][0], 'v2'],
    ] as const) {
      const lines = branch.trimEnd().split('\n');
      expect(lines[0]).toBe(awsStackProxyEnvVersions[version].header);
      expect(lines.slice(1).map(line => line.split('=')[0])).toEqual([
        ...awsStackProxyEnvVersions[version].keys,
      ]);
    }
  });

  it('renders the kilo-role version/key allowlist from the canonical contract', () => {
    const kiloRole = readFileSync(kiloRolePath, 'utf8');
    expect(kiloRole).toContain(renderKiloRoleKeysBlock());
    expect(kiloRole).toContain(renderKiloRoleCaseBlock());
    expect(syncKiloRoleSource(kiloRole)).toBe(kiloRole);
  });

  it('rewrites drifted ProxyInstance UserData while preserving surrounding formatting', () => {
    const driftedTemplate = `{
  "Resources": {
    "EarlierInstance": {
      "Properties": {
        "UserData": {
          "Fn::Base64": {
            "Fn::Sub": [
              "keep-me",
              { "Keep": "yes" }
            ]
          }
        }
      }
    },
    "ProxyInstance": {
      "Properties": {
        "UserData": {
          "Fn::If": [
            "UsesV3ProxyEnv",
            {
              "Fn::Base64": {
                "Fn::Sub": [
                  "stale-v3",
                  {
                    "ResolvedEgressAllocationId": { "Ref": "EgressAllocationId" }
                  }
                ]
              }
            },
            {
              "Fn::Base64": {
                "Fn::Sub": [
                  "stale-v2",
                  {
                    "ResolvedEgressAllocationId": { "Ref": "EgressAllocationId" }
                  }
                ]
              }
            }
          ]
        }
      }
    }
  }
}`;
    const synced = syncTemplateSource(driftedTemplate);
    expect(synced).not.toBe(driftedTemplate);
    expect(synced).toContain('"keep-me"');
    expect(synced).toContain(
      `"Fn::Sub": [\n                  ${JSON.stringify(renderTemplateUserData('v3'))},`
    );
    const parsed = JSON.parse(synced);
    expect(parsed.Resources.EarlierInstance.Properties.UserData['Fn::Base64']['Fn::Sub'][0]).toBe(
      'keep-me'
    );
    const branches = parsed.Resources.ProxyInstance.Properties.UserData['Fn::If'];
    expect(branches[1]['Fn::Base64']['Fn::Sub'][0]).toBe(renderTemplateUserData('v3'));
    expect(branches[2]['Fn::Base64']['Fn::Sub'][0]).toBe(renderTemplateUserData('v2'));
    expect(syncTemplateSource(synced)).toBe(synced);
  });

  it('rejects ProxyInstance UserData without the version-selecting condition', () => {
    const template = `{
  "Resources": {
    "ProxyInstance": {
      "Properties": {
        "UserData": {
          "Fn::Base64": {
            "Fn::Sub": "stale"
          }
        }
      }
    }
  }
}`;
    expect(() => syncTemplateSource(template)).toThrow(/missing ProxyInstance UserData/);
  });

  it('throws when ProxyInstance is absent or lacks UserData', () => {
    const withEarlierUserData = `{
  "Resources": {
    "EarlierInstance": {
      "Properties": {
        "UserData": {
          "Fn::Base64": {
            "Fn::Sub": [
              "keep-me",
              {}
            ]
          }
        }
      }
    },
    "ProxyInstance": {
      "Properties": {
        "InstanceType": "t3.micro"
      }
    }
  }
}`;
    expect(() => syncTemplateSource(withEarlierUserData)).toThrow(/ProxyInstance UserData/);

    const withoutProxyInstance = `{
  "Resources": {
    "EarlierInstance": {
      "Properties": {
        "UserData": {
          "Fn::Base64": {
            "Fn::Sub": [
              "keep-me",
              {}
            ]
          }
        }
      }
    }
  }
}`;
    expect(() => syncTemplateSource(withoutProxyInstance)).toThrow(/ProxyInstance/);
  });

  it('rewrites drifted kilo-role generated blocks while preserving the rest of the script', () => {
    const begin =
      '# BEGIN stack-proxy-env contract (generated by scripts/sync-aws-proxy-env-contract.ts)';
    const end = '# END stack-proxy-env contract';
    const source = [
      '#!/usr/bin/env bash',
      begin,
      'old_keys=OLD',
      end,
      'echo "between blocks"',
      begin,
      "'old-header') keys=old_keys ;;",
      end,
      'echo "after blocks"',
    ].join('\n');
    expect(syncKiloRoleSource(source)).toBe(
      [
        '#!/usr/bin/env bash',
        renderKiloRoleKeysBlock(),
        'echo "between blocks"',
        renderKiloRoleCaseBlock(),
        'echo "after blocks"',
      ].join('\n')
    );
  });

  it('throws when kilo-role does not have exactly two generated blocks', () => {
    const begin =
      '# BEGIN stack-proxy-env contract (generated by scripts/sync-aws-proxy-env-contract.ts)';
    const end = '# END stack-proxy-env contract';
    const block = `${begin}\nold\n${end}`;
    expect(() => syncKiloRoleSource('no blocks here')).toThrow(/missing/);
    expect(() => syncKiloRoleSource(block)).toThrow(/missing/);
    expect(() => syncKiloRoleSource(`${block}\n${block}\n${block}`)).toThrow(/more generated/);
  });
});
