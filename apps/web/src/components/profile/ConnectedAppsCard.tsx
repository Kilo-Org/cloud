'use client';

import React from 'react';

import { AppWindow, ExternalLink } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';

type ConnectedAppsCardProps = {
  appsUrl: string;
};

export function ConnectedAppsCard({ appsUrl }: ConnectedAppsCardProps) {
  return (
    <Card className="h-full w-full rounded-xl shadow-sm">
      <CardContent className="flex h-full flex-col justify-between space-y-6 pt-6">
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <AppWindow className="h-4 w-4" />
            <span className="font-medium">Connected Apps</span>
          </div>
          <p className="text-muted-foreground text-sm">
            Review third-party apps that can access your Kilo account and withdraw access at any
            time.
          </p>
        </div>
        <div>
          <Button asChild variant="outline" size="sm">
            <a href={appsUrl} target="_blank" rel="noopener noreferrer">
              Manage connected apps <ExternalLink className="ml-2 h-4 w-4" aria-hidden="true" />
            </a>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
