import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

type CliConfirm = (message: string) => Promise<boolean>;
type QuestionHandler = (prompt: string, callback: (answer: string) => void) => void;

const mockQuestion = jest.fn<QuestionHandler>();
const mockClose = jest.fn<() => void>();

jest.mock('readline', () => ({
  createInterface: () => ({
    question: mockQuestion,
    close: mockClose,
  }),
}));

let cliConfirm: CliConfirm;

beforeAll(async () => {
  ({ cliConfirm } = await import('@/scripts/lib/cli-confirm'));
});

describe('cliConfirm', () => {
  beforeEach(() => {
    mockQuestion.mockReset();
    mockClose.mockReset();
  });

  it('resolves true when the operator confirms', async () => {
    mockQuestion.mockImplementation((_prompt, callback) => callback('yes'));

    await expect(cliConfirm('Proceed?')).resolves.toBe(true);
    expect(mockQuestion).toHaveBeenCalledWith('Proceed? (y/N): ', expect.any(Function));
    expect(mockClose).toHaveBeenCalledTimes(1);
  });

  it('resolves false without exiting the process when the operator declines', async () => {
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit should not be called');
    }) as never);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    mockQuestion.mockImplementation((_prompt, callback) => callback('n'));

    try {
      await expect(cliConfirm('Proceed?')).resolves.toBe(false);
      expect(logSpy).toHaveBeenCalledWith("Exiting because you didn't confirm");
      expect(exitSpy).not.toHaveBeenCalled();
      expect(mockClose).toHaveBeenCalledTimes(1);
    } finally {
      exitSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});
