#!/usr/bin/env node
// Fail when two Workers claim the same or overlapping host in services/*/wrangler.jsonc.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { effectiveRoutes } from '../deploy-bundle.mjs';
import { jsoncToJson } from '../jsonc.mjs';
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const isNonAscii = value => [...value].some(char => char.charCodeAt(0) > 0x7f);
export function normalizeHost(pattern) {
  const value = String(pattern ?? '')
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  return value.split('/')[0].toLowerCase().replace(/\.+$/, '');
}
const escapeHost = host => host.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
const overlaps = (left, right) =>
  left === right ||
  new RegExp(`^${escapeHost(left)}$`).test(right) ||
  new RegExp(`^${escapeHost(right)}$`).test(left);
const routesFor = (config, block, environment) => {
  if (!environment) return effectiveRoutes(config);
  const route = block?.route ?? config.route;
  const routes = block?.routes ?? config.routes;
  return effectiveRoutes({ route, routes });
};
export function checkWorkerRouting(repoRoot = REPO_ROOT) {
  const services = join(repoRoot, 'services');
  const files = readdirSync(services)
    .filter(name => existsSync(join(services, name, 'wrangler.jsonc')))
    .sort()
    .map(name => `services/${name}/wrangler.jsonc`);
  const claims = [];
  for (const file of files) {
    const config = JSON.parse(jsoncToJson(readFileSync(join(repoRoot, file), 'utf8')));
    const envs = Object.entries(config.env ?? {});
    for (const [environment, block] of [[undefined, config], ...envs]) {
      const routes = routesFor(config, block, environment);
      if (routes.length === 0) continue;
      const worker = environment ? (block?.name ?? `${config.name}-${environment}`) : config.name;
      for (const entry of routes) {
        const host = normalizeHost(typeof entry === 'string' ? entry : entry?.pattern);
        if (!host) continue;
        if (isNonAscii(host)) {
          const message = `Worker ${worker} (${file}): non-ASCII host ${host}; write it in punycode in wrangler.jsonc`;
          throw new Error(message);
        }
        claims.push({ environment: environment ?? 'production', file, host, worker });
      }
    }
  }
  for (let i = 0; i < claims.length; i += 1) {
    for (const b of claims.slice(i + 1)) {
      const a = claims[i];
      if (a.file === b.file && a.environment === b.environment) continue;
      if (!overlaps(a.host, b.host)) continue;
      const hosts = a.host === b.host ? a.host : `${a.host} and ${b.host}`;
      const message = `Worker ${a.worker} (${a.file}) and Worker ${b.worker} (${b.file}) claim the same or an overlapping host: ${hosts}`;
      throw new Error(message);
    }
  }
  return claims;
}
const isMain =
  Boolean(process.argv[1]) &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
if (isMain) {
  try {
    checkWorkerRouting();
    process.stdout.write('Worker routing hosts are unambiguous.\n');
  } catch (error) {
    process.stderr.write(`::error::${error.message}\n`);
    process.exitCode = 1;
  }
}
