import { randomUUID } from 'node:crypto';
import {
  KFACTORY_VIEWER_MESSAGES_VIEWS,
  KFACTORY_VIEWER_TABS,
  buildKFactoryViewerHref,
  configurationHref,
  configurationJournalCursorHref,
  documentHref,
  folderHref,
  handoffHref,
  handoffsCursorHref,
  journalCursorHref,
  messageHref,
  messagesCursorHref,
  messagesViewHref,
  parseKFactoryViewerQuery,
  promptRevisionHref,
  clearHandoffHref,
  refreshHref,
  taskHref,
  unitHref,
} from './viewer-query';

describe('KFactory viewer query handling', () => {
  it('parses valid selection parameters and ignores unrecognized keys', () => {
    const task = randomUUID();
    const revision = randomUUID();
    const document = randomUUID();
    const cursor = randomUUID();
    const parsed = parseKFactoryViewerQuery({
      task,
      revision,
      document,
      documentRevision: document,
      journalCursor: cursor,
      messagesView: 'open-questions',
      ignored: 'value',
    });

    expect(parsed.invalid.size).toBe(0);
    expect(parsed.query).toEqual({
      task,
      revision,
      document,
      documentRevision: document,
      journalCursor: cursor,
      messagesView: 'open-questions',
      tab: 'execution',
    });
  });

  it('records invalid ids and ambiguous repeated parameters without placing them in the query', () => {
    const valid = randomUUID();
    const parsed = parseKFactoryViewerQuery({
      task: 'not-a-uuid',
      revision: [valid, randomUUID()],
      document: '',
      messagesView: 'unknown',
      configuration: valid,
    });

    expect(parsed.query).toEqual({ configuration: valid, tab: 'execution' });
    expect([...parsed.invalid].sort()).toEqual(
      ['document', 'messagesView', 'revision', 'task'].sort()
    );
  });

  it('switches to execution when an execution-scoped parameter is invalid', () => {
    const task = randomUUID();
    const invalidValues = {
      unit: 'not a valid unit',
      view: 'grid',
      revision: 'not-a-uuid',
      message: 'not-a-uuid',
      handoff: 'not-a-uuid',
      handoffRevision: 'not-a-uuid',
      messagesView: 'unknown',
      messagesCursor: 'not-a-uuid',
      handoffsCursor: 'not-a-uuid',
      journalCursor: 'not-a-uuid',
      publicationsCursor: 'not-a-uuid',
    } as const;
    for (const [key, value] of Object.entries(invalidValues)) {
      const parsed = parseKFactoryViewerQuery({ task, [key]: value });
      expect(parsed.invalid.has(key as keyof typeof invalidValues)).toBe(true);
      expect(parsed.query).toEqual({ task, tab: 'execution' });
    }
  });

  it('builds deterministic internal hrefs and omits invalid/unknown selection', () => {
    const task = randomUUID();
    const configuration = randomUUID();
    expect(
      buildKFactoryViewerHref(
        { task, configuration, messagesView: 'open-questions' },
        { document: randomUUID() }
      )
    ).toMatch(new RegExp(`^/kfactory\\?task=${task}&configuration=${configuration}`));
    expect(buildKFactoryViewerHref({}, {})).toBe('/kfactory');
    expect(refreshHref({ task, document: undefined })).toBe(`/kfactory?task=${task}`);
  });

  it('resets the right pane on task and milestone changes, preserving the execution view', () => {
    const configuration = randomUUID();
    const revision = randomUUID();
    const document = randomUUID();
    const handoff = randomUUID();
    const message = randomUUID();
    const task = randomUUID();
    const cursor = randomUUID();
    const query = {
      configuration,
      revision,
      document,
      documentRevision: document,
      milestone: 'old',
      unit: 'old-unit',
      tab: 'execution' as const,
      view: 'diagram' as const,
      handoff,
      handoffRevision: handoff,
      handoffsCursor: cursor,
      message,
      messagesCursor: cursor,
      messagesView: 'open-questions' as const,
      journalCursor: cursor,
      task: randomUUID(),
    };

    const href = taskHref(query, task);
    const parsed = parseKFactoryViewerQuery(
      Object.fromEntries(new URL(href, 'http://localhost').searchParams.entries())
    );

    expect(parsed.query).toEqual({ task, tab: 'execution', view: 'diagram' });
    expect(taskHref(query, task, 'm1')).toBe(
      `/kfactory?task=${task}&milestone=m1&tab=execution&view=diagram`
    );
  });

  it('keeps and clears selection helpers for versions, paging and views', () => {
    const task = randomUUID();
    const revision = randomUUID();
    const configuration = randomUUID();
    const configurationRevision = randomUUID();
    const document = randomUUID();
    const documentRevision = randomUUID();
    const handoff = randomUUID();
    const handoffRevision = randomUUID();
    const message = randomUUID();
    const cursor = randomUUID();

    expect(promptRevisionHref({ task }, revision)).toBe(
      `/kfactory?task=${task}&revision=${revision}&tab=execution`
    );
    expect(
      configurationHref(
        { task, configuration, configurationJournalCursor: cursor },
        configuration,
        configurationRevision
      )
    ).toBe(
      `/kfactory?task=${task}&configuration=${configuration}&configurationRevision=${configurationRevision}`
    );
    expect(configurationJournalCursorHref({ task, configuration }, cursor)).toBe(
      `/kfactory?task=${task}&configuration=${configuration}&configurationJournalCursor=${cursor}`
    );
    expect(documentHref({ task }, document, documentRevision)).toBe(
      `/kfactory?task=${task}&document=${document}&documentRevision=${documentRevision}`
    );
    expect(documentHref({ task, document }, document)).toBe(
      `/kfactory?task=${task}&document=${document}`
    );
    expect(folderHref({ task, document, documentRevision, milestone: 'm1' }, 'docs/api')).toBe(
      `/kfactory?task=${task}&milestone=m1&folder=docs%2Fapi`
    );
    expect(handoffHref({ task }, handoff, handoffRevision)).toBe(
      `/kfactory?task=${task}&handoff=${handoff}&handoffRevision=${handoffRevision}`
    );
    expect(handoffsCursorHref({ task }, cursor)).toBe(
      `/kfactory?task=${task}&handoffsCursor=${cursor}`
    );
    expect(messageHref({ task }, message)).toBe(`/kfactory?task=${task}&message=${message}`);
    expect(
      messagesViewHref({ task, messagesView: 'open-questions', messagesCursor: cursor }, 'all')
    ).toBe(`/kfactory?task=${task}`);
    expect(messagesViewHref({ task }, 'open-questions')).toBe(
      `/kfactory?task=${task}&messagesView=open-questions`
    );
    expect(messagesCursorHref({ task, messagesView: 'open-questions' }, cursor)).toBe(
      `/kfactory?task=${task}&messagesCursor=${cursor}&messagesView=open-questions`
    );
    expect(journalCursorHref({ task }, cursor)).toBe(
      `/kfactory?task=${task}&journalCursor=${cursor}`
    );
  });

  it('round-trips shared messages views and derives execution tab inference consistently', () => {
    const task = randomUUID();

    for (const view of Object.values(KFACTORY_VIEWER_MESSAGES_VIEWS)) {
      const href = messagesViewHref({ task }, view);
      const parsed = parseKFactoryViewerQuery(
        Object.fromEntries(new URL(href, 'https://example.test').searchParams.entries())
      );
      expect(parsed.query.messagesView).toBe(
        view === KFACTORY_VIEWER_MESSAGES_VIEWS.all ? undefined : view
      );
      expect(parsed.query.tab).toBe(
        view === KFACTORY_VIEWER_MESSAGES_VIEWS.all ? undefined : KFACTORY_VIEWER_TABS.execution
      );
    }

    expect(
      parseKFactoryViewerQuery({ task, messagesView: KFACTORY_VIEWER_MESSAGES_VIEWS.all }).query.tab
    ).toBe(undefined);

    expect(parseKFactoryViewerQuery({ task, unit: 'unit-a' }).query.tab).toBe(
      KFACTORY_VIEWER_TABS.execution
    );
    expect(buildKFactoryViewerHref({ task, tab: KFACTORY_VIEWER_TABS.execution })).toBe(
      `/kfactory?task=${task}&tab=${KFACTORY_VIEWER_TABS.execution}`
    );
  });

  it('keeps refresh, history, paging and selection links inside an organization route', () => {
    const task = randomUUID();
    const document = randomUUID();
    const cursor = randomUUID();
    const basePath = '/organizations/11111111-1111-4111-8111-111111111111/kfactory';

    expect(refreshHref({ task }, basePath)).toBe(`${basePath}?task=${task}`);
    expect(buildKFactoryViewerHref({}, {}, basePath)).toBe(basePath);
    expect(taskHref({ task }, task, 'm1', basePath)).toBe(`${basePath}?task=${task}&milestone=m1`);
    expect(unitHref({ task }, 'unit-a', 'm1', basePath)).toBe(
      `${basePath}?task=${task}&milestone=m1&unit=unit-a&tab=execution`
    );
    expect(documentHref({ task }, document, undefined, basePath)).toBe(
      `${basePath}?task=${task}&document=${document}`
    );
    expect(folderHref({ task }, 'docs', basePath)).toBe(`${basePath}?task=${task}&folder=docs`);
    expect(journalCursorHref({ task }, cursor, basePath)).toBe(
      `${basePath}?task=${task}&journalCursor=${cursor}`
    );
    expect(clearHandoffHref({ task }, basePath)).toBe(`${basePath}?task=${task}`);
    expect(messagesViewHref({ task }, 'open-questions', basePath)).toBe(
      `${basePath}?task=${task}&messagesView=open-questions`
    );
  });
});
