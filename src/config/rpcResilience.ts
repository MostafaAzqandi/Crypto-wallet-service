import { AlertService } from "../services/alertService.js";
import { rpcCircuitBreakerState } from "./metrics.js";
import { logger } from "./logger.js";

export class CircuitOpenError extends Error {
  public readonly chain: string;
  constructor(chain: string) {
    super(`Circuit breaker is OPEN for ${chain} - RPC call blocked`);
    this.name = "CircuitOpenError";
    this.chain = chain;
  }
}

export function parseRpcUrls(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

const NUMERIC_STATE: Record<CircuitState, number> = {
  CLOSED: 0,
  OPEN: 1,
  HALF_OPEN: 2,
};

interface ChainBreaker {
  state: CircuitState;
  consecutiveFailures: number;
  openedAt: number;
}

const DEFAULTS = {
  threshold: 5,
  cooldownMs: 60_000,
};

export class RpcCircuitBreaker {
  private breakers = new Map<string, ChainBreaker>();
  private threshold: number;
  private cooldownMs: number;

  constructor(
    opts: { threshold?: number; cooldownMs?: number } = {},
  ) {
    this.threshold = opts.threshold ?? DEFAULTS.threshold;
    this.cooldownMs = opts.cooldownMs ?? DEFAULTS.cooldownMs;
  }

  private getOrCreate(key: string): ChainBreaker {
    let breaker = this.breakers.get(key);
    if (!breaker) {
      breaker = { state: "CLOSED", consecutiveFailures: 0, openedAt: 0 };
      this.breakers.set(key, breaker);
    }
    return breaker;
  }

  private setState(key: string, breaker: ChainBreaker, newState: CircuitState): void {
    const oldState = breaker.state;
    breaker.state = newState;

    const parts = key.split("::");
    const chain = parts[0] ?? key;
    const url = parts[1] ?? "default";
    rpcCircuitBreakerState.set({ blockchain: chain, url }, NUMERIC_STATE[newState]);

    if (oldState === "CLOSED" && newState === "OPEN") {
      logger.warn({ chain, url, consecutiveFailures: breaker.consecutiveFailures }, "Circuit breaker OPENED for RPC endpoint - calls blocked until cooldown expires");
      AlertService.fire(
        `rpc_circuit_open_${chain}_${url}`,
        `Circuit breaker opened for ${chain} (${url}) - RPC calls blocked`,
        { chain, url, consecutiveFailures: breaker.consecutiveFailures },
      );
    }
    if (oldState !== "CLOSED" && newState === "CLOSED") {
      logger.info({ chain, url }, "Circuit breaker CLOSED for RPC endpoint - calls resumed");
      AlertService.resolve(`rpc_circuit_open_${chain}_${url}`);
    }
  }

  canExecute(key: string): boolean {
    const breaker = this.getOrCreate(key);
    if (breaker.state === "OPEN") {
      if (Date.now() - breaker.openedAt >= this.cooldownMs) {
        this.setState(key, breaker, "HALF_OPEN");
        return true;
      }
      return false;
    }
    return true;
  }

  recordSuccess(key: string): void {
    const breaker = this.getOrCreate(key);
    breaker.consecutiveFailures = 0;
    if (breaker.state === "HALF_OPEN") {
      this.setState(key, breaker, "CLOSED");
    }
  }

  recordFailure(key: string): void {
    const breaker = this.getOrCreate(key);
    breaker.consecutiveFailures++;

    if (breaker.state === "HALF_OPEN") {
      breaker.openedAt = Date.now();
      this.setState(key, breaker, "OPEN");
      return;
    }

    if (breaker.state === "CLOSED" && breaker.consecutiveFailures >= this.threshold) {
      breaker.openedAt = Date.now();
      this.setState(key, breaker, "OPEN");
    }
  }

  getState(key: string): CircuitState {
    const breaker = this.getOrCreate(key);
    if (breaker.state === "OPEN" && Date.now() - breaker.openedAt >= this.cooldownMs) {
      this.setState(key, breaker, "HALF_OPEN");
      return "HALF_OPEN";
    }
    return breaker.state;
  }

  reset(key: string): void {
    const breaker = this.getOrCreate(key);
    breaker.consecutiveFailures = 0;
    breaker.state = "CLOSED";
    breaker.openedAt = 0;

    const parts = key.split("::");
    const chain = parts[0] ?? key;
    const url = parts[1] ?? "default";
    rpcCircuitBreakerState.set({ blockchain: chain, url }, NUMERIC_STATE.CLOSED);
  }
}

export const circuitBreaker = new RpcCircuitBreaker();

export async function callWithResilience<T>(
  chain: string,
  fn: () => Promise<T>,
  opts?: { timeoutMs?: number },
): Promise<T> {
  const key = `${chain}::default`;
  if (!circuitBreaker.canExecute(key)) {
    throw new CircuitOpenError(chain);
  }

  const timeoutMs = opts?.timeoutMs ?? 10_000;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        // Don't record timeout as a circuit breaker failure — timeouts are
        // expected and handled by the caller (failover/retry). Only actual
        // RPC errors (connection refused, server errors) should trip the breaker.
        reject(new Error(`RPC call timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    fn()
      .then((result) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          circuitBreaker.recordSuccess(key);
          resolve(result);
        }
      })
      .catch((err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          circuitBreaker.recordFailure(key);
          reject(err);
        }
      })
      .catch(() => {}); // suppress unhandled rejection when timeout fires first
  });
}

export async function callWithFailover<T>(
  chain: string,
  urls: string[],
  fn: (url: string) => Promise<T>,
  opts?: { timeoutMs?: number; isRetryable?: (err: Error) => boolean },
): Promise<T> {
  if (urls.length === 0) {
    throw new Error(`No RPC URLs configured for ${chain}`);
  }

  const timeoutMs = opts?.timeoutMs ?? 10_000;
  const isRetryable = opts?.isRetryable;
  let lastError: Error | undefined;
  const triedUrls: string[] = [];

  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    const key = `${chain}::${url}`;

    if (!circuitBreaker.canExecute(key)) {
      lastError = new CircuitOpenError(chain);
      triedUrls.push(`${url} (circuit open, skipped)`);
      logger.debug({ chain, url, attempt: i + 1, total: urls.length }, "Failover: skipping URL - circuit breaker open");
      continue;
    }

    try {
      const result = await new Promise<T>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            // Don't record timeout as circuit breaker failure — timeouts are
            // expected and handled by failover to the next URL.
            reject(new Error(`RPC call to ${url} timed out after ${timeoutMs}ms`));
          }
        }, timeoutMs);

        fn(url)
          .then((result) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              circuitBreaker.recordSuccess(key);
              resolve(result);
            }
          })
          .catch((err) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              // If the caller considers this error retryable (e.g. eth_getLogs
              // block range too wide), don't count it as a circuit breaker failure.
              // The caller will handle the retry logic (e.g. halving the range).
              if (!isRetryable || !isRetryable(err)) {
                circuitBreaker.recordFailure(key);
              }
              reject(err);
            }
          })
          .catch(() => {}); // suppress unhandled rejection when timeout fires first
      });

      if (i > 0) {
        logger.info(
          { chain, failedUrl: urls[0], successUrl: url, attempts: i + 1 },
          "Failover succeeded - RPC URL fallback worked",
        );
      }
      return result;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      triedUrls.push(`${url} (${lastError.message})`);
      logger.warn(
        { chain, url, err: lastError.message, attempt: i + 1, total: urls.length },
        "Failover: URL failed, trying next",
      );
    }
  }

  logger.error(
    { chain, triedUrls, error: lastError?.message },
    "All RPC URLs exhausted - every endpoint failed",
  );
  throw lastError ?? new Error(`All RPC URLs failed for ${chain}`);
}
