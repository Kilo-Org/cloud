import { Bot, Cloud, Monitor, Puzzle, Terminal, Workflow, type LucideIcon } from 'lucide-react';
import {
  platformBadge,
  type PlatformBadgeTone,
  type PlatformIcon,
} from '@kilocode/app-shared/platforms';
import { cn } from '@/lib/utils';

export const PLATFORM_ICONS: Record<PlatformIcon, LucideIcon> = {
  cloud: Cloud,
  terminal: Terminal,
  bot: Bot,
  monitor: Monitor,
  puzzle: Puzzle,
  workflow: Workflow,
};

const TONE_CLASSES: Record<PlatformBadgeTone, string> = {
  blue: 'bg-blue-500/20 text-blue-400',
  zinc: 'bg-zinc-500/20 text-zinc-400',
  orange: 'bg-orange-500/20 text-orange-400',
  cyan: 'bg-cyan-500/20 text-cyan-400',
  emerald: 'bg-emerald-500/20 text-emerald-400',
  indigo: 'bg-indigo-500/20 text-indigo-400',
  purple: 'bg-purple-500/20 text-purple-400',
};

export function PlatformBadge({
  platform,
  className,
}: {
  platform: string | null | undefined;
  className?: string;
}) {
  const badge = platformBadge(platform);
  const Icon = PLATFORM_ICONS[badge.icon];

  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-xs font-medium',
        TONE_CLASSES[badge.tone],
        className
      )}
    >
      <Icon className="h-3 w-3" />
      {badge.label}
    </span>
  );
}
