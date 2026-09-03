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
  halfOpenMaxCalls: 1,
};

export class RpcCircuitBreaker {
  private chains = new Map<string, ChainBreaker>();
  private threshold: number;
  private cooldownMs: number;

  constructor(
    opts: { threshold?: number; cooldownMs?: number } = {},
  ) {
    this.threshold = opts.threshold ?? DEFAULTS.threshold;
    this.cooldownMs = opts.cooldownMs ?? DEFAULTS.cooldownMs;
  }

  private getOrCreate(chain: string): ChainBreaker {
    let breaker = this.chains.get(chain);
    if (!breaker) {
      breaker = { state: "CLOSED", consecutiveFailures: 0, openedAt: 0 };
      this.chains.set(chain, breaker);
    }
    return breaker;
  }

  private setState(chain: string, breaker: ChainBreaker, newState: CircuitState): void {
    const oldState = breaker.state;
    breaker.state = newState;
    rpcCircuitBreakerState.set({ blockchain: chain }, NUMERIC_STATE[newState]);

    if (oldState === "CLOSED" && newState === "OPEN") {
      logger.warn({ chain }, "Circuit breaker OPENED - RPC calls blocked");
      AlertService.fire(
        `rpc_circuit_open_${chain}`,
        `Circuit breaker opened for ${chain} - all RPC calls blocked`,
        { chain, consecutiveFailures: breaker.consecutiveFailures },
      );
    }
    if (oldState !== "CLOSED" && newState === "CLOSED") {
      logger.info({ chain }, "Circuit breaker CLOSED - RPC calls resumed");
      AlertService.resolve(`rpc_circuit_open_${chain}`);
    }
  }

  canExecute(chain: string): boolean {
    const breaker = this.getOrCreate(chain);
    if (breaker.state === "OPEN") {
      if (Date.now() - breaker.openedAt >= this.cooldownMs) {
        this.setState(chain, breaker, "HALF_OPEN");
        return true;
      }
      return false;
    }
    return true;
  }

  recordSuccess(chain: string): void {
    const breaker = this.getOrCreate(chain);
    breaker.consecutiveFailures = 0;
    if (breaker.state === "HALF_OPEN") {
      this.setState(chain, breaker, "CLOSED");
    }
  }

  recordFailure(chain: string): void {
    const breaker = this.getOrCreate(chain);
    breaker.consecutiveFailures++;

    if (breaker.state === "HALF_OPEN") {
      breaker.openedAt = Date.now();
      this.setState(chain, breaker, "OPEN");
      return;
    }

    if (breaker.state === "CLOSED" && breaker.consecutiveFailures >= this.threshold) {
      breaker.openedAt = Date.now();
      this.setState(chain, breaker, "OPEN");
    }
  }

  getState(chain: string): CircuitState {
    const breaker = this.getOrCreate(chain);
    if (breaker.state === "OPEN" && Date.now() - breaker.openedAt >= this.cooldownMs) {
      this.setState(chain, breaker, "HALF_OPEN");
      return "HALF_OPEN";
    }
    return breaker.state;
  }

  reset(chain: string): void {
    const breaker = this.getOrCreate(chain);
    breaker.consecutiveFailures = 0;
    breaker.state = "CLOSED";
    breaker.openedAt = 0;
    rpcCircuitBreakerState.set({ blockchain: chain }, NUMERIC_STATE.CLOSED);
  }
}

export const circuitBreaker = new RpcCircuitBreaker();

export async function callWithResilience<T>(
  chain: string,
  fn: () => Promise<T>,
  opts?: { timeoutMs?: number },
): Promise<T> {
  if (!circuitBreaker.canExecute(chain)) {
    throw new CircuitOpenError(chain);
  }

  const timeoutMs = opts?.timeoutMs ?? 10_000;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        circuitBreaker.recordFailure(chain);
        reject(new Error(`RPC call timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    fn()
      .then((result) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          circuitBreaker.recordSuccess(chain);
          resolve(result);
        }
      })
      .catch((err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          circuitBreaker.recordFailure(chain);
          reject(err);
        }
      })
      .catch(() => {}); // suppress unhandled rejection when timeout fires first
  });
}
