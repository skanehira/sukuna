export type OutputSample = { at: number; tokens: number };

const shortestMs = 1000;

export function outputRate(samples: readonly OutputSample[], now: number): number | null {
  const base = samples[0];
  const last = samples.at(-1);
  if (!base || !last) return null;
  const elapsed = now - base.at;
  if (elapsed < shortestMs) return null;
  return Math.floor((Math.max(0, last.tokens - base.tokens) * 1000) / elapsed);
}

export function addOutputSample(
  samples: readonly OutputSample[],
  sample: OutputSample,
): OutputSample[] {
  const base = samples[0];
  return base ? [base, sample] : [sample];
}
