import { useQuery } from '@tanstack/react-query';
import type { QueryObserverResult, RefetchOptions } from '@tanstack/react-query';
import type { SignedInAccount } from '@/src/shared/account-credential';
import { fetchKiloGatewayModels } from '@/src/shared/kilo-api-client';
import type { KiloGatewayModelOption } from '@/src/shared/kilo-api-client';
import { getGatewayModelsQueryKey } from '@/src/shared/side-panel-query-options';
import { useAccountCredential } from './account-credential-context';

const emptyModelOptions: KiloGatewayModelOption[] = [];
const gatewayModelsCacheMs = 5 * 60 * 1000;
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
  auth: SignedInAccount;
  organizationId: string | undefined;
}): UseGatewayModelsResult => {
  const credential = useAccountCredential();
  const query = useQuery({
    enabled: auth.identity !== '',
    gcTime: gatewayModelsCacheMs,
    queryFn: async ({ signal }) =>
      fetchKiloGatewayModels({
        apiBaseUrl: credential.apiBaseUrl,
        fetch: fetchFromWindow,
        organizationId,
        signal,
        token: await credential.tokenFor('kilo-gateway:inference'),
      }),
    queryKey: getGatewayModelsQueryKey({ organizationId, token: auth.identity }),
    refetchOnReconnect: false,
    staleTime: gatewayModelsCacheMs,
  });

  return {
    isLoading: query.isLoading,
    modelLoadError: query.isError ? 'Could not load models.' : undefined,
    modelOptions: query.data ?? emptyModelOptions,
    refetchModels: query.refetch,
  };
};
