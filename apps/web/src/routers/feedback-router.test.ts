import { NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { POST } from '@/app/feedback/route';
import { submitUserFeedback } from '@/lib/feedback/submit';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/user/server'),
  getUserFromAuth: jest.fn(),
}));
jest.mock('@/lib/feedback/submit', () => ({ submitUserFeedback: jest.fn() }));

const mockedSubmit = jest.mocked(submitUserFeedback);

function post(body: unknown) {
  return POST(
    new NextRequest('http://localhost:3000/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer synthetic-token' },
      body: JSON.stringify(body),
    })
  );
}

describe('POST /feedback input bounds', () => {
  beforeEach(() => {
    mockedSubmit.mockReset().mockResolvedValue({ id: 'feedback-1' });
    jest
      .mocked(getUserFromAuth)
      .mockResolvedValue({ user: { id: 'user-1' }, authFailedResponse: null } as never);
  });

  it.each([
    ['text', { feedback_text: 'x'.repeat(50_001) }],
    ['label', { feedback_text: 'ok', source: 'x'.repeat(257) }],
    [
      'context nesting',
      { feedback_text: 'ok', context_json: { log: `${'['.repeat(33)}${']'.repeat(33)}` } },
    ],
  ])('refuses feedback over the tRPC %s bound', async (_bound, body) => {
    expect((await post(body)).status).toBe(400);
    expect(mockedSubmit).not.toHaveBeenCalled();
  });

  it('accepts feedback at the service text and context bounds', async () => {
    const response = await post({
      feedback_text: 'x'.repeat(50_000),
      context_json: { log: 'x'.repeat(60_000) },
    });

    expect(response.status).toBe(200);
    expect(mockedSubmit).toHaveBeenCalledTimes(1);
  });

  it('stores feedback within the bounds', async () => {
    const response = await post({ feedback_text: 'It works', context_json: { page: 'home' } });

    expect(response.status).toBe(200);
    expect(mockedSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ feedbackText: 'It works', contextJson: { page: 'home' } })
    );
  });
});
