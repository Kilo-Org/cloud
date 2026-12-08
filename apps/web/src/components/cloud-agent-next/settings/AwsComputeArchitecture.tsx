'use client';
import { useId } from 'react';

/**
 * Where Cloud Agent sessions run, with only the placement that the deployed architecture verifies:
 * Kilo schedules sessions and checks connections; the customer account runs the stack proxy, one
 * private EC2 VM per workspace, the controller role and encrypted storage. The stack connects out,
 * so no public inbound ports open.
 */
export function AwsComputeArchitecture() {
  const id = useId();
  const titleId = `${id}-title`;
  const arrowId = `${id}-arrow`.replace(/[^a-zA-Z0-9_-]/g, '');
  return (
    <div className="space-y-3">
      <div className="overflow-x-auto">
        <div className="min-w-[560px]">
          <svg
            viewBox="0 0 600 212"
            role="img"
            aria-labelledby={titleId}
            className="bg-background block w-full rounded-lg border border-border"
          >
            <title id={titleId}>
              The Kilo control plane connects outbound over TLS to an isolated VPC in your AWS
              account. No public inbound ports open.
            </title>
            <defs>
              <marker
                id={arrowId}
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" className="fill-primary" />
              </marker>
            </defs>

            <rect
              x="12"
              y="14"
              width="174"
              height="184"
              rx="9"
              strokeWidth="1.2"
              className="fill-card stroke-primary/40"
            />
            <rect x="24" y="25" width="40" height="17" rx="4" className="fill-primary/15" />
            <text
              x="44"
              y="37"
              textAnchor="middle"
              fontSize="9.5"
              fontWeight="600"
              className="fill-primary"
            >
              KILO
            </text>
            <text x="72" y="37.5" fontSize="11.5" fontWeight="600" className="fill-foreground">
              Control Plane
            </text>

            <rect
              x="24"
              y="52"
              width="150"
              height="38"
              rx="5"
              className="fill-secondary stroke-border"
            />
            <text x="34" y="68" fontSize="11" fontWeight="500" className="fill-foreground">
              Chat &amp; Approvals
            </text>
            <text x="34" y="81" fontSize="9.5" className="fill-muted-foreground">
              Session UI &amp; model calls
            </text>

            <rect
              x="24"
              y="98"
              width="150"
              height="38"
              rx="5"
              className="fill-secondary stroke-border"
            />
            <text x="34" y="114" fontSize="11" fontWeight="500" className="fill-foreground">
              Sandbox Scheduler
            </text>
            <text x="34" y="127" fontSize="9.5" className="fill-muted-foreground">
              Start, stop &amp; lifecycle
            </text>

            <rect
              x="24"
              y="144"
              width="150"
              height="42"
              rx="5"
              strokeDasharray="3 3"
              className="fill-background stroke-border"
            />
            <text x="34" y="161" fontSize="10.5" fontWeight="500" className="fill-foreground">
              Connection Checks
            </text>
            <text x="34" y="175" fontSize="9" className="fill-muted-foreground font-mono">
              STS AssumeRole
            </text>

            <line
              x1="312"
              y1="88"
              x2="194"
              y2="88"
              strokeWidth="1.8"
              markerEnd={`url(#${arrowId})`}
              className="stroke-primary"
            />
            <line
              x1="190"
              y1="110"
              x2="314"
              y2="110"
              strokeWidth="1.2"
              strokeDasharray="4 3"
              className="stroke-foreground/20"
            />
            <rect
              x="208"
              y="58"
              width="86"
              height="21"
              rx="10.5"
              className="fill-popover stroke-primary/40"
            />
            <text
              x="251"
              y="72"
              textAnchor="middle"
              fontSize="9.5"
              fontWeight="600"
              className="fill-primary"
            >
              Outbound TLS
            </text>
            <rect
              x="193"
              y="120"
              width="116"
              height="20"
              rx="4"
              className="fill-status-success-surface stroke-status-success-border"
            />
            <text
              x="251"
              y="133.5"
              textAnchor="middle"
              fontSize="8.8"
              fontWeight="500"
              className="fill-status-success"
            >
              No public inbound ports
            </text>

            <rect
              x="316"
              y="14"
              width="272"
              height="184"
              rx="9"
              strokeWidth="1.2"
              className="fill-card stroke-border-strong"
            />
            <rect x="328" y="25" width="36" height="17" rx="4" className="fill-secondary" />
            <text
              x="346"
              y="37"
              textAnchor="middle"
              fontSize="9.5"
              fontWeight="600"
              className="fill-muted-foreground"
            >
              AWS
            </text>
            <text x="372" y="37.5" fontSize="11.5" fontWeight="600" className="fill-foreground">
              Your Account (Isolated VPC)
            </text>

            <rect
              x="328"
              y="52"
              width="116"
              height="68"
              rx="5"
              className="fill-secondary stroke-border"
            />
            <text x="338" y="69" fontSize="11" fontWeight="600" className="fill-foreground">
              Stack Proxy
            </text>
            <text x="338" y="83" fontSize="9.5" className="fill-muted-foreground">
              Static Egress IP
            </text>
            <rect
              x="338"
              y="93"
              width="90"
              height="18"
              rx="4"
              className="fill-background stroke-border"
            />
            <text
              x="383"
              y="105"
              textAnchor="middle"
              fontSize="9"
              className="fill-foreground font-mono"
            >
              203.0.113.10
            </text>

            <rect
              x="452"
              y="52"
              width="124"
              height="68"
              rx="5"
              className="fill-secondary stroke-border"
            />
            <text x="462" y="69" fontSize="11" fontWeight="600" className="fill-foreground">
              Private EC2 VMs
            </text>
            <text x="462" y="84" fontSize="9.5" className="fill-muted-foreground">
              1 VM per workspace
            </text>
            <text x="462" y="99" fontSize="9.5" className="fill-muted-foreground">
              Private subnet only
            </text>
            <line
              x1="444"
              y1="86"
              x2="452"
              y2="86"
              strokeWidth="1.4"
              className="stroke-foreground/30"
            />

            <rect
              x="328"
              y="130"
              width="116"
              height="56"
              rx="5"
              className="fill-background stroke-border-strong"
            />
            <text x="338" y="148" fontSize="10.5" fontWeight="500" className="fill-foreground">
              Controller Role
            </text>
            <text x="338" y="162" fontSize="9" className="fill-muted-foreground">
              Scoped IAM role
            </text>
            <text x="338" y="175" fontSize="8.5" className="fill-muted-foreground font-mono">
              Created by stack
            </text>

            <rect
              x="452"
              y="130"
              width="124"
              height="56"
              rx="5"
              className="fill-background stroke-border"
            />
            <text x="462" y="148" fontSize="10.5" fontWeight="500" className="fill-foreground">
              Encrypted Data
            </text>
            <text x="462" y="162" fontSize="9" className="fill-muted-foreground">
              EBS workspace disks
            </text>
            <text x="462" y="175" fontSize="9" className="fill-muted-foreground">
              S3 artifacts · KMS
            </text>
          </svg>
        </div>
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <div className="bg-background rounded-md border p-3">
          <p className="text-xs font-semibold">Stays in your AWS account</p>
          <ul className="text-muted-foreground mt-1 list-disc space-y-0.5 pl-4 text-xs">
            <li>Private EC2 VM per workspace and encrypted EBS, S3 and KMS</li>
            <li>Stack proxy with one static egress Elastic IP</li>
            <li>Scoped controller IAM role created by the stack</li>
          </ul>
        </div>
        <div className="bg-background rounded-md border p-3">
          <p className="text-xs font-semibold">Handled by Kilo</p>
          <ul className="text-muted-foreground mt-1 list-disc space-y-0.5 pl-4 text-xs">
            <li>Session messages, approvals and model calls</li>
            <li>VM lifecycle through STS AssumeRole into your stack role</li>
            <li>No public inbound ports: the stack connects outbound</li>
          </ul>
        </div>
      </div>
    </div>
  );
}
