import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loader } from '@monaco-editor/react';
import { MONACO_VS_PATH } from './monaco-react';

jest.mock('@monaco-editor/react', () => ({
  __esModule: true,
  default: () => null,
  DiffEditor: () => null,
  loader: { config: jest.fn() },
}));

const webRoot = resolve(__dirname, '../../..');

it('loads the installed Monaco version from the same origin', () => {
  const packageDir = join(webRoot, 'node_modules/monaco-editor');
  const { version } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));

  expect(MONACO_VS_PATH).toBe(`/monaco-editor/${version}/vs`);
  expect(loader.config).toHaveBeenCalledWith({ paths: { vs: MONACO_VS_PATH } });
  expect(existsSync(join(packageDir, 'min/vs/loader.js'))).toBe(true);
});
