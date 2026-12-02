import { useQuery } from '@tanstack/react-query';
import type { QueryObserverResult, RefetchOptions } from '@tanstack/react-query';
import { getKiloApiBaseUrl } from '@/src/shared/auth';
import type { StoredAuth } from '@/src/shared/auth';
import { fetchKiloGatewayModels } from '@/src/shared/kilo-api-client';
import type { KiloGatewayModelOption } from '@/src/shared/kilo-api-client';
import { getGatewayModelsQueryKey } from '@/src/shared/side-panel-query-options';
import { useAccountCredential } from './account-credential-context';

const apiBaseUrl = getKiloApiBaseUrl();
const emptyModelOptions: KiloGatewayModelOption[] = [];
const fetchFromWindow = (input: string, init?: RequestInit): Promise<Response> =>
  fetch(input, init);

interface UseGatewayModelsResult {
  readonly modelLoadError: string | undefined;
  readonly isLoading: boolean;
  readonly modelOptions: KiloGatewayModelOption[];
  readonly refetchModels: (
    options?: RefetchOptions
  ) => Promise<QueryObserverResult<KiloGatewayModelOption[]>>;
}

export const useGatewayModels = ({
  auth,
  organizationId,
}: {
  auth: StoredAuth;
  organizationId: string | undefined;
}): UseGatewayModelsResult => {
  const credential = useAccountCredential();
  const query = useQuery({
    enabled: auth.token !== '',
    queryFn: async ({ signal }) =>
      fetchKiloGatewayModels({
        apiBaseUrl,
        fetch: fetchFromWindow,
        organizationId,
        signal,
        token: await credential.tokenFor('kilo-gateway:inference'),
      }),
    queryKey: getGatewayModelsQueryKey({ organizationId, token: auth.token }),
  });

  return {
    isLoading: query.isLoading,
    modelLoadError: query.isError ? 'Could not load models.' : undefined,
    modelOptions: query.data ?? emptyModelOptions,
    refetchModels: query.refetch,
  };
};
