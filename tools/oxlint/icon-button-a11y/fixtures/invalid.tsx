import Check from 'lucide-react';
import { X, Pencil as EditIcon } from 'lucide-react';
import * as HeroIcons from '@heroicons/react/24/outline';
import { FaBell } from 'react-icons/fa';
import { Button } from '@/components/ui/button';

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
];
