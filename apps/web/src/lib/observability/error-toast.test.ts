import posthog from 'posthog-js';
import { toast } from 'sonner';
import { showErrorToast } from './error-toast';

jest.mock('posthog-js', () => ({ __esModule: true, default: { capture: jest.fn() } }));
jest.mock('sonner', () => ({ toast: { error: jest.fn() } }));

const mockCapture = posthog.capture as jest.Mock;
const mockToastError = toast.error as jest.Mock;

describe('showErrorToast', () => {
  it('shows toast and emits bounded ux_failure without message text', () => {
    mockCapture.mockClear();
    mockToastError.mockClear();
    showErrorToast('save_failed', 'Could not save for user@example.com', {
      flow: 'settings',
      step: 'submit',
    });
    expect(mockToastError).toHaveBeenCalledWith('Could not save for user@example.com', undefined);
    expect(mockCapture).toHaveBeenCalledWith('ux_failure', {
      surface: 'web',
      code: 'save_failed',
      flow: 'settings',
      step: 'submit',
    });
    expect(JSON.stringify(mockCapture.mock.calls)).not.toContain('user@example.com');
  });

  it('still shows toast but does not emit when flow slug is invalid free text', () => {
    mockCapture.mockClear();
    mockToastError.mockClear();
    showErrorToast('generic', 'Nope', { flow: 'Bad Flow With Spaces!' });
    expect(mockToastError).toHaveBeenCalled();
    expect(mockCapture).not.toHaveBeenCalled();
  });
});
