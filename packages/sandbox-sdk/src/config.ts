import { z } from 'zod';
import { routes } from './endpoints.js';
import { validateInput, within, type Transport } from './transport.js';
import {
  input,
  wire,
  type BuildInput,
  type EnvironmentInput,
  type EnvironmentUpdate,
  type PageQuery,
  type ProfileInput,
  type ProfileUpdate,
  type RequestOptions,
  type WriteOptions,
} from './types.js';

function page(options: PageQuery) {
  return { cursor: options.cursor, limit: options.limit };
}

export function configCollections(transport: Transport) {
  return {
    environments: {
      list(options: PageQuery & RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.environments, wire.environments, { query: page(options) })
        );
      },
      get(environmentId: string, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.environment, wire.environment, { params: { environmentId } })
        );
      },
      create(body: EnvironmentInput, options: WriteOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.environmentCreate, wire.environment, {
            json: validateInput(input.environment, body),
            idempotencyKey: options.idempotencyKey ?? globalThis.crypto.randomUUID(),
          })
        );
      },
      update(environmentId: string, body: EnvironmentUpdate, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.environmentUpdate, wire.environment, {
            params: { environmentId },
            json: validateInput(input.environmentUpdate, body),
          })
        );
      },
      delete(environmentId: string, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.environmentDelete, wire.action.or(z.undefined()), {
            params: { environmentId },
          })
        );
      },
      build(environmentId: string, body: BuildInput, options: WriteOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.build, wire.build, {
            params: { environmentId },
            json: validateInput(input.build, body),
            idempotencyKey: options.idempotencyKey ?? globalThis.crypto.randomUUID(),
            acceptsDeferred: true,
          })
        );
      },
      buildStatus(environmentId: string, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.buildStatus, wire.currentBuild, { params: { environmentId } })
        );
      },
      buildLogs(environmentId: string, buildId: string, options: PageQuery & RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.buildLogs, wire.buildLogs, {
            params: { environmentId, buildId },
            query: page(options),
          })
        );
      },
      cancelBuild(environmentId: string, buildId: string, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.cancelBuild, wire.action.or(z.undefined()), {
            params: { environmentId, buildId },
            acceptsDeferred: true,
          })
        );
      },
    },
    profiles: {
      list(options: PageQuery & RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.profiles, wire.profiles, { query: page(options) })
        );
      },
      get(profileId: string, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.profile, wire.profile, { params: { profileId } })
        );
      },
      create(body: ProfileInput, options: WriteOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.profileCreate, wire.profile, {
            json: validateInput(input.profile, body),
            idempotencyKey: options.idempotencyKey ?? globalThis.crypto.randomUUID(),
          })
        );
      },
      update(profileId: string, body: ProfileUpdate, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.profileUpdate, wire.profile, {
            params: { profileId },
            json: validateInput(input.profileUpdate, body),
          })
        );
      },
      delete(profileId: string, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.profileDelete, wire.action.or(z.undefined()), {
            params: { profileId },
          })
        );
      },
    },
  };
}
