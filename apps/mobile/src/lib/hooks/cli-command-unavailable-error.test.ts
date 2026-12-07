import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CommandDeliveredError,
  UserWebCommandError,
} from '@kilocode/cloud-agent-sdk/user-web-connection';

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
      new UserWebCommandError({ code: 'SESSION_OWNER_CHANGED', message: 'Session owner changed' }),
    ],
    ['session owner not found', new CommandDeliveredError('Session owner not found')],
  ])('sends no event for %s, only a breadcrumb', (_label, cause) => {
    const { events, breadcrumbs } = installSinks();

    const error = cliCommandUnavailableError('list_models', 'instance catalog unavailable', cause);
    reportAppError(error, { source: 'query', queryKey: ['instance-model-catalog'] });

    expect(error.cause).toBe(cause);
    expect(events).not.toHaveBeenCalled();
    expect(breadcrumbs).toHaveBeenCalledTimes(1);
    expect(breadcrumbs).toHaveBeenCalledWith({
      category: 'cli-command',
      message: 'list_models unavailable (session owner lifecycle)',
      level: 'warning',
      data: { 'error.operation': 'list_models' },
    });
  });

  it.each([
    ['a plain transport failure', new Error('socket closed')],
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
