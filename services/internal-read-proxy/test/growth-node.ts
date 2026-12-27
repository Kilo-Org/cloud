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
const GROWTH_ATTEMPTS = 3;
const MAX_UNITS = 1_024;

export type NodeGrowthMetrics = {
  small: number;
  large: number;
  ratio: number;
  bound: number;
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
  let smallSample = Number.POSITIVE_INFINITY;
  let largeSample = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < GROWTH_ATTEMPTS; attempt += 1) {
    smallSample = Math.min(smallSample, sampleOnce(runSmall, smallCalls));
    largeSample = Math.min(largeSample, sampleOnce(runLarge, largeCalls));
    // eslint-disable-next-line no-await-in-loop -- yield lets a quadratic regression hit the test timeout
    await setImmediate();
  }

  const small = smallSample / smallCalls;
  const large = largeSample / largeCalls;
  const ratio = small > 0 ? large / small : Number.POSITIVE_INFINITY;
  const bound = small * GROWTH_BOUND_FACTOR;
  console.info(
    `growth ${id}: small=${small.toFixed(3)} large=${large.toFixed(3)} ratio=${ratio.toFixed(3)} bound=${bound.toFixed(3)}`
  );
  return { small, large, ratio, bound };
}
