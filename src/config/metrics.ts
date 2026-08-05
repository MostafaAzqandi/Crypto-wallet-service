import {
  Registry,
  Gauge,
  Counter,
  collectDefaultMetrics,
} from "prom-client";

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
