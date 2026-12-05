export type OutputSample = { at: number; tokens: number };

const windowMs = 5000;
const shortestMs = 1000;

function baseIndex(samples: readonly OutputSample[], now: number): number {
  return samples.findLastIndex((sample) => sample.at <= now - windowMs);
}

export function outputRate(samples: readonly OutputSample[], now: number): number | null {
  const last = samples.at(-1);
  if (!last) return null;
  const index = baseIndex(samples, now);
  const base = index === -1 ? samples[0]! : { at: now - windowMs, tokens: samples[index]!.tokens };
  const elapsed = now - base.at;
  if (elapsed < shortestMs) return null;
  return Math.floor((Math.max(0, last.tokens - base.tokens) * 1000) / elapsed);
}

export function addOutputSample(
  samples: readonly OutputSample[],
  sample: OutputSample,
): OutputSample[] {
  return [...samples.slice(Math.max(0, baseIndex(samples, sample.at))), sample];
}
