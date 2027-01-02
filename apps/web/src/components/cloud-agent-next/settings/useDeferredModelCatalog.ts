import { useCallback, useEffect, useRef, useState } from 'react';
import { useModelSelectorList } from '@/lib/hooks/use-openrouter-models';
import { MODEL_CATALOG_CACHE_OPTIONS } from '@/lib/cloud-agent/constants';

export function useDeferredModelCatalog(eager: boolean) {
  const [modelCatalogRequested, setModelCatalogRequested] = useState(false);
  const cachedCatalogErrorRef = useRef<unknown>(undefined);
  const modelCatalogEnabled = modelCatalogRequested || eager;
  const {
    data: modelsData,
    isLoading: modelsLoading,
    isFetching: modelsFetching,
    error: modelsError,
    refetch: refetchModelCatalog,
  } = useModelSelectorList(undefined, modelCatalogEnabled, 'member', MODEL_CATALOG_CACHE_OPTIONS);
  const requestModelCatalog = useCallback(() => {
    // The shared query entry can hold an error from another surface. Only show
    // an error produced by an attempt made after picker intent.
    cachedCatalogErrorRef.current = modelsError;
    if (!modelCatalogRequested) setModelCatalogRequested(true);
    // If the query was already enabled (saved override) or failed on an earlier
    // attempt, enabling it again does not start a fetch. Retry on intent so the
    // error can surface and the user can recover.
    if (modelCatalogEnabled && modelsError && !modelsFetching) {
      void refetchModelCatalog();
    }
  }, [
    modelCatalogEnabled,
    modelCatalogRequested,
    modelsError,
    modelsFetching,
    refetchModelCatalog,
  ]);

  useEffect(() => {
    // Once a fetch starts, any previous error is stale. Whatever settles is
    // produced by the attempt that followed picker intent.
    if (modelsFetching) cachedCatalogErrorRef.current = undefined;
  }, [modelsFetching]);

  // Only a successful catalog response proves a saved model is gone. While the
  // list loads, or a refresh fails while React Query keeps the last response,
  // the saved override may still be usable.
  const catalogLoaded = modelsData !== undefined && !modelsError;
  const intentCatalogError =
    modelCatalogRequested && modelsError !== cachedCatalogErrorRef.current ? modelsError : null;
  const catalogError =
    !modelsFetching && intentCatalogError
      ? 'Models could not be loaded. Reload the page to try again.'
      : undefined;
  // On the commit that flips the query to enabled, React Query has not started
  // fetching yet, so isLoading still reflects the disabled query. Clear loading
  // once a fetch settles in an error state.
  const catalogLoading = modelCatalogRequested
    ? !catalogError && (!modelsData || modelsFetching)
    : modelCatalogEnabled
      ? modelsFetching || (!modelsError && !modelsData)
      : modelsLoading;

  return {
    modelsData,
    modelCatalogEnabled,
    requestModelCatalog,
    catalogError,
    catalogLoading,
    catalogLoaded,
  };
}
