import type { KFactoryTaskProgress } from '@/lib/kfactory/tasks';
import { cn } from '@/lib/utils';

function progressLabel(progress: KFactoryTaskProgress): string {
  return `${progress.inProgress} in progress, ${progress.done} done, ${progress.total} total`;
}

export function TaskProgressRange({
  progress,
  className,
  widthClassName = 'w-16',
}: {
  progress: KFactoryTaskProgress;
  className?: string;
  widthClassName?: string;
}) {
  const { total, done, inProgress } = progress;
  const label = progressLabel(progress);
  const donePercent = total > 0 ? (done / total) * 100 : 0;
  const inProgressPercent = total > 0 ? (inProgress / total) * 100 : 0;
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={cn('inline-flex shrink-0 items-center', widthClassName, className)}
    >
      <span className="bg-border flex h-1.5 w-full overflow-hidden rounded-full">
        {done > 0 ? (
          <span
            className="bg-kfactory-success-icon h-full"
            style={{ width: `${donePercent}%` }}
          />
        ) : null}
        {inProgress > 0 ? (
          <span
            className="bg-kfactory-warning-icon h-full"
            style={{ width: `${inProgressPercent}%` }}
          />
        ) : null}
      </span>
    </span>
  );
}

export function TaskProgressBadge({
  progress,
  className,
}: {
  progress: KFactoryTaskProgress;
  className?: string;
}) {
  const { total, done, inProgress } = progress;
  const radius = 9;
  const circumference = 2 * Math.PI * radius;
  const complete = total > 0 && done === total;
  const doneLength = total > 0 ? (done / total) * circumference : 0;
  const inProgressLength = total > 0 ? (inProgress / total) * circumference : 0;
  const label = progressLabel(progress);
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={cn('inline-flex shrink-0 items-center', className)}
    >
      {complete ? (
        <svg
          viewBox="0 0 24 24"
          width="20"
          height="20"
          aria-hidden
          className="text-kfactory-success-icon shrink-0"
        >
          <circle
            cx="12"
            cy="12"
            r={radius}
            fill="currentColor"
            fillOpacity="0.14"
            stroke="currentColor"
            strokeWidth="2.25"
          />
          <path
            d="M7.8 12.4l2.8 2.8 5.6-5.8"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.25"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ) : (
        <svg
          viewBox="0 0 24 24"
          width="20"
          height="20"
          aria-hidden
          className="-rotate-90 shrink-0"
        >
          <circle
            cx="12"
            cy="12"
            r={radius}
            fill="none"
            stroke="currentColor"
            strokeWidth="2.25"
            className="text-border"
          />
          {doneLength > 0 ? (
            <circle
              cx="12"
              cy="12"
              r={radius}
              fill="none"
              stroke="currentColor"
              strokeWidth="2.25"
              strokeDasharray={`${doneLength} ${circumference - doneLength}`}
              className="text-kfactory-success-icon"
            />
          ) : null}
          {inProgressLength > 0 ? (
            <circle
              cx="12"
              cy="12"
              r={radius}
              fill="none"
              stroke="currentColor"
              strokeWidth="2.25"
              strokeDasharray={`${inProgressLength} ${circumference - inProgressLength}`}
              strokeDashoffset={-doneLength}
              className="text-kfactory-warning-icon"
            />
          ) : null}
        </svg>
      )}
    </span>
  );
}
