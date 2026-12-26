import Check from 'lucide-react';
import { ChevronDown, ChevronRight, X, Pencil as EditIcon } from 'lucide-react';
import * as HeroIcons from '@heroicons/react/24/outline';
import { FaBell } from 'react-icons/fa';
import { Button } from '@/components/ui/button';
import type { ReactNode } from 'react';

declare const isExpanded: boolean;
declare const label: string;

export const flagged = [
  // reported
  <Button>
    <Check />
  </Button>,
  // reported
  <button>
    <X />
  </button>,
  // reported
  <button>
    <EditIcon />
  </button>,
  // reported
  <button>
    <HeroIcons.AcademicCap />
  </button>,
  // reported
  <Button>
    <FaBell />
  </Button>,
  // reported
  <button>
    <svg viewBox="0 0 16 16" />
  </button>,
  // reported
  <button>
    <Check />
    <X />
  </button>,
  // reported
  <Button>
    <Check />
  </Button>,
  // reported
  <button aria-label="">
    <Check />
  </button>,
  // reported
  <button aria-label="   ">
    <Check />
  </button>,
  // reported
  <button title="">
    <Check />
  </button>,
  // reported
  <Button asChild={false}>
    <Check />
  </Button>,
  // reported
  <button aria-hidden={false}>
    <Check />
  </button>,
  // reported
  <button>{isExpanded ? <ChevronDown /> : <ChevronRight />}</button>,
  // reported
  <button>{isExpanded ? <Check /> : null}</button>,
  // reported
  <button>{isExpanded ? <Check /> : undefined}</button>,
  // reported
  <button title={isExpanded ? 'Expanded' : undefined}>
    <Check />
  </button>,
  // reported
  <button aria-label={isExpanded ? 'Expanded' : ''}>
    <Check />
  </button>,
  // reported
  <button aria-label={'' as const}>
    <Check />
  </button>,
  // reported
  <button title={isExpanded && 'Expanded'}>
    <Check />
  </button>,
  // reported
  <button title={isExpanded || undefined}>
    <Check />
  </button>,
  // reported
  <button aria-label={isExpanded ?? undefined}>
    <Check />
  </button>,
  // reported
  <button aria-label={undefined}>
    <Check />
  </button>,
  // reported
  <button>{(isExpanded ? <Check /> : null) || null}</button>,
  // reported
  <button>{(isExpanded ? <Check /> : null) ?? null}</button>,
  // reported
  <button>{(isExpanded ? <Check /> : null) || <X />}</button>,
  // reported
  <button>{<Check /> || 'Fallback'}</button>,
  // reported
  <button>{<Check /> ?? 'Fallback'}</button>,
  // reported
  <button>{label && <Check />}</button>,
  // reported
  <button>{isExpanded && <Check />}</button>,
  // reported
  <button>{1 && <Check />}</button>,
  // reported
  <button>{(<Check />) as ReactNode}</button>,
  // reported
  <button>{(<Check />) as ReactNode}</button>,
];
