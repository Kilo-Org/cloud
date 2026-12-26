import { useQuery } from '@tanstack/react-query';
import type { QueryObserverResult, RefetchOptions } from '@tanstack/react-query';
import type { SignedInAccount } from '@/src/shared/account-credential';
import { EXTENSION_UTS_SCOPES } from '@/src/shared/uts-scopes';
import { fetchKiloGatewayModels } from '@/src/shared/kilo-api-client';
import type { KiloGatewayModelOption } from '@/src/shared/kilo-api-client';
import { getGatewayModelsQueryKey } from '@/src/shared/side-panel-query-options';
import { useAccountCredential } from './account-credential-context';

const emptyModelOptions: KiloGatewayModelOption[] = [];
const GATEWAY_MODELS_STALE_TIME_MS = 5 * 60_000;
const GATEWAY_MODELS_GC_TIME_MS = 10 * 60_000;
const fetchFromWindow = (input: string, init?: RequestInit): Promise<Response> =>
  fetch(input, init);

interface UseGatewayModelsResult {
  readonly isLoaded: boolean;
  readonly modelLoadError: string | undefined;
  readonly isLoading: boolean;
  readonly modelOptions: KiloGatewayModelOption[];
  readonly refetchModels: (
    options?: RefetchOptions
  ) => Promise<QueryObserverResult<KiloGatewayModelOption[]>>;
}

export const useGatewayModels = ({
  auth,
  enabled = true,
  organizationId,
}: {
  auth: SignedInAccount;
  enabled?: boolean;
  organizationId: string | undefined;
}): UseGatewayModelsResult => {
  const credential = useAccountCredential();
  const query = useQuery({
    enabled: enabled && auth.identity !== '',
    gcTime: GATEWAY_MODELS_GC_TIME_MS,
    queryFn: async ({ signal }) =>
      fetchKiloGatewayModels({
        apiBaseUrl: credential.apiBaseUrl,
        fetch: fetchFromWindow,
        organizationId,
        signal,
        token: await credential.tokenFor(EXTENSION_UTS_SCOPES.gatewayInference),
      }),
    queryKey: getGatewayModelsQueryKey({ organizationId, token: auth.identity }),
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    staleTime: GATEWAY_MODELS_STALE_TIME_MS,
  });

  return {
    isLoaded: query.isSuccess || query.isError,
    isLoading: query.isLoading,
    modelLoadError: query.isError ? 'Could not load models.' : undefined,
    modelOptions: query.data ?? emptyModelOptions,
    refetchModels: query.refetch,
  };
};
