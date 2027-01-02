import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  WORKER_OUT_DIR,
  runSentryCli,
  sentryUploadConfigured,
  validateSentryArtifacts,
} from './sentry-source-maps.js';

const stageArg = process.argv[2];
const stage = stageArg ? resolve(stageArg) : undefined;
const uploads: string[][] = [];

if (stage || sentryUploadConfigured({ SENTRY_AUTH_TOKEN: process.env.SENTRY_AUTH_TOKEN })) {
  const directories = [
    ['wrapper/dist/sentry', 'wrapper/dist/runtime'],
    [WORKER_OUT_DIR, WORKER_OUT_DIR],
  ];
  for (const [index, [source, shipped]] of directories.entries()) {
    const directory = resolve(source);
    const artifacts = await validateSentryArtifacts(directory, resolve(shipped));
    const folder = String(index);
    if (stage) await mkdir(join(stage, folder), { recursive: true });
    for (const artifact of artifacts) {
      const files = [artifact.file, `${artifact.file}.map`];
      const paths = stage
        ? files.map(file => `${folder}/${file}`)
        : files.map(file => resolve(directory, file));
      const args = [
        'sourcemaps',
        'upload',
        '--org',
        'anaconda-nq',
        '--project',
        'kilo-cloud-agent',
        ...(artifact.release ? ['--release', artifact.release] : []),
        '--strict',
        '--validate',
        '--no-rewrite',
        '--wait-for',
        '120',
        ...paths,
      ];
      if (!stage) {
        runSentryCli(args);
        continue;
      }
      for (const file of files) await copyFile(join(directory, file), join(stage, folder, file));
      uploads.push(args);
    }
  }
  if (stage) await writeFile(join(stage, 'uploads.json'), JSON.stringify(uploads));
}
