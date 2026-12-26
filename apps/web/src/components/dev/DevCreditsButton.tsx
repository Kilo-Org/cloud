'use client';

import { useState } from 'react';
import { Button } from '@/components/Button';
import { Input } from '@/components/ui/input';
import { DollarSign, Plus } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';

const MODE_CONFIG = {
  add: {
    endpoint: '/api/dev/add-credits',
    icon: Plus,
    label: 'Add',
    loadingLabel: 'Adding...',
    errorId: 'dev-add-amount-error',
    requestError: 'Failed to add credits',
    consoleError: 'Error adding credits:',
    toastFallback: 'Failed to add credits. Please try again.',
  },
  consume: {
    endpoint: '/api/dev/consume-credits',
    icon: DollarSign,
    label: 'Consume',
    loadingLabel: 'Consuming...',
    errorId: 'dev-consume-amount-error',
    requestError: 'Failed to consume credits',
    consoleError: 'Error consuming credits:',
    toastFallback: 'Failed to consume credits. Please try again.',
  },
} as const;

type DevCreditsButtonProps = {
  mode: keyof typeof MODE_CONFIG;
};

export function DevCreditsButton({ mode }: DevCreditsButtonProps) {
  const [amount, setAmount] = useState('');
  const [amountError, setAmountError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const router = useRouter();

  if (process.env.NODE_ENV !== 'development') return null;

  const config = MODE_CONFIG[mode];
  const Icon = config.icon;

  const handleSubmit = async () => {
    const dollarAmount = parseFloat(amount);
    if (isNaN(dollarAmount) || dollarAmount <= 0) {
      setAmountError('Enter an amount greater than 0.');
      return;
    }
    setAmountError(null);

    setIsLoading(true);
    try {
      const response = await fetch(config.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ dollarAmount }),
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || config.requestError);
      }

      setAmount('');

      router.refresh();
    } catch (error) {
      console.error(config.consoleError, error);
      toast.error(error instanceof Error ? error.message : config.toastFallback);
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-2">
        <Input
          type="number"
          step="0.01"
          min="0"
          placeholder="Amount in dollars"
          value={amount}
          onChange={e => {
            setAmount(e.target.value);
            if (amountError) setAmountError(null);
          }}
          className="max-w-[200px]"
          disabled={isLoading}
          aria-invalid={amountError !== null}
          aria-describedby={amountError ? config.errorId : undefined}
        />
        <Button
          type="button"
          variant="secondary"
          size="md"
          className="flex items-center"
          onClick={handleSubmit}
          disabled={isLoading || !amount}
        >
          <Icon className="mr-2 h-4 w-4" />
          {isLoading ? config.loadingLabel : config.label}
        </Button>
      </div>
      {amountError && (
        <p id={config.errorId} className="text-destructive text-xs">
          {amountError}
        </p>
      )}
    </div>
  );
}
