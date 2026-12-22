import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CommandDeliveredError,
  UserWebCommandError,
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
  it('tracks the shared session-owner-not-found wire literal', () => {
    expect(SESSION_OWNER_NOT_FOUND_ERROR).toBe('Session owner not found');
  });

  it('tracks the shared relay lifecycle wire contract', () => {
    expect(CLI_DISCONNECTED_ERROR).toBe('CLI disconnected');
    expect(RELAY_ERROR_CODES).toEqual({
      SESSION_OWNER_CHANGED: 'SESSION_OWNER_CHANGED',
      COMMAND_EXPIRED: 'COMMAND_EXPIRED',
      CATALOG_REQUEST_PENDING: 'CATALOG_REQUEST_PENDING',
      PENDING_COMMAND_LIMIT: 'PENDING_COMMAND_LIMIT',
    });
    expect(RELAY_ERROR_MESSAGES).toEqual({
      SESSION_OWNER_CHANGED: 'Session owner changed',
      COMMAND_EXPIRED: 'Command expired',
      CATALOG_REQUEST_PENDING: 'Model catalog request already pending',
      PENDING_COMMAND_LIMIT: 'Too many pending commands',
    });
  });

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
    ['session owner not found', new CommandDeliveredError(SESSION_OWNER_NOT_FOUND_ERROR)],
    ['connection lost during reconnect', new Error('Connection lost during reconnect')],
    ['command timed out', new Error('Command timed out')],
    ['websocket not connected', new Error('WebSocket is not connected')],
    ['connection disconnected', new Error('Connection disconnected')],
    ['CLI disconnected (delivered)', new CommandDeliveredError('CLI disconnected')],
    ['command expired (delivered)', new CommandDeliveredError('Command expired')],
    [
      'model catalog already pending (delivered)',
      new CommandDeliveredError('Model catalog request already pending'),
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
