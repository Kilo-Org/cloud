import { createCompatHackReporter } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';

function setup() {
  const lines: Array<{ message: string; details: Record<string, unknown> }> = [];
  const reporter = createCompatHackReporter({
    log: (message, details) => lines.push({ message, details }),
  });
  return { ...reporter, lines };
}

describe('createCompatHackReporter', () => {
  it('logs each hack at most once per request scope', async () => {
    const { reportCompatHack, withCompatHackScope, lines } = setup();
    await withCompatHackScope(async () => {
      reportCompatHack('kimi-sampling-params-removed', { model: 'moonshotai/kimi' });
      await Promise.resolve();
      reportCompatHack('kimi-sampling-params-removed', { model: 'moonshotai/kimi' });
      reportCompatHack('mistral-tool-strict-removed');
    });
    expect(lines).toEqual([
      {
        message: '[compat-hack] kimi-sampling-params-removed',
        details: { hack: 'kimi-sampling-params-removed', model: 'moonshotai/kimi' },
      },
      {
        message: '[compat-hack] mistral-tool-strict-removed',
        details: { hack: 'mistral-tool-strict-removed' },
      },
    ]);
  });

  it('gives each request its own scope and keeps the outer scope when nested', async () => {
    const { reportCompatHack, withCompatHackScope, lines } = setup();
    await Promise.all([
      withCompatHackScope(async () => reportCompatHack('hack')),
      withCompatHackScope(async () => {
        reportCompatHack('hack');
        withCompatHackScope(() => reportCompatHack('hack'));
      }),
    ]);
    expect(lines).toHaveLength(2);
  });

  it('logs every call outside a request scope', () => {
    const { reportCompatHack, lines } = setup();
    reportCompatHack('hack');
    reportCompatHack('hack');
    expect(lines).toHaveLength(2);
  });

  it('bounds string and list details and drops undefined values', () => {
    const { reportCompatHack, lines } = setup();
    const fields = Array.from({ length: 25 }, (_, i) => `field${i}`);
    reportCompatHack('hack', { model: 'x'.repeat(300), fields, absent: undefined, count: 3 });
    const details = lines[0].details;
    expect(details.model).toBe(`${'x'.repeat(200)}…`);
    expect(details.fields).toHaveLength(20);
    expect(details.fieldsTotal).toBe(25);
    expect(details.count).toBe(3);
    expect('absent' in details).toBe(false);
  });

  it('logs values of an unexpected runtime type as their type', () => {
    const { reportCompatHack, lines } = setup();
    const untyped = { object: { secret: 'x' }, list: [null, 1, { secret: 'x' }] };
    reportCompatHack('hack', untyped as unknown as Record<string, string>);
    expect(lines[0].details).toEqual({
      hack: 'hack',
      object: '<object>',
      list: [null, 1, '<object>'],
    });
  });
});
