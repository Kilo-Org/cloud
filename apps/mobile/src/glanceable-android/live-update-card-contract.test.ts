/* eslint-disable import/no-nodejs-modules -- parity check reads generated sources at test time, never bundled into the app */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  checkKotlinModuleSource,
  checkLiveUpdateCardContract,
  checkTypeScriptConsumerSource,
  generateKotlinSource,
  generateTypeScriptSource,
  KOTLIN_MODULE_PATH,
  KOTLIN_OUTPUT_PATH,
  validateLiveUpdateCardContract,
} from '../../scripts/generate-live-update-card-contract.mjs';

type FieldDefinition = { name: string; type: 'string' | 'boolean'; nullable: boolean };
type Manifest = { fields: FieldDefinition[] };

const manifest = JSON.parse(
  readFileSync(
    new URL(
      '../../modules/active-agents-live-update/live-update-card-contract.json',
      import.meta.url
    ),
    'utf8'
  )
) as Manifest;

describe('live update card contract', () => {
  it('keeps generated TypeScript and Kotlin outputs in sync with the manifest', () => {
    const contract = validateLiveUpdateCardContract(manifest);
    expect(generateTypeScriptSource(contract)).toBe(
      readFileSync(
        new URL(
          '../../modules/active-agents-live-update/src/live-update-card-contract.ts',
          import.meta.url
        ),
        'utf8'
      )
    );
    expect(generateKotlinSource(contract)).toBe(readFileSync(KOTLIN_OUTPUT_PATH, 'utf8'));
    expect(checkLiveUpdateCardContract()).toEqual([]);
  });

  it('preserves the exact field order, types, nullability, and defaults', () => {
    expect(manifest.fields).toEqual([
      { name: 'title', type: 'string', nullable: false },
      { name: 'text', type: 'string', nullable: false },
      { name: 'textIsError', type: 'boolean', nullable: false },
      { name: 'subText', type: 'string', nullable: true },
      { name: 'compactText', type: 'string', nullable: true },
      { name: 'openLabel', type: 'string', nullable: false },
      { name: 'openUrl', type: 'string', nullable: false },
      { name: 'approveLabel', type: 'string', nullable: true },
      { name: 'approveSessionId', type: 'string', nullable: true },
      { name: 'approvePermissionId', type: 'string', nullable: true },
      { name: 'newAgentLabel', type: 'string', nullable: true },
      { name: 'newAgentUrl', type: 'string', nullable: false },
    ]);
    const kotlin = generateKotlinSource(validateLiveUpdateCardContract(manifest));
    expect(kotlin).toContain('@Field val title: String = ""');
    expect(kotlin).toContain('@Field val textIsError: Boolean = false');
    expect(kotlin).toContain('@Field val approveLabel: String? = null');
  });

  it('rejects inline redeclarations in the TypeScript consumer and Kotlin module', () => {
    const liveUpdateSource = readFileSync(new URL('live-update.ts', import.meta.url), 'utf8');
    expect(checkTypeScriptConsumerSource(liveUpdateSource)).toEqual([]);
    const kotlinModule = readFileSync(KOTLIN_MODULE_PATH, 'utf8');
    expect(checkKotlinModuleSource(kotlinModule)).toEqual([]);

    const tsErrors: string[] = [];
    checkTypeScriptConsumerSource('export type LiveUpdateCard = {\n  title: string;\n};', tsErrors);
    expect(tsErrors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('must import LiveUpdateCard from the generated contract module'),
        expect.stringContaining('must not redeclare LiveUpdateCard inline'),
      ])
    );

    const kotlinErrors: string[] = [];
    checkKotlinModuleSource(
      'import expo.modules.kotlin.records.Field\nclass LiveUpdateCard : Record {\n}',
      kotlinErrors
    );
    expect(kotlinErrors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('must not redeclare LiveUpdateCard inline'),
        expect.stringContaining('must not import record classes directly'),
      ])
    );
  });

  it('rejects malformed manifest definitions', () => {
    const invalid: unknown[] = [
      null,
      [],
      {},
      { fields: [] },
      { fields: [{ name: 'title', type: 'number', nullable: false }] },
      { fields: [{ name: 'title', type: 'string', nullable: 'no' }] },
      { fields: [{ name: 'bad-name', type: 'string', nullable: false }] },
      {
        fields: [
          { name: 'title', type: 'string', nullable: false },
          { name: 'title', type: 'string', nullable: false },
        ],
      },
      { fields: [{ name: 'title', type: 'string', nullable: false, extra: true }] },
      { fields: [{ name: 'class', type: 'string', nullable: false }] },
      {
        fields: [
          { name: 'foo', type: 'string', nullable: false },
          { name: 'Foo', type: 'string', nullable: false },
        ],
      },
    ];
    for (const raw of invalid) {
      expect(() => validateLiveUpdateCardContract(raw)).toThrow();
    }
  });
});
