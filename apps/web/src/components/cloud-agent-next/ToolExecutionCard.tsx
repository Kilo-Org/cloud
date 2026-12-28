'use client';

import { useState, useMemo } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ChevronDown, ChevronUp, CheckCircle2, XCircle, Loader2 } from 'lucide-react';
import type { ToolExecution } from './types';

type ToolExecutionCardProps = {
  execution?: ToolExecution;
};

/**
 * Normalized internal representation for tool display.
 */
type NormalizedToolData = {
  toolName: string;
  status: 'running' | 'completed' | 'error';
  input: Record<string, unknown>;
  output?: string;
  error?: string;
};

/**
 * Convert V1 ToolExecution to normalized format
 */
function normalizeV1Execution(execution: ToolExecution): NormalizedToolData {
  let status: NormalizedToolData['status'] = 'running';
  if (execution.error) {
    status = 'error';
  } else if (execution.output !== undefined) {
    status = 'completed';
  }

  return {
    toolName: execution.toolName,
    status,
    input: execution.input,
    output: execution.output,
    error: execution.error,
  };
}

function getStatusIcon(status: NormalizedToolData['status']) {
  switch (status) {
    case 'error':
      return <XCircle className="h-4 w-4 text-red-500 md:h-5 md:w-5" />;
    case 'completed':
      return <CheckCircle2 className="h-4 w-4 text-green-500 md:h-5 md:w-5" />;
    case 'running':
    default:
      return <Loader2 className="h-4 w-4 animate-spin text-blue-500 md:h-5 md:w-5" />;
  }
}

function getStatusText(status: NormalizedToolData['status']): string {
  switch (status) {
    case 'error':
      return 'Error';
    case 'completed':
      return 'Complete';
    case 'running':
    default:
      return 'Running';
  }
}

function truncateText(
  text: string,
  maxLength: number = 200
): { text: string; isTruncated: boolean } {
  if (text.length <= maxLength) {
    return { text, isTruncated: false };
  }
  return { text: text.slice(0, maxLength) + '...', isTruncated: true };
}

export function ToolExecutionCard({ execution }: ToolExecutionCardProps) {
  const [isExpanded, setIsExpanded] = useState(false);

  const data = useMemo((): NormalizedToolData | null => {
    if (execution) {
      return normalizeV1Execution(execution);
    }
    return null;
  }, [execution]);

  // Return null if no data provided
  if (!data) {
    return null;
  }

  const inputStr = JSON.stringify(data.input, null, 2);
  const outputStr = data.output || '';
  const errorStr = data.error || '';

  const { text: displayOutput, isTruncated: isOutputTruncated } = truncateText(outputStr, 300);
  const { text: displayError, isTruncated: isErrorTruncated } = truncateText(errorStr, 300);

  const shouldShowExpand = isOutputTruncated || isErrorTruncated || inputStr.length > 300;

  return (
    <Card className="border-muted bg-muted/30">
      <CardHeader className="pb-3">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2">
            {getStatusIcon(data.status)}
            <CardTitle className="text-sm font-medium">{data.toolName}</CardTitle>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant="outline" className="text-xs">
              {getStatusText(data.status)}
            </Badge>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 pt-0">
        {/* Input */}
        <div>
          <div className="text-muted-foreground mb-1 text-xs font-medium">Input:</div>
          <pre className="bg-background overflow-wrap-anywhere overflow-hidden rounded-md p-2 text-xs break-words whitespace-pre-wrap">
            <code>{isExpanded ? inputStr : truncateText(inputStr, 300).text}</code>
          </pre>
        </div>

        {/* Output */}
        {data.output !== undefined && (
          <div>
            <div className="text-muted-foreground mb-1 text-xs font-medium">Output:</div>
            {outputStr.length === 0 ? (
              <div className="text-muted-foreground text-xs italic">
                Tool completed successfully
              </div>
            ) : (
              <pre className="bg-background overflow-wrap-anywhere overflow-hidden rounded-md p-2 text-xs break-words whitespace-pre-wrap">
                <code>{isExpanded ? outputStr : displayOutput}</code>
              </pre>
            )}
          </div>
        )}

        {/* Error */}
        {data.error && (
          <div>
            <div className="text-muted-foreground mb-1 text-xs font-medium">Error:</div>
            <pre className="bg-background overflow-wrap-anywhere overflow-hidden rounded-md p-2 text-xs break-words whitespace-pre-wrap text-red-500">
              <code>{isExpanded ? errorStr : displayError}</code>
            </pre>
          </div>
        )}

        {/* Expand/Collapse Button */}
        {shouldShowExpand && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setIsExpanded(!isExpanded)}
            className="w-full"
          >
            {isExpanded ? (
              <>
                <ChevronUp className="mr-1 h-4 w-4 md:h-5 md:w-5" />
                Show Less
              </>
            ) : (
              <>
                <ChevronDown className="mr-1 h-4 w-4 md:h-5 md:w-5" />
                Show More
              </>
            )}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
