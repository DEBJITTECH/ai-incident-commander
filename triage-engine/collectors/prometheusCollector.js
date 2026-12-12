/**
 * Collects recent metrics context from Prometheus HTTP API when configured,
 * falling back to the local scraped time-series buffer.
 */
export async function collectPrometheusContext({ prometheusUrl, historyBuffer = [] }) {
  const recentWindow = historyBuffer.slice(-20);

  if (prometheusUrl) {
    try {
      const end = Math.floor(Date.now() / 1000);
      const start = end - 300;
      const errQuery = encodeURIComponent(
        'sum(rate(http_requests_total{status=~"5.."}[1m])) / clamp_min(sum(rate(http_requests_total[1m])), 1) * 100'
      );
      const res = await fetch(
        `${prometheusUrl.replace(/\/$/, '')}/api/v1/query_range?query=${errQuery}&start=${start}&end=${end}&step=15s`,
        { signal: AbortSignal.timeout(2500) }
      );
      if (res.ok) {
        const json = await res.json();
        return {
          source: 'prometheus_api',
          prometheusSeries: json?.data?.result || [],
          recentSamples: recentWindow,
          summary: summarizeWindow(recentWindow)
        };
      }
    } catch {
      // Fall back to local scraped buffer
    }
  }

  return {
    source: 'local_scraper',
    recentSamples: recentWindow,
    summary: summarizeWindow(recentWindow)
  };
}

function summarizeWindow(samples) {
  if (!samples.length) {
    return {
      avgErrorRatePct: 0,
      peakErrorRatePct: 0,
      avgP95LatencyMs: 0,
      peakP95LatencyMs: 0,
      peakDbPoolPct: 0,
      peakMemoryPct: 0,
      avgRps: 0
    };
  }
  const avg = (arr) => Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2));
  const max = (arr) => Number(Math.max(...arr).toFixed(2));

  return {
    avgErrorRatePct: avg(samples.map((s) => s.errorRatePct)),
    peakErrorRatePct: max(samples.map((s) => s.errorRatePct)),
    avgP95LatencyMs: Math.round(avg(samples.map((s) => s.p95LatencyMs))),
    peakP95LatencyMs: Math.round(max(samples.map((s) => s.p95LatencyMs))),
    peakDbPoolPct: Math.round(max(samples.map((s) => s.dbPoolPct))),
    peakMemoryPct: Math.round(max(samples.map((s) => s.memoryPct))),
    avgRps: avg(samples.map((s) => s.rps))
  };
}
