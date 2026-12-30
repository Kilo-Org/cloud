// The report's period is labelled UTC, so every timestamp it carries names its
// zone and clock; a system or masked actor is labelled in the app language,
// while a named user keeps the name the server recorded.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import {
  findByType,
  formatDate,
  type I,
  makeAuditEvent,
  makeAuditFinding,
  makeFindingEventsPage,
  makeReport,
  renderScreen,
  resetQueryMocks,
  setEventsState,
  setQueryState,
  unmountScreens,
} from './audit-report-screen.test-helpers';
import { act } from '@/test/renderer';

const FINDING = makeAuditFinding();

const PERSONAL_OWNER = { type: 'user', id: 'u1', displayName: 'Personal owner' } as const;
const ORGANIZATION_OWNER = {
  type: 'organization',
  id: 'o1',
  displayName: 'Acme Operations',
} as const;

function timestampReport(
  findings: unknown[] = [FINDING],
  owner: typeof PERSONAL_OWNER | typeof ORGANIZATION_OWNER = PERSONAL_OWNER
) {
  return makeReport({
    owner,
    summary: {
      findingCount: findings.length,
      activityCount: 1,
      bySeverity: { critical: 0, high: 1, medium: 0, low: 0 },
    },
    findings,
  });
}

function renderReport(
  findings: unknown[] = [FINDING],
  owner: typeof PERSONAL_OWNER | typeof ORGANIZATION_OWNER = PERSONAL_OWNER,
  events: ReturnType<typeof makeAuditEvent>[] = []
): I {
  setEventsState({
    pages: events.length > 0 ? [makeFindingEventsPage(events)] : [],
  });
  setQueryState({ data: { status: 'ok', summary: timestampReport(findings, owner) } });
  return renderScreen('personal').root;
}

function renderedText(root: I): string[] {
  const texts = findByType(root, 'Text');
  return texts
    .map(node => {
      const children: unknown[] = Array.isArray(node.props.children)
        ? node.props.children
        : [node.props.children];
      return children.filter((child): child is string => typeof child === 'string').join('');
    })
    .filter(value => value.length > 0);
}

function eventWithActor(
  id: string,
  actor: Record<string, unknown>
): ReturnType<typeof makeAuditEvent> {
  return {
    ...makeAuditEvent(),
    id,
    actor: actor as ReturnType<typeof makeAuditEvent>['actor'],
  };
}

describe('AuditReportScreen timestamps and actor labels', () => {
  beforeEach(resetQueryMocks);

  afterEach(async () => {
    unmountScreens();
    await i18n.changeLanguage('en');
  });

  it('shows the generation clock and an explicit UTC marker', () => {
    const root = renderReport();

    expect(formatDate).toHaveBeenCalledWith('2026-01-02T00:00:00.000Z', expect.any(String), {
      timeZone: 'UTC',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    expect(renderedText(root)).toContain(
      i18n.t('securityAgent.auditReport.generated', {
        generatedAt: '2026-01-02T00:00:00.000Z UTC',
      })
    );
  });

  it('labels the empty report period as UTC under the owner it belongs to', () => {
    const root = renderReport([], ORGANIZATION_OWNER);
    const period = { start: '2026-01-01T00:00:00.000Z', end: '2026-01-01' };
    const lines = renderedText(root);

    // The owner is the header's subtitle, so an empty report still says whose
    // window it covers; the heading carries the "no activity" statement, so the
    // period line states the window once and nothing repeats it in prose.
    expect(lines).toEqual([
      ORGANIZATION_OWNER.displayName,
      i18n.t('securityAgent.auditReport.noActivity'),
      i18n.t('securityAgent.auditReport.periodUtc', period),
    ]);
    expect(lines.at(-1)).toMatch(/ · UTC$/);
  });

  it.each(['en', 'de', 'ar'])('keeps the zone marker on the empty period in %s', async language => {
    await i18n.changeLanguage(language);
    const root = renderReport([]);

    expect(renderedText(root).at(-1)).toMatch(/ · UTC$/);
  });

  it('labels the event actor in the app language and keeps a named user verbatim', async () => {
    await i18n.changeLanguage('de');
    const events = [
      eventWithActor('system', {
        type: 'system',
        displayName: 'Kilo system',
        masked: false,
      }),
      eventWithActor('admin', {
        type: 'user',
        id: '00000000-0000-0000-0000-000000000000',
        displayName: 'Kilo Admin',
        masked: true,
        maskedKind: 'kilo_admin',
      }),
      // A response that predates `maskedKind` still gets a localized label.
      eventWithActor('masked', {
        type: 'user',
        id: '00000000-0000-0000-0000-000000000000',
        displayName: 'Masked user',
        masked: true,
      }),
      eventWithActor('named', {
        type: 'user',
        id: 'customer-user',
        displayName: 'Ada Lovelace',
        masked: false,
      }),
    ];
    const root = renderReport([FINDING], PERSONAL_OWNER, events);
    const section = findByType(root, 'CollapsibleSection').find(
      node => node.props.title === FINDING.title
    );
    const toggle = section?.props.onToggle as (() => void) | undefined;
    if (!toggle) {
      throw new Error('no finding section');
    }
    act(() => {
      toggle();
    });

    const prefix = '2026-01-01T00:00:00.000Z UTC · ';
    expect(renderedText(root).filter(line => line.startsWith(prefix))).toEqual([
      `${prefix}${i18n.t('securityAgent.auditReport.actorSystem')}`,
      `${prefix}${i18n.t('securityAgent.auditReport.actorMaskedKiloAdmin')}`,
      `${prefix}${i18n.t('securityAgent.auditReport.actorMaskedUser')}`,
      `${prefix}Ada Lovelace`,
    ]);
  });
});
