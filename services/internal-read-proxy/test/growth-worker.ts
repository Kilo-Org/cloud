/**
 * Measures linear-growth ratios in the Workers test runtime without a minimum-baseline failure.
 *
 * A small input is repeated until one sample comfortably exceeds the clock floor; the 8x-larger
 * input is repeated an eighth as many times so both samples do the same linear work. Each sample
 * is divided by its call count before the ratio comparison. A linear implementation grows ~8x;
 * a quadratic regression grows ~64x against the 16x bound.
 */
export const GROWTH_FACTOR = 8;
export const GROWTH_BOUND_FACTOR = 16;
const GROWTH_FLOOR_MS = 10;
const MAX_GROWTH_ATTEMPTS = 5;
const MAX_UNITS = 1_024;

export type GrowthMetrics = {
  small: number;
  large: number;
  ratio: number;
  bound: number;
  attempts: number;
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
  while (units < MAX_UNITS) {
    const calibration = await sampleOnce(runSmall, GROWTH_FACTOR * units);
    if (calibration >= GROWTH_FLOOR_MS) break;
    units *= 2;
  }

  const smallCalls = GROWTH_FACTOR * units;
  const largeCalls = units;
  let lowest: GrowthMetrics | undefined;
  for (let attempt = 1; attempt <= MAX_GROWTH_ATTEMPTS; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop -- interleaved samples must run sequentially
    const smallSample = await sampleOnce(runSmall, smallCalls);
    // eslint-disable-next-line no-await-in-loop -- interleaved samples must run sequentially
    const largeSample = await sampleOnce(runLarge, largeCalls);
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
  }
  const failed = lowest as GrowthMetrics;
  console.info(
    `growth ${id}: small=${failed.small.toFixed(3)} large=${failed.large.toFixed(3)} ratio=${failed.ratio.toFixed(3)} bound=${failed.bound.toFixed(3)} attempts=${failed.attempts}`
  );
  throw new Error(
    `${id} exceeded its bound for all ${MAX_GROWTH_ATTEMPTS} attempts; lowest ratio=${failed.ratio.toFixed(3)} bound=${failed.bound.toFixed(3)} small=${failed.small.toFixed(3)} large=${failed.large.toFixed(3)}`
  );
}
