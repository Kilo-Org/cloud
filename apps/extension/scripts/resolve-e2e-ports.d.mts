export function parseDevStatus(input: string): unknown;

export function loadDefaultPorts(repoRoot?: string): Record<string, number>;

export function resolveE2ePorts(
  payload: unknown,
  env?: Record<string, string | undefined>,
  defaultPorts?: Record<string, number>
): Record<string, string>;

export function formatE2ePortExports(vars: Record<string, string>): string;
