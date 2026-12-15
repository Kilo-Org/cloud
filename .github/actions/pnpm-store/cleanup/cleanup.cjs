const { createHash } = require('node:crypto');
const {
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const { isAbsolute, join } = require('node:path');

const warn = message => process.stdout.write(`::warning::${message}\n`);

const STAMP_FILE = '.kilo-install-stamp';
const ROOT_INPUTS = [
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.nvmrc',
  '.npmrc',
  '.pnpmfile.cjs',
  'package.json',
];
const WORKSPACE_ROOTS = ['apps', 'packages', 'services'];

const collectPatches = workspace => {
  const root = join(workspace, 'patches');
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory()) return [];

  const patches = [];
  const walk = (dir, relative) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolute = join(dir, entry.name);
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(absolute, next);
      else if (entry.isFile() || entry.isSymbolicLink()) patches.push(next);
    }
  };
  walk(root, '');
  return patches.sort();
};

const collectWorkspaceManifests = workspace => {
  const manifests = [];
  for (const root of WORKSPACE_ROOTS) {
    const rootPath = join(workspace, root);
    const stat = lstatSync(rootPath, { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory()) continue;
    for (const entry of readdirSync(rootPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const relative = `${root}/${entry.name}/package.json`;
      const manifest = lstatSync(join(workspace, relative), { throwIfNoEntry: false });
      if (manifest && manifest.isFile()) manifests.push(relative);
    }
  }
  return manifests.sort();
};

const computeStamp = workspace => {
  const hash = createHash('sha256');
  const inputs = [
    ...ROOT_INPUTS,
    ...collectPatches(workspace),
    ...collectWorkspaceManifests(workspace),
  ];
  for (const relative of inputs) {
    hash.update(`${relative}\0`);
    let content;
    try {
      content = readFileSync(join(workspace, relative));
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        hash.update('missing\0');
        continue;
      }
      throw error;
    }
    hash.update(`present\0${content.length}\0`);
    hash.update(content);
    hash.update('\0');
  }
  return hash.digest('hex');
};

const reset = () => {
  const workspace = process.env.GITHUB_WORKSPACE;
  if (!workspace) throw new Error('GITHUB_WORKSPACE is required');
  if (!isAbsolute(workspace)) throw new Error('GITHUB_WORKSPACE must be an absolute path');

  const modules = join(workspace, 'node_modules');
  const modulesStat = lstatSync(modules, { throwIfNoEntry: false });
  if (!modulesStat) return;
  if (modulesStat.isSymbolicLink() || !modulesStat.isDirectory()) {
    warn(`Leaving node_modules untouched: ${modules} is not a real directory inside the checkout.`);
    return;
  }

  // Every path below is canonical, so the reset can only reach entries that
  // really live under the checkout's own node_modules.
  const workspaceReal = realpathSync(workspace);
  const modulesReal = realpathSync(modules);
  if (modulesReal !== join(workspaceReal, 'node_modules')) {
    warn(`Leaving node_modules untouched: ${modules} resolves outside the checkout.`);
    return;
  }

  const stampPath = join(modulesReal, STAMP_FILE);
  let stamp = '';
  let stampError = null;
  try {
    stamp = computeStamp(workspaceReal);
  } catch (error) {
    stampError = error;
  }

  const modulesYaml = lstatSync(join(modulesReal, '.modules.yaml'), { throwIfNoEntry: false });
  if (stampError === null && modulesYaml && modulesYaml.isFile()) {
    let existing = null;
    try {
      existing = readFileSync(stampPath, 'utf8');
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        warn(`Unable to read ${stampPath}: ${error && error.message ? error.message : error}`);
      }
    }
    if (existing === stamp) return;
  }

  if (stampError !== null) {
    warn(
      `Unable to compute dependency stamp, resetting node_modules: ${stampError && stampError.message ? stampError.message : stampError}`
    );
  }

  for (const entry of readdirSync(modulesReal)) {
    if (entry === '.pnpm-store') continue;
    const path = join(modulesReal, entry);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) continue;
    // rmSync removes a link itself instead of its target, so a linked entry is
    // dropped without reaching past the entry's own path.
    if (!stat.isSymbolicLink() && realpathSync(path) !== path) {
      warn(`Leaving ${path} untouched: it does not resolve to its own path.`);
      continue;
    }
    rmSync(path, { recursive: true, force: true });
  }

  if (stampError === null) {
    writeFileSync(stampPath, stamp);
  } else {
    rmSync(stampPath, { force: true });
  }
};

// Returning instead of calling process.exit keeps the warning annotations that
// this script writes to stdout from being dropped when the stream is a pipe.
if (require.main === module) reset();

module.exports = { computeStamp, reset };
