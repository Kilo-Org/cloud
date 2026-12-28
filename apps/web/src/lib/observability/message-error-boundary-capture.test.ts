import * as Sentry from '@sentry/nextjs';
import { MessageErrorBoundary } from '../../components/cloud-agent-next/MessageErrorBoundary';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const mockCaptureException = Sentry.captureException as jest.Mock;

describe('MessageErrorBoundary', () => {
  it('captures the rendering error to Sentry on componentDidCatch', () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const boundary = new MessageErrorBoundary({ children: null });
    const error = new Error('message render exploded');
    boundary.componentDidCatch(error, { componentStack: '' });
    expect(mockCaptureException).toHaveBeenCalledWith(error);
  });
});
