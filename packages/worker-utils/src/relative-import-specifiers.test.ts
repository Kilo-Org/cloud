import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';

const sourceDirectory = dirname(fileURLToPath(import.meta.url));

function productionTypeScriptFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return productionTypeScriptFiles(path);
    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) return [];
    return [path];
  });
}

function runtimeRelativeJavaScriptSpecifiers(file: string): string[] {
  const { program } = parseSync(file, readFileSync(file, 'utf8'));
  const specifiers: string[] = [];
  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration') {
      if (statement.importKind === 'type') continue;
      specifiers.push(statement.source.value);
    } else if (statement.type === 'ExportNamedDeclaration') {
      if (statement.exportKind === 'type' || !statement.source) continue;
      specifiers.push(statement.source.value);
    } else if (statement.type === 'ExportAllDeclaration') {
      if (statement.exportKind === 'type') continue;
      specifiers.push(statement.source.value);
    }
  }
  return specifiers.filter(
    specifier =>
      specifier.startsWith('.') && (specifier.endsWith('.js') || specifier.endsWith('.jsx'))
  );
}

describe('worker-utils source import specifiers', () => {
  it('uses extensionless relative imports that Next/Turbopack can resolve', () => {
    const unresolved: string[] = [];
    for (const file of productionTypeScriptFiles(sourceDirectory)) {
      for (const specifier of runtimeRelativeJavaScriptSpecifiers(file)) {
        const target = resolve(dirname(file), specifier);
        if (!existsSync(target)) {
          unresolved.push(`${file.slice(sourceDirectory.length + 1)}: ${specifier}`);
        }
      }
    }
    expect(unresolved).toEqual([]);
  });
});
