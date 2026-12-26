import Check from 'lucide-react';
import { X as CloseIcon } from 'lucide-react';
import * as HeroIcons from '@heroicons/react/24/outline';
import { FaBell } from 'react-icons/fa';
import { Button } from '@/components/ui/button';
import { TooltipTrigger } from '@/components/ui/tooltip';

declare const props: Record<string, unknown>;
declare const label: string;
declare const maybeName: string | undefined;
declare const isExpanded: boolean;
declare const Child: () => unknown;

export const accepted = [
  <button aria-label="Save">
    <Check />
  </button>,
  <button aria-label={label}>
    <Check />
  </button>,
  <button aria-labelledby="save-label">
    <Check />
  </button>,
  <button title="Save">
    <Check />
  </button>,
  <Button aria-label="Cancel">
    <CloseIcon />
  </Button>,
  <button {...props}>
    <Check />
  </button>,
  <Button asChild>
    <Check />
  </Button>,
  <Button asChild={true}>
    <Check />
  </Button>,
  <button aria-hidden="true">
    <Check />
  </button>,
  <button aria-hidden={true}>
    <Check />
  </button>,
  <button aria-hidden={true as const}>
    <Check />
  </button>,
  <button aria-label={'Save' as const}>
    <Check />
  </button>,
  <button aria-label={isExpanded ? 'Collapse' : 'Expand'}>
    <Check />
  </button>,
  <button aria-label={maybeName || 'Fallback'}>
    <Check />
  </button>,
  <button title={maybeName ?? 'Fallback'}>
    <Check />
  </button>,
  <button>
    <Check /> Save
  </button>,
  <button>
    <span className="sr-only">Save</span>
    <Check />
  </button>,
  <button>{label}</button>,
  <button>{label && <Check />}</button>,
  <button>{isExpanded && <Check />}</button>,
  <button>{isExpanded ? <Check /> : label}</button>,
  <button>{(isExpanded ? <Check /> : null) || 'Fallback'}</button>,
  <button>{(isExpanded ? <Check /> : null) ?? 'Fallback'}</button>,
  <button>
    <Check />
    {(isExpanded ? null : undefined) || 'Fallback'}
  </button>,
  <button>
    <Child />
  </button>,
  <button></button>,
  <button aria-label="Capabilities">
    <HeroIcons.AcademicCap />
  </button>,
  <button aria-label="Notifications">
    <FaBell />
  </button>,
  <TooltipTrigger asChild>
    <button aria-label="Alerts">
      <Check />
    </button>
  </TooltipTrigger>,
];
