import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const serviceRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const policyDir = join(serviceRoot, 'policy');
const files = readdirSync(policyDir)
  .filter(file => file.endsWith('.yaml'))
  .sort();

const documents = {};
for (const file of files) {
  const document = parse(readFileSync(join(policyDir, file), 'utf8'));
  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    throw new Error(`${file} does not contain a policy document`);
  }
  documents[file] = document;
}

writeFileSync(
  join(serviceRoot, 'src/policy/compiled.generated.json'),
  `${JSON.stringify(documents, null, 2)}\n`
);
