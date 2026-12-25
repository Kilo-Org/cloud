import { readSearchParam } from './guards';

type IntegrationOutcome = {
  kind: 'success' | 'failure';
  title: string;
  description: string;
};

type IntegrationOutcomeOptions = {
  label: string;
  successDescription: string;
};

/**
 * Maps an integration OAuth callback's `success`/`error` query parameters to the
 * shell outcome view. A present `success` parameter (even empty) means success
 * and takes precedence over `error`. Failure requires a non-empty `error`.
 */
export function integrationOutcome(
  search: Record<string, string | string[] | undefined>,
  { label, successDescription }: IntegrationOutcomeOptions
): IntegrationOutcome | null {
  const success = readSearchParam(search, 'success') !== undefined;
  const error = readSearchParam(search, 'error');

  if (success) {
    return {
      kind: 'success',
      title: `${label} connected`,
      description: successDescription,
    };
  }

  if (error) {
    return {
      kind: 'failure',
      title: `${label} not connected`,
      description: `The ${label} connection did not complete. Close this window and try again from the Kilo App.`,
    };
  }

  return null;
}
