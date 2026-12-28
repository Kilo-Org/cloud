import {
  Bot,
  ChevronLeft,
  ChevronRight,
  Cloud,
  CreditCard,
  Factory,
  List,
  MessageSquare,
  Settings,
  Shield,
  Sparkles,
  Webhook,
} from 'lucide-react';

export type SidebarNavItem = {
  title: string;
  icon: React.ElementType;
  url?: string;
  onClick?: () => void;
  isActive?: boolean;
  suffixIcon?: React.ElementType;
  subtitle?: string;
  badge?: string;
  className?: string;
};

export type SidebarMenuMode = 'main' | 'kiloClaw';

type KiloClawNavStateQuery = {
  isSuccess: boolean;
  data?: {
    hasActiveInstance: boolean;
  };
};

export function getKiloClawNavigationState({
  pathname,
  baseUrl,
  navStateQuery,
  hasSubscription,
}: {
  pathname: string;
  baseUrl: string;
  navStateQuery: KiloClawNavStateQuery;
  hasSubscription: boolean;
}) {
  return {
    hasActiveInstance: navStateQuery.isSuccess && Boolean(navStateQuery.data?.hasActiveInstance),
    hasSubscription: navStateQuery.isSuccess && hasSubscription,
    isKiloClawPath: pathname === baseUrl || pathname.startsWith(`${baseUrl}/`),
  };
}

export function buildKiloClawMenuItems({
  basePath = '',
  showAgents,
  showSubscription = false,
}: {
  basePath?: string;
  showAgents: boolean;
  showSubscription?: boolean;
}): SidebarNavItem[] {
  return [
    { title: 'Chat', icon: MessageSquare, url: `${basePath}/claw/chat` },
    ...(showSubscription
      ? [{ title: 'Subscription', icon: CreditCard, url: `${basePath}/claw/subscription` }]
      : []),
    // Agent management is admin-only for now.
    ...(showAgents ? [{ title: 'Agents', icon: Bot, url: `${basePath}/claw/agents` }] : []),
    { title: 'Settings', icon: Settings, url: `${basePath}/claw/settings` },
    { title: "What's New", icon: Sparkles, url: `${basePath}/claw/changelog` },
  ];
}

const cloudEntries: ReadonlyArray<readonly [string, React.ElementType, string]> = [
  ['Cloud Agent', Cloud, '/cloud'],
  ['Sessions', List, '/cloud/sessions'],
  ['Webhooks / Triggers', Webhook, '/cloud/triggers'],
  ['Code Reviewer', Bot, '/code-reviews'],
  ['Security Agent', Shield, '/security-agent'],
];

export function buildCloudMenuItems(
  basePath = '',
  { kfactoryVisible = false }: { kfactoryVisible?: boolean } = {}
): SidebarNavItem[] {
  const items: SidebarNavItem[] = [];
  for (const [title, icon, path] of cloudEntries) {
    items.push({ title, icon, url: `${basePath}${path}` });
    if (title === 'Cloud Agent' && kfactoryVisible) {
      items.push({ title: 'KFactory', icon: Factory, url: `${basePath}/kfactory` });
    }
  }
  return items;
}

export function buildKiloClawEntryItems({
  shouldShow,
  hasActiveInstance,
  isActive,
  onOpenKiloClaw,
  fallbackUrl,
}: {
  shouldShow: boolean;
  hasActiveInstance: boolean;
  isActive: boolean;
  onOpenKiloClaw: () => void;
  fallbackUrl?: string;
}): SidebarNavItem[] {
  if (!shouldShow) return [];
  if (hasActiveInstance) {
    return [
      {
        title: 'KiloClaw',
        icon: MessageSquare,
        onClick: onOpenKiloClaw,
        isActive,
        suffixIcon: ChevronRight,
      },
    ];
  }
  if (!fallbackUrl) return [];
  return [{ title: 'KiloClaw', icon: MessageSquare, url: fallbackUrl, isActive }];
}

export function buildKiloClawBackItems(onClick: () => void): SidebarNavItem[] {
  return [{ title: 'Back', icon: ChevronLeft, onClick }];
}

export function buildSidebarAllUrls(
  baseUrl: string,
  ...groups: ReadonlyArray<ReadonlyArray<SidebarNavItem>>
): string[] {
  return [baseUrl, ...groups.flat().flatMap(item => (item.url ? [item.url] : []))];
}
