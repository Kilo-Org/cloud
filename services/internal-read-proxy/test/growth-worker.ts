/**
 * Measures linear-growth ratios in the Workers test runtime without a minimum-baseline failure.
 *
 * A small input is repeated until two calibration samples clear the floor (so one delayed timer
 * cannot fix the repetition count); the 16x-larger input is repeated a sixteenth as many times
 * so both samples do the same linear work. Each round updates separate minima for the small and
 * large samples; noise only makes a sample slower, so the minima estimate the true cost. At
 * least three rounds run before acceptance; rounds continue up to the maximum while the ratio of
 * the minima is at or above the 48x bound, and the final ratio and round count are logged.
 */
export const GROWTH_FACTOR = 16;
export const GROWTH_BOUND_FACTOR = 48;
const GROWTH_FLOOR_MS = 10;
const MIN_GROWTH_ROUNDS = 3;
const MAX_GROWTH_ROUNDS = 5;
const MAX_UNITS = 1_024;

export type GrowthMetrics = {
  small: number;
  large: number;
  ratio: number;
  bound: number;
  rounds: number;
};

async function sampleOnce(run: () => void, calls: number): Promise<number> {
  const started = performance.now();
  for (let call = 0; call < calls; call += 1) run();
  // A 1 ms timer turn crosses an I/O boundary so workerd advances its clock.
  await scheduler.wait(1);
  return performance.now() - started;
}

export async function measureWorkerGrowth(
  id: string,
  runSmall: () => void,
  runLarge: () => void
): Promise<GrowthMetrics> {
  await sampleOnce(runSmall, 1);
  await sampleOnce(runLarge, 1);

  let units = 1;
  for (;;) {
    const first = await sampleOnce(runSmall, GROWTH_FACTOR * units);
    if (first >= GROWTH_FLOOR_MS) {
      const second = await sampleOnce(runSmall, GROWTH_FACTOR * units);
      if (second >= GROWTH_FLOOR_MS) break;
    }
    if (units >= MAX_UNITS) break;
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
    // eslint-disable-next-line no-await-in-loop -- interleaved samples must run sequentially
    smallSample = Math.min(smallSample, await sampleOnce(runSmall, smallCalls));
    // eslint-disable-next-line no-await-in-loop -- interleaved samples must run sequentially
    largeSample = Math.min(largeSample, await sampleOnce(runLarge, largeCalls));
    small = smallSample / smallCalls;
    large = largeSample / largeCalls;
    ratio = small > 0 ? large / small : Number.POSITIVE_INFINITY;
    bound = small * GROWTH_BOUND_FACTOR;
    rounds = round;
    if (round >= MIN_GROWTH_ROUNDS && ratio < GROWTH_BOUND_FACTOR) break;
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
