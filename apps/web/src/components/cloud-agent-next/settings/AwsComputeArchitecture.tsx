'use client';
import { Lock } from 'lucide-react';
import { useId } from 'react';

const SANDBOX_TOPS = [188, 260, 332] as const;
const SANDBOX_HEIGHT = 60;

type ArrowColor = 'primary' | 'blue' | 'purple';

const ARROW_FILL: Record<ArrowColor, string> = {
  primary: 'fill-primary',
  blue: 'fill-blue-400',
  purple: 'fill-purple-400',
};

type CardLine = { text: string; className?: string };

type CardProps = {
  x: number;
  y: number;
  width: number;
  height: number;
  title: string;
  lines?: readonly CardLine[];
  className: string;
};

function Card({ x, y, width, height, title, lines = [], className }: CardProps) {
  const top = y + (height - 16 - 14 * lines.length) / 2;
  return (
    <g>
      <rect x={x} y={y} width={width} height={height} rx="8" className={className} />
      <text x={x + 12} y={top + 12} fontSize="13" fontWeight="600" className="fill-foreground">
        {title}
      </text>
      {lines.map((line, index) => (
        <text
          key={line.text}
          x={x + 12}
          y={top + 27 + 14 * index}
          fontSize="11"
          className={line.className ?? 'fill-muted-foreground'}
        >
          {line.text}
        </text>
      ))}
    </g>
  );
}

function Sandbox({ top }: { top: number }) {
  const middle = top + SANDBOX_HEIGHT / 2;
  return (
    <g>
      <rect
        x="28"
        y={middle - 20}
        width="64"
        height="40"
        rx="6"
        className="fill-card stroke-border-strong"
      />
      <Lock x={38} y={middle - 6} size={12} strokeWidth={2.4} className="text-muted-foreground" />
      <text x="56" y={middle + 4} fontSize="12" fontWeight="600" className="fill-foreground">
        Disk
      </text>
      <path d={`M92 ${middle} H100`} strokeWidth="2" className="stroke-foreground/40" />
      <Card
        x={100}
        y={top}
        width={136}
        height={SANDBOX_HEIGHT}
        title="Sandbox"
        lines={[
          { text: 'placeholder token', className: 'fill-purple-300' },
          { text: 'no AWS access' },
        ]}
        className="fill-card stroke-border-strong"
      />
      <path d={`M236 ${middle} H264`} strokeWidth="2" className="stroke-blue-400" />
    </g>
  );
}

/** The claims here follow `services/cloud-agent-next/deploy/aws/template.ec2.json`; change both together. */
export function AwsComputeArchitecture() {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const titleId = `${id}-title`;
  const marker = (color: ArrowColor) => `url(#${id}-arrow-${color})`;
  return (
    <div className="overflow-x-auto">
      <svg
        viewBox="0 0 608 480"
        role="img"
        aria-labelledby={titleId}
        className="bg-background block w-full min-w-[560px] rounded-lg border border-border"
      >
        <title id={titleId}>
          Kilo is the control plane and starts one VM per workspace in your AWS account. Each
          sandbox has its own encrypted disk and no AWS access, and holds Git tokens and network
          secrets only as placeholders. Sandboxes sit in a private subnet with no internet route;
          the proxy is their only way out. The proxy swaps in network secrets from your account and
          Git tokens from Kilo, controls egress and sends traffic from one Elastic IP.
        </title>
        <defs>
          {(Object.keys(ARROW_FILL) as ArrowColor[]).map(color => (
            <marker
              key={color}
              id={`${id}-arrow-${color}`}
              viewBox="0 0 10 10"
              refX="6"
              refY="5"
              markerWidth="8"
              markerHeight="8"
              markerUnits="userSpaceOnUse"
              orient="auto"
            >
              <path d="M0 0 L10 5 L0 10 z" className={ARROW_FILL[color]} />
            </marker>
          ))}
        </defs>

        <rect
          x="12"
          y="12"
          width="200"
          height="96"
          rx="10"
          className="fill-primary/5 stroke-primary/35"
        />
        <rect
          x="12"
          y="156"
          width="584"
          height="312"
          rx="10"
          className="fill-foreground/2 stroke-border-strong"
        />
        <rect
          x="20"
          y="172"
          width="232"
          height="252"
          rx="8"
          strokeDasharray="4 3"
          className="fill-black/20 stroke-foreground/20"
        />

        <g fill="none" strokeWidth="2">
          <path d="M168 96 V184" className="stroke-primary" markerEnd={marker('primary')} />
          <path
            d="M200 68 H364 V246"
            strokeDasharray="4 3"
            className="stroke-purple-400"
            markerEnd={marker('purple')}
          />
          <path
            d={`M264 ${SANDBOX_TOPS[0] + SANDBOX_HEIGHT / 2} V${SANDBOX_TOPS[2] + SANDBOX_HEIGHT / 2}`}
            className="stroke-blue-400"
          />
          <path d="M264 290 H292" className="stroke-blue-400" markerEnd={marker('blue')} />
          <path d="M432 290 H464" className="stroke-blue-400" markerEnd={marker('blue')} />
          <path d="M526 262 V100" className="stroke-blue-400" markerEnd={marker('blue')} />
          <path
            d="M364 376 V334"
            strokeDasharray="4 3"
            className="stroke-purple-400"
            markerEnd={marker('purple')}
          />
        </g>

        <Card
          x={24}
          y={40}
          width={176}
          height={56}
          title="Control plane"
          lines={[{ text: 'Starts sandboxes' }]}
          className="fill-card stroke-primary/40"
        />
        <Card
          x={456}
          y={40}
          width={140}
          height={56}
          title="Internet"
          className="fill-background stroke-border-strong [stroke-dasharray:4_3]"
        />
        {SANDBOX_TOPS.map(top => (
          <Sandbox key={top} top={top} />
        ))}
        <Card
          x={296}
          y={250}
          width={136}
          height={80}
          title="Proxy"
          lines={[{ text: 'Swaps tokens' }, { text: 'Controls egress' }]}
          className="fill-card stroke-blue-400/50"
        />
        <Card
          x={468}
          y={262}
          width={116}
          height={56}
          title="Elastic IP"
          lines={[{ text: 'One static IP' }]}
          className="fill-card stroke-blue-400/50"
        />
        <Card
          x={296}
          y={376}
          width={136}
          height={52}
          title="Network secrets"
          lines={[{ text: 'Your KMS key' }]}
          className="fill-card stroke-purple-400/40"
        />

        <g fontSize="10" fontWeight="600" className="tracking-[0.08em]">
          <text x="24" y="31" className="fill-primary">
            KILO · CONTROL PLANE
          </text>
          <text x="24" y="455" className="fill-foreground">
            YOUR AWS ACCOUNT
          </text>
          <text x="32" y="413" className="fill-muted-foreground">
            PRIVATE · NO INTERNET
          </text>
        </g>
        <g fontSize="11">
          <text x="180" y="136" className="fill-primary">
            starts 1 VM per workspace
          </text>
          <text x="246" y="52" className="fill-purple-300">
            Git tokens
          </text>
          <text x="538" y="136" className="fill-blue-300">
            egress
          </text>
          <text x="376" y="357" className="fill-purple-300">
            secrets
          </text>
        </g>
      </svg>
    </div>
  );
}
