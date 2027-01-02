import { NextResponse } from 'next/server';
import { readBoundedResponseJson } from '@/lib/bounded-response-body';
import { kiloExtras } from './extras';

/**
 * Serves the Kilo CLI config JSON Schema at `app.kilo.ai/config.json`.
 *
 * Fetches the upstream opencode schema at request time and overlays Kilo's
 * additions/overrides (see `./extras.ts`). Cached at the CDN edge for 1 hour
 * with stale-while-revalidate, so the actual upstream fetch happens at most
 * once per hour per region.
 */

const UPSTREAM = 'https://opencode.ai/config.json';
const CACHE_SECONDS = 60 * 60; // 1 hour
const MAX_UPSTREAM_BYTES = 1024 * 1024;

export type Schema = Record<string, unknown>;

function isObject(value: unknown): value is Schema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function merge(schema: Schema): Schema {
  const defs = isObject(schema.$defs) ? { ...schema.$defs } : undefined;

  const mergeProperties = (source: unknown): Schema => {
    const properties = isObject(source) ? { ...source } : {};

    Object.assign(properties, kiloExtras.top);

    const agent = isObject(properties.agent) ? { ...properties.agent } : {};
    agent.properties = {
      ...(isObject(agent.properties) ? agent.properties : {}),
      ...kiloExtras.agents,
    };
    properties.agent = agent;

    const experimental = isObject(properties.experimental) ? { ...properties.experimental } : {};
    experimental.properties = {
      ...(isObject(experimental.properties) ? experimental.properties : {}),
      ...kiloExtras.experimental,
    };
    properties.experimental = experimental;

    return properties;
  };

  const config =
    schema.$ref === '#/$defs/Config' && defs && isObject(defs.Config)
      ? { ...defs.Config, properties: mergeProperties(defs.Config.properties) }
      : undefined;

  if (config && defs) {
    defs.Config = config;
  }

  if (defs && isObject(defs.PermissionConfig)) {
    const permissionConfig = { ...defs.PermissionConfig };
    if (Array.isArray(permissionConfig.anyOf)) {
      permissionConfig.anyOf = permissionConfig.anyOf.map(variant => {
        if (!isObject(variant) || !isObject(variant.properties)) return variant;
        return {
          ...variant,
          properties: { ...variant.properties, ...kiloExtras.permissions },
        };
      });
      defs.PermissionConfig = permissionConfig;
    }
  }

  return {
    ...schema,
    ...(defs ? { $defs: defs } : {}),
    ...(config ? {} : { properties: mergeProperties(schema.properties) }),
  };
}

export async function GET() {
  const res = await fetch(UPSTREAM, { next: { revalidate: CACHE_SECONDS } });
  if (!res.ok) {
    return NextResponse.json(
      { error: `upstream ${UPSTREAM} returned ${res.status}` },
      { status: 502 }
    );
  }
  let upstream: Schema;
  try {
    upstream = (await readBoundedResponseJson(res, MAX_UPSTREAM_BYTES)) as Schema;
  } catch {
    return NextResponse.json(
      { error: `upstream ${UPSTREAM} returned invalid JSON` },
      { status: 502 }
    );
  }
  const merged = merge(upstream);

  return NextResponse.json(merged, {
    headers: {
      'cache-control': `public, max-age=0, s-maxage=${CACHE_SECONDS}, stale-while-revalidate=${CACHE_SECONDS}`,
      'access-control-allow-origin': '*',
    },
  });
}
