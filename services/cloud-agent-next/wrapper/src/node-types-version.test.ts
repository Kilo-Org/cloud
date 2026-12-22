import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function readJson(relativePath: string) {
  return JSON.parse(readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8'));
}

describe('wrapper Node typings', () => {
  it('matches the workspace Node engine major', () => {
    const root = readJson('../../../../package.json');
    const wrapper = readJson('../package.json');
    const engineMajor = /(\d+)/.exec(root.engines.node)?.[1];
    const typesMajor = /^(\d+)\./.exec(wrapper.devDependencies['@types/node'])?.[1];

    expect(engineMajor).toBeDefined();
    expect(typesMajor).toBe(engineMajor);
  });
});
