import { describe, expect, it } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  permissionPolicySupport,
  PermissionPolicySupportNotice,
} from './PermissionPolicySupportNotice';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

describe('PermissionPolicySupportNotice', () => {
  it('renders the shared supported-client versions and Cloud Agents limitation', () => {
    const html = renderToStaticMarkup(createElement(PermissionPolicySupportNotice));

    expect(html).toContain(`aria-label="${permissionPolicySupport.heading}"`);
    expect(html).toContain(permissionPolicySupport.heading);
    expect(html).toContain(permissionPolicySupport.cloudAgents);
    for (const client of permissionPolicySupport.clients) {
      expect(html).toContain(client.name);
      expect(html).toContain(client.minimumVersion);
      if ('bundledCoreVersion' in client) {
        expect(html).toContain(client.bundledCoreVersion);
      }
    }
  });

  it('keeps every required client, version, and the Cloud Agents limitation in one definition', () => {
    expect(permissionPolicySupport.clients).toEqual([
      { id: 'vscode', name: 'Kilo Code for VS Code', minimumVersion: '7.11.3+' },
      { id: 'cli-tui', name: 'Kilo CLI/TUI', minimumVersion: '7.11.3+' },
      {
        id: 'jetbrains',
        name: 'Kilo for JetBrains',
        minimumVersion: '7.2.1-rc.27+',
        bundledCoreVersion: '7.11.3',
      },
    ]);
    expect(permissionPolicySupport.cloudAgents).toBe('Cloud Agents are not supported yet.');
  });

  it('uses semantic section, heading, list, and paragraph structure', () => {
    const html = renderToStaticMarkup(createElement(PermissionPolicySupportNotice));

    expect(html).toMatch(/^<section aria-label="Supported clients"/);
    expect(html).toContain('<h3');
    expect(html).toContain('<ul');
    expect(html.match(/<li/g)).toHaveLength(permissionPolicySupport.clients.length);
    expect(html).toContain('<p');
  });
});
