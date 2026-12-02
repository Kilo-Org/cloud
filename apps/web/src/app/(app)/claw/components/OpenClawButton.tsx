'use client';

import { ExternalLink } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useClawContext } from './ClawContext';

type OpenClawButtonProps = {
  canShow: boolean;
  /** Null when the deployment has no KiloClaw destination; no button is shown then. */
  gatewayUrl: string | null;
  label?: string;
  className?: string;
};

export function OpenClawButton({
  canShow,
  gatewayUrl,
  label = 'Open',
  className,
}: OpenClawButtonProps) {
  const { organizationId } = useClawContext();

  if (!canShow || !gatewayUrl) return null;

  return (
    <form method="post" action="/api/kiloclaw/access-ticket" target="_blank" rel="noopener">
      {organizationId && <input type="hidden" name="organizationId" value={organizationId} />}
      <Button type="submit" variant="primary" className={className}>
        <ExternalLink className="mr-2 h-4 w-4" />
        {label}
      </Button>
    </form>
  );
}
