import { setImmediate } from 'node:timers/promises';

/**
 * Measures linear-growth ratios with process CPU time without a minimum-baseline failure.
 *
 * The small input is repeated until a sample clears the CPU-time floor; the 16x-larger input is
 * repeated a sixteenth as many times so both samples do the same linear work. Each round updates
 * separate minima for the small and large samples; at least three rounds run before acceptance,
 * and rounds continue up to the maximum while the ratio of the minima is at or above the 48x
 * bound. The final ratio of minima and the round count are logged.
 */
export const GROWTH_FACTOR = 16;
export const GROWTH_BOUND_FACTOR = 48;
const GROWTH_FLOOR_MS = 5;
const MIN_GROWTH_ROUNDS = 3;
const MAX_GROWTH_ROUNDS = 5;
const MAX_UNITS = 1_024;

export type NodeGrowthMetrics = {
  small: number;
  large: number;
  ratio: number;
  bound: number;
  rounds: number;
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
  let small = 0;
  let large = 0;
  let ratio = Number.POSITIVE_INFINITY;
  let bound = 0;
  let rounds = 0;
  for (let round = 1; round <= MAX_GROWTH_ROUNDS; round += 1) {
    smallSample = Math.min(smallSample, sampleOnce(runSmall, smallCalls));
    largeSample = Math.min(largeSample, sampleOnce(runLarge, largeCalls));
    small = smallSample / smallCalls;
    large = largeSample / largeCalls;
    ratio = small > 0 ? large / small : Number.POSITIVE_INFINITY;
    bound = small * GROWTH_BOUND_FACTOR;
    rounds = round;
    if (round >= MIN_GROWTH_ROUNDS && ratio < GROWTH_BOUND_FACTOR) break;
    // eslint-disable-next-line no-await-in-loop -- yield lets a quadratic regression hit the test timeout
    await setImmediate();
  }

  console.info(
    `growth ${id}: small=${small.toFixed(3)} large=${large.toFixed(3)} ratio=${ratio.toFixed(3)} bound=${bound.toFixed(3)} rounds=${rounds}`
  );
  if (ratio >= GROWTH_BOUND_FACTOR) {
    throw new Error(
      `${id} remained at or above the ${GROWTH_BOUND_FACTOR}x bound after ${rounds} rounds; ratio=${ratio.toFixed(3)} bound=${bound.toFixed(3)} small=${small.toFixed(3)} large=${large.toFixed(3)}`
    );
  }
  return { small, large, ratio, bound, rounds };
}
