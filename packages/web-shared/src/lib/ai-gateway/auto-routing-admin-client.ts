import {
  AUTO_ROUTING_ADMIN_CLASSIFIER_ANALYTICS_PATH,
  AUTO_ROUTING_ADMIN_CLASSIFIER_MODEL_PATH,
  AUTO_ROUTING_ADMIN_ROUTING_MODE_PATH,
  AutoRoutingClassifierAnalyticsResponseSchema,
  AutoRoutingClassifierModelResponseSchema,
  AutoRoutingModeResponseSchema,
  type AutoRoutingModeOwnerQuery,
  type UpdateAutoRoutingModeRequest,
  type UpdateClassifierModelRequest,
  type AutoRoutingAnalyticsPeriod,
} from '@kilocode/auto-routing-contracts';
import { AUTO_ROUTING_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import { createWorkerAdminFetch } from './worker-admin-fetch';

/**
 * Only the web app calls these. Its installed sender (`auto-routing-sender.ts`) sends the route's
 * `auto-routing:admin.read` (GET) or `auto-routing:admin.write` (PUT) STS token.
 */
const fetchAutoRoutingAdmin = createWorkerAdminFetch({
  workerUrl: AUTO_ROUTING_WORKER_URL,
  unconfiguredError: 'Auto routing worker is not configured',
});

export function getAutoRoutingClassifierModel() {
  return fetchAutoRoutingAdmin(
    'adminRead',
    AUTO_ROUTING_ADMIN_CLASSIFIER_MODEL_PATH,
    {
      method: 'GET',
    },
    AutoRoutingClassifierModelResponseSchema
  );
}

export function updateAutoRoutingClassifierModel(update: UpdateClassifierModelRequest) {
  return fetchAutoRoutingAdmin(
    'adminWrite',
    AUTO_ROUTING_ADMIN_CLASSIFIER_MODEL_PATH,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(update),
    },
    AutoRoutingClassifierModelResponseSchema
  );
}

export function getAutoRoutingClassifierAnalytics(period: AutoRoutingAnalyticsPeriod) {
  return fetchAutoRoutingAdmin(
    'adminRead',
    `${AUTO_ROUTING_ADMIN_CLASSIFIER_ANALYTICS_PATH}?period=${period}`,
    {
      method: 'GET',
    },
    AutoRoutingClassifierAnalyticsResponseSchema
  );
}

export function getAutoRoutingMode(owner: AutoRoutingModeOwnerQuery) {
  const searchParams = new URLSearchParams(owner);
  return fetchAutoRoutingAdmin(
    'adminRead',
    `${AUTO_ROUTING_ADMIN_ROUTING_MODE_PATH}?${searchParams}`,
    {
      method: 'GET',
    },
    AutoRoutingModeResponseSchema
  );
}

export function updateAutoRoutingMode(owner: UpdateAutoRoutingModeRequest) {
  return fetchAutoRoutingAdmin(
    'adminWrite',
    AUTO_ROUTING_ADMIN_ROUTING_MODE_PATH,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(owner),
    },
    AutoRoutingModeResponseSchema
  );
}
