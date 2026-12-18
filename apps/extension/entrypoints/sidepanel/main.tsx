import './style.css';
import { QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { createSidePanelQueryClient } from '@/src/shared/side-panel-query-options';
import { extensionUtsTarget } from '@/src/shared/uts-target';
import { ProductionEntry } from './production-entry';

const root = document.querySelector('#root');

if (!(root instanceof HTMLElement)) {
  throw new Error('Side panel root element was not found.');
}

const queryClient = createSidePanelQueryClient();

// Every build signs in with UTS: local builds use the local issuer, release builds use production.
// There is no legacy device-code entry and no build-time switch.
createRoot(root).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <ProductionEntry target={extensionUtsTarget()} />
    </QueryClientProvider>
  </React.StrictMode>
);
