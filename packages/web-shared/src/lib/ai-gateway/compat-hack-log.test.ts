import { createCompatHackReporter } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';

function setup(maxLogsPerWindow = 2) {
  let time = 0;
  const lines: Array<{ message: string; details: Record<string, unknown> }> = [];
  const report = createCompatHackReporter({
    now: () => time,
    log: (message, details) => lines.push({ message, details }),
    windowMs: 1000,
    maxLogsPerWindow,
  });
  return {
    report,
    lines,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

describe('createCompatHackReporter', () => {
  it('logs at most the window budget per hack and reports suppressed lines afterwards', () => {
    const { report, lines, advance } = setup();
    for (let i = 0; i < 5; i++)
      report('kimi-sampling-params-removed', { model: 'moonshotai/kimi' });
    expect(lines).toHaveLength(2);

    advance(1000);
    report('kimi-sampling-params-removed');
    expect(lines).toHaveLength(3);
    expect(lines[2]).toEqual({
      message: '[compat-hack] kimi-sampling-params-removed',
      details: { hack: 'kimi-sampling-params-removed', suppressedInPreviousWindow: 3 },
    });
  });

  it('budgets each hack separately', () => {
    const { report, lines } = setup(1);
    report('a');
    report('a');
    report('b');
    expect(lines.map(line => line.details.hack)).toEqual(['a', 'b']);
  });

  it('bounds string and list details and drops undefined values', () => {
    const { report, lines } = setup();
    const fields = Array.from({ length: 25 }, (_, i) => `field${i}`);
    report('hack', { model: 'x'.repeat(300), fields, absent: undefined, count: 3 });
    const details = lines[0].details;
    expect(details.model).toBe(`${'x'.repeat(200)}…`);
    expect(details.fields).toHaveLength(20);
    expect(details.fieldsTotal).toBe(25);
    expect(details.count).toBe(3);
    expect('absent' in details).toBe(false);
  });
});
