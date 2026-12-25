'use client';

import { useState } from 'react';
import type { AlertingBaseline, BaselineEntry } from '@/app/admin/alerting/types';

export function useBaselineState() {
  const [baselines, setBaselines] = useState<Record<string, BaselineEntry<AlertingBaseline>>>({});

  const setLoading = (modelId: string) => {
    setBaselines(prev => ({
      ...prev,
      [modelId]: { status: 'loading' },
    }));
  };

  const setBaseline = (modelId: string, baseline: AlertingBaseline | null) => {
    setBaselines(prev => ({
      ...prev,
      [modelId]: { status: 'loaded', baseline },
    }));
  };

  const setError = (modelId: string, message: string) => {
    setBaselines(prev => ({
      ...prev,
      [modelId]: { status: 'error', message },
    }));
  };

  return {
    baselines,
    setLoading,
    setBaseline,
    setError,
  };
}
