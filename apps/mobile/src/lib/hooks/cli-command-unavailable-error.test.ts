import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  COMMAND_TIMED_OUT_ERROR,
  CommandDeliveredError,
  CONNECTION_DISCONNECTED_ERROR,
  CONNECTION_LOST_DURING_RECONNECT_ERROR,
  UserWebCommandError,
  WEBSOCKET_NOT_CONNECTED_ERROR,
} from '@kilocode/cloud-agent-sdk/user-web-connection';
import {
  CLI_DISCONNECTED_ERROR,
  RELAY_ERROR_CODES,
  RELAY_ERROR_MESSAGES,
  SESSION_OWNER_NOT_FOUND_ERROR,
} from '@kilocode/session-ingest-contracts';

import { cliCommandUnavailableError } from '@/lib/hooks/cli-command-unavailable-error';
import { reportAppError } from '@/lib/telemetry/app-error-reporting';
import {
  setBreadcrumbSink,
  setTelemetrySink,
  type TelemetryBreadcrumb,
  type TelemetryEvent,
} from '@/lib/telemetry/error-sink';

afterEach(() => {
  setTelemetrySink(null);
  setBreadcrumbSink(null);
});

function installSinks() {
  const events = vi.fn<(event: TelemetryEvent) => void>();
  const breadcrumbs = vi.fn<(breadcrumb: TelemetryBreadcrumb) => void>();
  setTelemetrySink(events);
  setBreadcrumbSink(breadcrumbs);
  return { events, breadcrumbs };
}

describe('cliCommandUnavailableError reporting', () => {
  it.each([
    [
      'session owner changed',
      new UserWebCommandError({
        code: RELAY_ERROR_CODES.SESSION_OWNER_CHANGED,
        message: RELAY_ERROR_MESSAGES.SESSION_OWNER_CHANGED,
      }),
    ],
    [
      'command expired (relay code)',
      new UserWebCommandError({
        code: RELAY_ERROR_CODES.COMMAND_EXPIRED,
        message: RELAY_ERROR_MESSAGES.COMMAND_EXPIRED,
      }),
    ],
    [
      'catalog request pending (relay code)',
      new UserWebCommandError({
        code: RELAY_ERROR_CODES.CATALOG_REQUEST_PENDING,
        message: RELAY_ERROR_MESSAGES.CATALOG_REQUEST_PENDING,
      }),
    ],
    [
      'pending command limit (relay code)',
      new UserWebCommandError({
        code: RELAY_ERROR_CODES.PENDING_COMMAND_LIMIT,
        message: RELAY_ERROR_MESSAGES.PENDING_COMMAND_LIMIT,
      }),
    ],
    ['session owner not found', new CommandDeliveredError(SESSION_OWNER_NOT_FOUND_ERROR)],
    ['connection lost during reconnect', new Error(CONNECTION_LOST_DURING_RECONNECT_ERROR)],
    ['command timed out', new Error(COMMAND_TIMED_OUT_ERROR)],
    ['websocket not connected', new Error(WEBSOCKET_NOT_CONNECTED_ERROR)],
    ['connection disconnected', new Error(CONNECTION_DISCONNECTED_ERROR)],
    ['CLI disconnected (delivered)', new CommandDeliveredError(CLI_DISCONNECTED_ERROR)],
    [
      'command expired (delivered)',
      new CommandDeliveredError(RELAY_ERROR_MESSAGES.COMMAND_EXPIRED),
    ],
    [
      'model catalog already pending (delivered)',
      new CommandDeliveredError(RELAY_ERROR_MESSAGES.CATALOG_REQUEST_PENDING),
    ],
    [
      'pending command limit (delivered)',
      new CommandDeliveredError(RELAY_ERROR_MESSAGES.PENDING_COMMAND_LIMIT),
    ],
  ])('sends no event for %s, only a breadcrumb', (_label, cause) => {
    const { events, breadcrumbs } = installSinks();

    const error = cliCommandUnavailableError('list_models', 'instance catalog unavailable', cause);
    reportAppError(error, { source: 'query', queryKey: ['instance-model-catalog'] });

    expect(error.cause).toBe(cause);
    expect(events).not.toHaveBeenCalled();
    expect(breadcrumbs).toHaveBeenCalledTimes(1);
    expect(breadcrumbs).toHaveBeenCalledWith({
      category: 'cli-command',
      message: 'list_models unavailable (expected CLI lifecycle)',
      level: 'warning',
      data: { 'error.operation': 'list_models' },
    });
  });

  it.each([
    ['a plain transport failure', new Error('socket closed')],
    ['an unrecognized timeout wording', new Error('timed out')],
    ['an unrecognized delivered disconnect', new CommandDeliveredError('socket gone')],
    ['another relay code', new UserWebCommandError({ code: 'COMMAND_REJECTED', message: 'nope' })],
    ['another delivered string', new CommandDeliveredError('failed to create session')],
  ])('still reports %s as one warning event', (_label, cause) => {
    const { events, breadcrumbs } = installSinks();

    const error = cliCommandUnavailableError('list_models', 'instance catalog unavailable', cause);
    reportAppError(error, { source: 'query', queryKey: ['instance-model-catalog'] });

    expect(breadcrumbs).not.toHaveBeenCalled();
    expect(events).toHaveBeenCalledTimes(1);
    expect(events.mock.lastCall?.[0]).toMatchObject({
      level: 'warning',
      fingerprint: ['cli-command-unavailable', 'list_models'],
    });
  });
});
