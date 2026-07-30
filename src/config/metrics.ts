import { Registry, Gauge, Counter, Histogram, collectDefaultMetrics } from "prom-client";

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