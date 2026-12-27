import { setImmediate } from 'node:timers/promises';

/**
 * Measures linear-growth ratios with process CPU time without a minimum-baseline failure.
 *
 * The small input is repeated until one sample comfortably exceeds the CPU-time floor; the
 * 8x-larger input is repeated an eighth as many times so both samples do the same linear work.
 * Each sample is divided by its call count before the ratio comparison.
 */
export const GROWTH_FACTOR = 8;
export const GROWTH_BOUND_FACTOR = 16;
const GROWTH_FLOOR_MS = 5;
const MAX_GROWTH_ATTEMPTS = 5;
const MAX_UNITS = 1_024;

export type NodeGrowthMetrics = {
  small: number;
  large: number;
  ratio: number;
  bound: number;
  attempts: number;
};

function cpuMs(): number {
  const usage = process.cpuUsage();
  return (usage.user + usage.system) / 1_000;
}

function sampleOnce(run: () => void, calls: number): number {
  const started = cpuMs();
  for (let call = 0; call < calls; call += 1) run();
  return cpuMs() - started;
}

export async function measureNodeGrowth(
  id: string,
  runSmall: () => void,
  runLarge: () => void
): Promise<NodeGrowthMetrics> {
  sampleOnce(runSmall, 1);
  sampleOnce(runLarge, 1);

  let units = 1;
  while (units < MAX_UNITS) {
    const calibration = sampleOnce(runSmall, GROWTH_FACTOR * units);
    if (calibration >= GROWTH_FLOOR_MS) break;
    units *= 2;
  }

  const smallCalls = GROWTH_FACTOR * units;
  const largeCalls = units;
  let lowest: NodeGrowthMetrics | undefined;
  for (let attempt = 1; attempt <= MAX_GROWTH_ATTEMPTS; attempt += 1) {
    const smallSample = sampleOnce(runSmall, smallCalls);
    const largeSample = sampleOnce(runLarge, largeCalls);
    const small = smallSample / smallCalls;
    const large = largeSample / largeCalls;
    const ratio = small > 0 ? large / small : Number.POSITIVE_INFINITY;
    const bound = small * GROWTH_BOUND_FACTOR;
    const measured = { small, large, ratio, bound, attempts: attempt };
    if (lowest === undefined || ratio < lowest.ratio) lowest = measured;
    if (ratio < GROWTH_BOUND_FACTOR) {
      console.info(
        `growth ${id}: small=${small.toFixed(3)} large=${large.toFixed(3)} ratio=${ratio.toFixed(3)} bound=${bound.toFixed(3)} attempts=${attempt}`
      );
      return measured;
    }
    // eslint-disable-next-line no-await-in-loop -- yield lets a quadratic regression hit the test timeout
    await setImmediate();
  }
  const failed = lowest as NodeGrowthMetrics;
  console.info(
    `growth ${id}: small=${failed.small.toFixed(3)} large=${failed.large.toFixed(3)} ratio=${failed.ratio.toFixed(3)} bound=${failed.bound.toFixed(3)} attempts=${failed.attempts}`
  );
  throw new Error(
    `${id} exceeded its bound for all ${MAX_GROWTH_ATTEMPTS} attempts; lowest ratio=${failed.ratio.toFixed(3)} bound=${failed.bound.toFixed(3)} small=${failed.small.toFixed(3)} large=${failed.large.toFixed(3)}`
  );
}
