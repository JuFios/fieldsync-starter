/** One sample of a Prometheus text exposition. */
interface Sample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

export function samplesOf(text: string): Sample[] {
  const samples: Sample[] = [];
  for (const line of text.split('\n')) {
    if (line === '' || line.startsWith('#')) continue;
    const match = /^([a-zA-Z_:][\w:]*)(?:\{([^}]*)\})? (\S+)$/.exec(line);
    if (!match?.[1] || match[3] === undefined) continue;
    const labels = Object.fromEntries(
      [...(match[2] ?? '').matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)].map((m) => [m[1] ?? '', m[2] ?? '']),
    );
    samples.push({ name: match[1], labels, value: Number(match[3]) });
  }
  return samples;
}

/**
 * The sum of a counter over several expositions (the instances, and an instance before and after it
 * was restarted, since a restart starts its counters at zero), per value of one label.
 */
export function counterBy(texts: readonly string[], name: string, label?: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const text of texts) {
    for (const s of samplesOf(text)) {
      if (s.name !== name) continue;
      const key = label === undefined ? 'total' : (s.labels[label] ?? '');
      out[key] = (out[key] ?? 0) + s.value;
    }
  }
  return out;
}

/** The value of a gauge in one exposition. */
export function gauge(text: string, name: string): number | undefined {
  return samplesOf(text).find((s) => s.name === name)?.value;
}

/** Quantiles of a histogram summed over several expositions, as `histogram_quantile` interpolates them. */
export function histogramQuantiles(
  texts: readonly string[],
  name: string,
  quantiles: readonly number[],
): { count: number; quantiles: Record<string, number | undefined> } {
  const buckets = new Map<number, number>();
  for (const text of texts) {
    for (const s of samplesOf(text)) {
      if (s.name !== `${name}_bucket`) continue;
      const le = s.labels.le === '+Inf' ? Infinity : Number(s.labels.le);
      buckets.set(le, (buckets.get(le) ?? 0) + s.value);
    }
  }
  const sorted = [...buckets].sort(([a], [b]) => a - b);
  const count = sorted.at(-1)?.[1] ?? 0;
  const result: Record<string, number | undefined> = {};
  for (const q of quantiles) {
    const rank = q * count;
    let previousLe = 0;
    let previousCount = 0;
    let value: number | undefined;
    for (const [le, cumulative] of sorted) {
      if (cumulative >= rank && count > 0) {
        value =
          le === Infinity
            ? previousLe
            : previousLe + (le - previousLe) * ((rank - previousCount) / Math.max(cumulative - previousCount, 1));
        break;
      }
      previousLe = le;
      previousCount = cumulative;
    }
    result[`p${Math.round(q * 100)}`] = value;
  }
  return { count, quantiles: result };
}
