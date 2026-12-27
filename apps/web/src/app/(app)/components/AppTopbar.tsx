'use client';

import { usePageTitle } from '@/contexts/PageTitleContext';
import { SidebarTrigger } from '@/components/ui/sidebar';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
} from '@/components/ui/breadcrumb';
import { MobileWorkspaceIndicator } from './MobileWorkspaceIndicator';

type AppTopbarProps = {
  kfactoryAvailable?: boolean;
};

export function AppTopbar({ kfactoryAvailable = false }: AppTopbarProps) {
  const { title, subtitle, icon, extras, actions, hideTopbar } = usePageTitle();

  if (hideTopbar) return null;

  return (
    <header className="bg-background sticky top-0 z-10 h-14 shrink-0 border-b flex items-center">
      <div className="flex aspect-square h-14 items-center justify-center">
        <SidebarTrigger className="-ml-1" />
      </div>

      {title && (
        <div className="flex h-full min-w-0 flex-1 items-center gap-2 pr-3">
          {icon && <div className="shrink-0">{icon}</div>}
          <div className="min-w-0">
            <Breadcrumb className="min-w-0">
              <BreadcrumbList className="flex-nowrap">
                <BreadcrumbItem className="min-w-0">
                  <BreadcrumbPage className="block truncate">{title}</BreadcrumbPage>
                </BreadcrumbItem>
              </BreadcrumbList>
            </Breadcrumb>
            {subtitle && <div className="min-w-0">{subtitle}</div>}
          </div>
          {extras && <div className="shrink-0">{extras}</div>}
        </div>
      )}

      <div className="ml-auto flex shrink-0 items-center">
        <MobileWorkspaceIndicator kfactoryAvailable={kfactoryAvailable} />
        {actions && <div className="flex shrink-0 items-center gap-1 pr-3">{actions}</div>}
      </div>
    </header>
  );
}
