/* eslint-disable eslint-plugin-import/no-nodejs-modules, eslint-plugin-unicorn/prefer-module -- this test reads the Kotlin and TypeScript sources from disk, the only place their shared card contract is observable without an Android build */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type LIVE_UPDATE_CARD_CONTRACT from './live-update-contract.json';
import { type LiveUpdateCard } from './live-update';

type ContractShape = {
  stringFields: Record<string, boolean>;
  booleanFields: Record<string, boolean>;
  nullableFields: Record<string, boolean>;
};

const CONTRACT: ContractShape = JSON.parse(
  readFileSync(join(__dirname, 'live-update-contract.json'), 'utf8')
);
const LIVE_UPDATE_TS = readFileSync(join(__dirname, 'live-update.ts'), 'utf8');
const KOTLIN_MODULE = readFileSync(
  join(
    __dirname,
    '../../modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate/ActiveAgentsLiveUpdateModule.kt'
  ),
  'utf8'
);

function kotlinClassBody(source: string, signature: string): string {
  const start = source.indexOf(signature);
  expect(start, `${signature} is missing`).toBeGreaterThan(-1);
  let depth = 0;
  for (let index = source.indexOf('{', start); index < source.length; index += 1) {
    if (source[index] === '{') {
      depth += 1;
    } else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(source.indexOf('{', start) + 1, index);
      }
    }
  }
  return source.slice(source.indexOf('{', start) + 1);
}

function expectedKotlinDefault(type: string, nullable: boolean): string {
  if (nullable) {
    return 'null';
  }
  if (type === 'String') {
    return '""';
  }
  return 'false';
}

type KotlinField = {
  name: string;
  type: string;
  nullable: boolean;
  defaultValue: string;
};

function kotlinFields(source: string): KotlinField[] {
  return [...source.matchAll(/@Field val (\w+): (\w+)(\?)? = (.+)/gu)].map(match => ({
    name: match[1] ?? '',
    type: match[2] ?? '',
    nullable: match[3] === '?',
    defaultValue: (match[4] ?? '').trim(),
  }));
}

describe('LiveUpdateCard shared contract', () => {
  const stringFields = Object.keys(CONTRACT.stringFields).toSorted();
  const booleanFields = Object.keys(CONTRACT.booleanFields).toSorted();
  const nullableFields = Object.keys(CONTRACT.nullableFields).toSorted();
  const contractFields = [...stringFields, ...booleanFields].toSorted();

  it('declares disjoint string and boolean fields with nullability only on declared fields', () => {
    expect(stringFields.length).toBeGreaterThan(0);
    expect(booleanFields.length).toBeGreaterThan(0);
    expect(stringFields.filter(field => booleanFields.includes(field))).toEqual([]);
    expect(nullableFields.filter(field => !contractFields.includes(field))).toEqual([]);
  });

  it('derives the TypeScript card type from the contract field maps', () => {
    expect(LIVE_UPDATE_TS).toMatch(/import type \w+ from '\.\/live-update-contract\.json';/u);
    expect(LIVE_UPDATE_TS).toContain('keyof typeof LIVE_UPDATE_CARD_CONTRACT.stringFields');
    expect(LIVE_UPDATE_TS).toContain('keyof typeof LIVE_UPDATE_CARD_CONTRACT.booleanFields');
    expect(LIVE_UPDATE_TS).toContain('keyof typeof LIVE_UPDATE_CARD_CONTRACT.nullableFields');
    expect(LIVE_UPDATE_TS).toContain('[K in LiveUpdateStringField]');
    expect(LIVE_UPDATE_TS).toContain('[K in LiveUpdateBooleanField]');
  });

  it('matches the Kotlin record fields, kinds, nullability, and defaults', () => {
    const fields = kotlinFields(kotlinClassBody(KOTLIN_MODULE, 'class LiveUpdateCard : Record {'));
    expect(fields.map(field => field.name).toSorted()).toEqual(contractFields);

    for (const field of fields) {
      const expectedType = stringFields.includes(field.name) ? 'String' : 'Boolean';
      const expectedNullable = nullableFields.includes(field.name);
      const expectedDefault = expectedKotlinDefault(expectedType, expectedNullable);
      expect(field.type, field.name).toBe(expectedType);
      expect(field.nullable, field.name).toBe(expectedNullable);
      expect(field.defaultValue, field.name).toBe(expectedDefault);
    }
  });

  it('derives the TypeScript type keys, kinds, and nullability from the contract', () => {
    type Contract = typeof LIVE_UPDATE_CARD_CONTRACT;
    type StringField = keyof Contract['stringFields'];
    type BooleanField = keyof Contract['booleanFields'];
    type NullableField = keyof Contract['nullableFields'];
    type ContractType = {
      [K in StringField]: K extends NullableField ? string | null : string;
    } & {
      [K in BooleanField]: K extends NullableField ? boolean | null : boolean;
    };
    const toContract = (card: LiveUpdateCard): ContractType => card;
    const toCard = (card: ContractType): LiveUpdateCard => card;
    expect(toContract).toBeTypeOf('function');
    expect(toCard).toBeTypeOf('function');
  });
});
