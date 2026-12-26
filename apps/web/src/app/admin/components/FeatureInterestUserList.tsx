'use client';

import { useState, useCallback } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import type { FeatureSignupUser } from '@/routers/admin-feature-interest-router';
import { format, parseISO } from 'date-fns';
import { HelpCircle, Download } from 'lucide-react';
import { csvField, downloadCsv } from '@/lib/admin-csv';

type FeatureInterestUserListProps = {
  feature: string;
  users: FeatureSignupUser[];
  totalCount: number;
  usersQuery?: string;
  countQuery?: string;
  limit?: number;
  offset?: number;
  onOffsetChange?: (offset: number) => void;
  onExportUsers?: () => Promise<FeatureSignupUser[]>;
};

export function FeatureInterestUserList({
  feature,
  users,
  totalCount,
  usersQuery,
  countQuery,
  limit = 100,
  offset = 0,
  onOffsetChange,
  onExportUsers,
}: FeatureInterestUserListProps) {
  const [showQueries, setShowQueries] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const hasPreviousPage = offset > 0;
  const hasNextPage = offset + limit < totalCount;

  const downloadCSV = useCallback(async () => {
    if (isExporting) return;

    let exportUsers = users;
    if (onExportUsers) {
      setIsExporting(true);
      try {
        exportUsers = await onExportUsers();
      } catch (error) {
        console.error('Failed to export feature signups:', error);
        return;
      } finally {
        setIsExporting(false);
      }
    }

    const header = ['Email', 'Name', 'Company', 'Role', 'Signed Up'];

    const rows = exportUsers.map(user => [
      user.email,
      user.name || '',
      user.company || '',
      user.role || '',
      user.signed_up_at ? format(parseISO(user.signed_up_at), 'yyyy-MM-dd HH:mm:ss') : '',
    ]);

    const csvContent = [header, ...rows]
      .map(row => row.map(cell => csvField(String(cell))).join(','))
      .join('\n');

    downloadCsv(csvContent, `${feature.toLowerCase().replace(/\s+/g, '-')}-signups.csv`);
  }, [users, feature, onExportUsers, isExporting]);

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div>
            <CardTitle className="text-lg">Users Interested in {feature}</CardTitle>
            <p className="text-muted-foreground text-sm">
              {totalCount} unique {totalCount === 1 ? 'signup' : 'signups'} in the last 365 days
            </p>
          </div>
          <div className="flex items-center gap-2">
            {(users.length > 0 || totalCount > 0) && (
              <button
                onClick={() => void downloadCSV()}
                disabled={isExporting}
                className="hover:bg-muted flex items-center gap-1 rounded-md px-3 py-1.5 text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50"
                title={onExportUsers ? 'Download all matching signups as CSV' : 'Download as CSV'}
              >
                <Download className="h-4 w-4" />
                <span>{isExporting ? 'Exporting...' : 'CSV'}</span>
              </button>
            )}
            {(usersQuery || countQuery) && (
              <button
                onClick={() => setShowQueries(!showQueries)}
                className="text-muted-foreground hover:text-foreground transition-colors"
                title="Show PostHog queries"
                aria-label="Show PostHog queries"
              >
                <HelpCircle className="h-5 w-5" />
              </button>
            )}
          </div>
        </div>
        {showQueries && (usersQuery || countQuery) && (
          <div className="mt-3 space-y-3">
            {usersQuery && (
              <div>
                <p className="text-muted-foreground mb-1 text-xs font-medium">Users Query:</p>
                <pre className="bg-muted overflow-x-auto rounded-md p-3 text-xs">
                  <code>{usersQuery.trim()}</code>
                </pre>
              </div>
            )}
            {countQuery && (
              <div>
                <p className="text-muted-foreground mb-1 text-xs font-medium">Count Query:</p>
                <pre className="bg-muted overflow-x-auto rounded-md p-3 text-xs">
                  <code>{countQuery.trim()}</code>
                </pre>
              </div>
            )}
          </div>
        )}
      </CardHeader>
      <CardContent>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="border-b">
                <th className="text-muted-foreground py-2 pr-3 text-left font-medium">Email</th>
                <th className="text-muted-foreground px-3 py-2 text-left font-medium">Name</th>
                <th className="text-muted-foreground px-3 py-2 text-left font-medium">Company</th>
                <th className="text-muted-foreground px-3 py-2 text-left font-medium">Role</th>
                <th className="text-muted-foreground py-2 pl-3 text-left font-medium">Signed Up</th>
              </tr>
            </thead>
            <tbody>
              {users.map((user, index) => (
                <tr key={`${user.email}-${index}`} className="hover:bg-muted/50 border-b">
                  <td className="py-2 pr-3">
                    <a href={`mailto:${user.email}`} className="text-blue-600 hover:underline">
                      {user.email}
                    </a>
                  </td>
                  <td className="px-3 py-2">{user.name || '-'}</td>
                  <td className="px-3 py-2">{user.company || '-'}</td>
                  <td className="px-3 py-2">{user.role || '-'}</td>
                  <td className="py-2 pl-3 whitespace-nowrap">
                    {user.signed_up_at
                      ? format(parseISO(user.signed_up_at), 'MMM d, yyyy HH:mm')
                      : '-'}
                  </td>
                </tr>
              ))}
              {users.length === 0 && (
                <tr>
                  <td colSpan={5} className="text-muted-foreground py-4 text-center">
                    No users found for this feature
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {onOffsetChange && (
          <div className="mt-4 flex items-center justify-between">
            <p className="text-muted-foreground text-sm">
              {totalCount === 0
                ? 'Showing 0 signups'
                : `Showing ${offset + 1}–${Math.min(offset + users.length, totalCount)} of ${totalCount}`}
            </p>
            <div className="flex items-center gap-2">
              <button
                onClick={() => onOffsetChange(Math.max(0, offset - limit))}
                disabled={!hasPreviousPage}
                className="hover:bg-muted rounded-md border px-3 py-1.5 text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50"
              >
                Previous
              </button>
              <button
                onClick={() => onOffsetChange(offset + limit)}
                disabled={!hasNextPage}
                className="hover:bg-muted rounded-md border px-3 py-1.5 text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
