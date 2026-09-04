import { Registry, Gauge, Counter, collectDefaultMetrics } from "prom-client";

interface PrometheusTarget {
  labels: { job: string; instance: string };
  health: "up" | "down" | "unknown";
  lastScrape: string;
  lastError: string;
}

export const metricsRegistry = new Registry();
collectDefaultMetrics({ register: metricsRegistry }); // process CPU/memory/event-loop, free baseline

export const scannerLagBlocks = new Gauge({
  name: "scanner_lag_blocks",
  help: "Blocks between the scanner's current cursor and the chain tip",
  labelNames: ["blockchain"],
  registers: [metricsRegistry],
});

export const scannerStatus = new Gauge({
  name: "scanner_status",
  help: "1 = running, 0 = stopped, -1 = error",
  labelNames: ["blockchain"],
  registers: [metricsRegistry],
});

export const depositsDetectedTotal = new Counter({
  name: "deposits_detected_total",
  help: "Total deposits ingested by DepositService",
  labelNames: ["blockchain", "asset"],
  registers: [metricsRegistry],
});

export const webhookDeliveryTotal = new Counter({
  name: "webhook_delivery_total",
  help: "Webhook delivery attempts by outcome",
  labelNames: ["status", "result"], // result: "success" | "failure"
  registers: [metricsRegistry],
});

export const sweepAttemptsTotal = new Counter({
  name: "sweep_attempts_total",
  help: "Sweep attempts by chain and outcome",
  labelNames: ["blockchain", "result"], // result: "success" | "failure" | "skipped"
  registers: [metricsRegistry],
});

export const confirmedNotSweptGauge = new Gauge({
  name: "deposits_confirmed_not_swept",
  help: "Confirmed deposits not yet completed - a growing number suggests the sweeper is stuck or disabled",
  registers: [metricsRegistry],
});

export const seedingGasStuckGauge = new Gauge({
  name: "deposits_seeding_gas_stuck",
  help: "Deposits sitting in seeding_gas past the stuck threshold",
  registers: [metricsRegistry],
});

export const rpcCircuitBreakerState = new Gauge({
  name: "rpc_circuit_breaker_state",
  help: "Circuit breaker state: 0=closed, 1=open, 2=half_open",
  labelNames: ["blockchain", "url"],
  registers: [metricsRegistry],
});

export async function checkMonitoringStack(): Promise<{
  prometheus: boolean | "not configured";
  grafana: boolean | "not configured";
}> {
  const check = async (
    url: string | undefined,
    path: string,
  ): Promise<boolean | "not configured"> => {
    if (!url) return "not configured";
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(`${url}${path}`, { signal: controller.signal });
      clearTimeout(timeout);
      return res.ok;
    } catch {
      return false;
    }
  };

  const [prometheus, grafana] = await Promise.all([
    check(process.env.PROMETHEUS_URL, "/-/healthy"),
    check(process.env.GRAFANA_URL, "/api/health"),
  ]);

  return { prometheus, grafana };
}

export async function checkScrapeTargetHealth(): Promise<
  | {
      api: {
        status:
          | "confirmed_up"
          | "confirmed_down"
          | "not_found"
          | "check_failed";
        detail?: string;
      };
      worker: {
        status:
          | "confirmed_up"
          | "confirmed_down"
          | "not_found"
          | "check_failed";
        detail?: string;
      };
    }
  | { status: "not_configured" }
> {
  const prometheusUrl = process.env.PROMETHEUS_URL;
  if (!prometheusUrl) return { status: "not_configured" };

  const checkJob = (
    activeTargets: PrometheusTarget[],
    jobName: string,
  ): {
    status: "confirmed_up" | "confirmed_down" | "not_found";
    detail?: string;
  } => {
    const target = activeTargets.find((t) => t.labels.job === jobName);

    if (!target) {
      return {
        status: "not_found",
        detail: `No target with job=${jobName} found in Prometheus's config`,
      };
    }

    if (target.health !== "up") {
      return {
        status: "confirmed_down",
        detail: target.lastError || "Target reported unhealthy",
      };
    }

    return { status: "confirmed_up", detail: target.lastScrape };
  };

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(`${prometheusUrl}/api/v1/targets`, {
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!res.ok) {
      const failed = {
        status: "check_failed" as const,
        detail: `Prometheus API returned ${res.status}`,
      };
      return { api: failed, worker: failed };
    }

    const data = await res.json();
    const activeTargets: PrometheusTarget[] = data?.data?.activeTargets ?? [];

    return {
      api: checkJob(activeTargets, "wallet-service-api"),
      worker: checkJob(activeTargets, "wallet-service-worker"),
    };
  } catch (err) {
    const failed = {
      status: "check_failed" as const,
      detail: err instanceof Error ? err.message : String(err),
    };
    return { api: failed, worker: failed };
  }
}
