import { type InstancePickerBridge } from '@/lib/picker-bridge';
import { instancePickerSlot, UNFENCED_ROUTE_KEY } from '@/lib/route-registry';

/**
 * Development-only entry for the new-session "Run on" sheet. The sheet reads
 * the form's current target from the bridge the composer writes and fetches
 * the live instance list itself, so a deep link alone renders the expired
 * state; this fixture writes the same bridge and opens the same route, which
 * is the only way a design-gate run can measure the sheet.
 *
 * The `cloud` state opens on the Cloud Agent target, the state the form shows
 * before a computer is picked. The `instance` state opens on a computer the
 * bridge names; `name=` and `project=` carry its display metadata, and
 * `connectionId=` carries the identifier the sheet matches against the live
 * list. Passing a live row's connection id exercises a live selection; the
 * default stale id is not in the list, so it exercises a target the live list
 * no longer represents. The fixture never picks a row, so the bridge's
 * `onSelect` has nothing to report.
 */
const FIXTURE_PATH =
  /(?:^|\/)dev\/instance-picker-fixture\/(cloud|instance)\/?(?:\?([^#]*))?(?:#.*)?$/;

export function instancePickerFixtureRoute(path: string): string | null {
  const match = FIXTURE_PATH.exec(path);
  if (!match) {
    return null;
  }
  const query = new URLSearchParams(match[2] ?? '');
  const connectionId = query.get('connectionId');
  const bridge: InstancePickerBridge = {
    // The sheet fetches the live list itself; the bridge carries the target.
    instances: [],
    currentValue:
      match[1] === 'instance'
        ? {
            connectionId:
              connectionId === null || connectionId === ''
                ? 'fixture-stale-connection'
                : connectionId,
            name: query.get('name') ?? 'fixture-host',
            projectName: query.get('project') ?? 'fixture-project',
            kind: 'remote',
            startedAt: null,
            gitBranch: null,
          }
        : null,
    pendingComputer: false,
    onSelect: () => undefined,
  };
  instancePickerSlot.set(UNFENCED_ROUTE_KEY, bridge);
  return '/(app)/agent-chat/instance-picker';
}
