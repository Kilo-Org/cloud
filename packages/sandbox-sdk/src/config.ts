import { configWire } from './config-types.js';
import { routes } from './endpoints.js';
import { validateInput, within, type Transport } from './transport.js';
import {
  input,
  type BuildInput,
  type EnvironmentInput,
  type EnvironmentUpdate,
  type BuildLogQuery,
  type ProfileInput,
  type ProfileUpdate,
  type RequestOptions,
  type WriteOptions,
} from './types.js';

export function configCollections(transport: Transport) {
  return {
    environments: {
      list(options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.environments, configWire.environments)
        );
      },
      get(environmentId: string, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.environment, configWire.environment, {
            params: { id: environmentId },
          })
        );
      },
      create(body: EnvironmentInput, options: WriteOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.environmentCreate, configWire.environmentCreated, {
            json: validateInput(input.environment, body),
            idempotencyKey: options.idempotencyKey ?? globalThis.crypto.randomUUID(),
          })
        );
      },
      update(environmentId: string, body: EnvironmentUpdate, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.environmentUpdate, configWire.environmentUpdated, {
            params: { id: environmentId },
            json: validateInput(input.environmentUpdate, body),
          })
        );
      },
      delete(environmentId: string, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.environmentDelete, configWire.success, {
            params: { id: environmentId },
          })
        );
      },
      build(environmentId: string, body: BuildInput, options: WriteOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.build, configWire.build, {
            params: { id: environmentId },
            json: validateInput(input.build, body),
            idempotencyKey: options.idempotencyKey ?? globalThis.crypto.randomUUID(),
            acceptsDeferred: true,
          })
        );
      },
      buildStatus(environmentId: string, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.buildStatus, configWire.currentBuild, {
            params: { id: environmentId },
          })
        );
      },
      getBuild(environmentId: string, buildId: string, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.buildById, configWire.buildById, {
            params: { id: environmentId, buildId },
          })
        );
      },
      buildLogs(
        environmentId: string,
        buildId: string,
        options: BuildLogQuery & RequestOptions = {}
      ) {
        return within(options, op =>
          transport.json(op, routes.buildLogs, configWire.buildLogs, {
            params: { id: environmentId, buildId },
            query: { cursor: options.cursor, limit: options.limit },
          })
        );
      },
      cancelBuild(environmentId: string, buildId: string, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.cancelBuild, configWire.buildCanceled, {
            params: { id: environmentId, buildId },
          })
        );
      },
    },
    profiles: {
      list(options: RequestOptions = {}) {
        return within(options, op => transport.json(op, routes.profiles, configWire.profiles));
      },
      get(profileId: string, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.profile, configWire.profile, { params: { id: profileId } })
        );
      },
      create(body: ProfileInput, options: WriteOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.profileCreate, configWire.profileCreated, {
            json: validateInput(input.profile, body),
            idempotencyKey: options.idempotencyKey ?? globalThis.crypto.randomUUID(),
          })
        );
      },
      update(profileId: string, body: ProfileUpdate, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.profileUpdate, configWire.success, {
            params: { id: profileId },
            json: validateInput(input.profileUpdate, body),
          })
        );
      },
      delete(profileId: string, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.profileDelete, configWire.success, {
            params: { id: profileId },
          })
        );
      },
    },
  };
}
