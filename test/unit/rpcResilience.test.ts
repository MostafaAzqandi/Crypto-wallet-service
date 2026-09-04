import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/config/logger.js", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    fatal: vi.fn(),
  },
}));

vi.mock("../../src/config/metrics.js", () => ({
  rpcCircuitBreakerState: { set: vi.fn() },
}));

vi.mock("../../src/services/alertService.js", () => ({
  AlertService: {
    fire: vi.fn(),
    resolve: vi.fn(),
  },
}));

import {
  parseRpcUrls,
  RpcCircuitBreaker,
  callWithResilience,
  circuitBreaker,
} from "../../src/config/rpcResilience.js";
import { AlertService } from "../../src/services/alertService.js";

describe("parseRpcUrls", () => {
  it("parses a single URL", () => {
    expect(parseRpcUrls("https://rpc.example.com")).toEqual([
      "https://rpc.example.com",
    ]);
  });

  it("parses comma-separated URLs", () => {
    expect(
      parseRpcUrls("https://rpc1.example.com,https://rpc2.example.com"),
    ).toEqual(["https://rpc1.example.com", "https://rpc2.example.com"]);
  });

  it("trims whitespace around URLs", () => {
    expect(parseRpcUrls("  https://rpc1.example.com , https://rpc2.example.com  ")).toEqual([
      "https://rpc1.example.com",
      "https://rpc2.example.com",
    ]);
  });

  it("filters out empty segments from trailing commas", () => {
    expect(parseRpcUrls("https://rpc1.example.com,")).toEqual([
      "https://rpc1.example.com",
    ]);
  });

  it("returns empty array for empty string", () => {
    expect(parseRpcUrls("")).toEqual([]);
  });

  it("returns empty array for whitespace-only string", () => {
    expect(parseRpcUrls("   ")).toEqual([]);
  });

  it("handles three or more URLs", () => {
    expect(parseRpcUrls("a,b,c")).toEqual(["a", "b", "c"]);
  });
});

describe("RpcCircuitBreaker", () => {
  let breaker: RpcCircuitBreaker;

  beforeEach(() => {
    vi.useFakeTimers();
    breaker = new RpcCircuitBreaker({ threshold: 3, cooldownMs: 10_000 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts in CLOSED state", () => {
    expect(breaker.canExecute("ETH")).toBe(true);
    expect(breaker.getState("ETH")).toBe("CLOSED");
  });

  it("stays CLOSED below threshold", () => {
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH");
    expect(breaker.getState("ETH")).toBe("CLOSED");
    expect(breaker.canExecute("ETH")).toBe(true);
  });

  it("transitions CLOSED → OPEN after threshold failures", () => {
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH"); // third failure hits threshold
    expect(breaker.getState("ETH")).toBe("OPEN");
    expect(breaker.canExecute("ETH")).toBe(false);
  });

  it("stays OPEN before cooldown expires", () => {
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH"); // OPEN
    vi.advanceTimersByTime(5_000); // half cooldown
    expect(breaker.getState("ETH")).toBe("OPEN");
    expect(breaker.canExecute("ETH")).toBe(false);
  });

  it("transitions OPEN → HALF_OPEN after cooldown via canExecute", () => {
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH"); // OPEN
    vi.advanceTimersByTime(10_001);
    expect(breaker.canExecute("ETH")).toBe(true); // triggers transition to HALF_OPEN
    expect(breaker.getState("ETH")).toBe("HALF_OPEN");
  });

  it("transitions OPEN → HALF_OPEN after cooldown via getState", () => {
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH"); // OPEN
    vi.advanceTimersByTime(10_001);
    expect(breaker.getState("ETH")).toBe("HALF_OPEN"); // getState triggers transition
  });

  it("transitions HALF_OPEN → CLOSED on success", () => {
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH"); // OPEN
    vi.advanceTimersByTime(10_001);
    breaker.canExecute("ETH"); // triggers HALF_OPEN
    breaker.recordSuccess("ETH");
    expect(breaker.getState("ETH")).toBe("CLOSED");
  });

  it("transitions HALF_OPEN → OPEN on failure (resets timer)", () => {
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH"); // OPEN at t=0
    vi.advanceTimersByTime(10_001); // t=10001
    breaker.canExecute("ETH"); // triggers HALF_OPEN
    breaker.recordFailure("ETH"); // failure in HALF_OPEN, opens again at t=10001
    expect(breaker.getState("ETH")).toBe("OPEN");
    expect(breaker.canExecute("ETH")).toBe(false);

    // Cooldown resets — advancing 10_000 from t=10001 = t=20001, which is exactly 10s
    // but Date.now() - openedAt >= cooldownMs needs >= 10_000, so 10_000 is enough
    vi.advanceTimersByTime(10_000); // t=20001
    // canExecute triggers HALF_OPEN transition since 20001-10001 = 10000 >= 10_000
    expect(breaker.canExecute("ETH")).toBe(true);

    // Verify: trip it again and it takes a full cooldown
    breaker.recordFailure("ETH"); // OPEN at t=20001
    vi.advanceTimersByTime(10_000); // t=30001, exactly 10s
    expect(breaker.canExecute("ETH")).toBe(true);
  });

  it("resets failure counter on success in CLOSED state", () => {
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH");
    breaker.recordSuccess("ETH"); // resets counter
    breaker.recordFailure("ETH"); // only 1 failure now, not 3
    expect(breaker.getState("ETH")).toBe("CLOSED");
  });

  it("fires AlertService.fire on CLOSED → OPEN", async () => {
    vi.mocked(AlertService.fire).mockClear();
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH");
    expect(AlertService.fire).toHaveBeenCalledWith(
      "rpc_circuit_open_ETH_default",
      expect.stringContaining("Circuit breaker opened for ETH"),
      expect.objectContaining({ chain: "ETH" }),
    );
  });

  it("fires AlertService.resolve on recovery to CLOSED", async () => {
    vi.mocked(AlertService.resolve).mockClear();
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH"); // OPEN
    vi.advanceTimersByTime(10_001);
    breaker.canExecute("ETH"); // HALF_OPEN
    breaker.recordSuccess("ETH"); // CLOSED
    expect(AlertService.resolve).toHaveBeenCalledWith("rpc_circuit_open_ETH_default");
  });

  it("isolates state per chain", () => {
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH"); // ETH is OPEN
    expect(breaker.getState("ETH")).toBe("OPEN");
    expect(breaker.getState("BSC")).toBe("CLOSED");
    expect(breaker.canExecute("BSC")).toBe(true);
  });

  it("reset() clears everything", () => {
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH");
    breaker.recordFailure("ETH"); // OPEN
    breaker.reset("ETH");
    expect(breaker.getState("ETH")).toBe("CLOSED");
    expect(breaker.canExecute("ETH")).toBe(true);
  });
});

describe("callWithResilience", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    circuitBreaker.reset("ETH::default");
    circuitBreaker.reset("BSC::default");
    vi.mocked(AlertService.fire).mockClear();
    vi.mocked(AlertService.resolve).mockClear();
  });

  afterEach(async () => {
    // Run any pending timers so in-flight timeout rejections are handled
    await vi.runAllTimersAsync();
    vi.useRealTimers();
  });

  it("executes the function and returns result on success", async () => {
    const fn = vi.fn().mockResolvedValue("ok");
    const result = await callWithResilience("ETH", fn, { timeoutMs: 5000 });
    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledOnce();
  });

  it("throws immediately when circuit is OPEN", async () => {
    circuitBreaker.reset("ETH::default");
    // Trip the breaker manually (callWithResilience uses "ETH::default" as key)
    for (let i = 0; i < 5; i++) circuitBreaker.recordFailure("ETH::default");
    expect(circuitBreaker.getState("ETH::default")).toBe("OPEN");

    const fn = vi.fn().mockResolvedValue("ok");
    await expect(
      callWithResilience("ETH", fn, { timeoutMs: 5000 }),
    ).rejects.toThrow("Circuit breaker is OPEN for ETH");
    expect(fn).not.toHaveBeenCalled();
  });

  it("records failure on function error", async () => {
    circuitBreaker.reset("ETH");
    const fn = vi.fn().mockRejectedValue(new Error("rpc error"));
    await expect(
      callWithResilience("ETH", fn, { timeoutMs: 5000 }),
    ).rejects.toThrow("rpc error");
    // 1 failure recorded, threshold is 5
    expect(circuitBreaker.getState("ETH")).toBe("CLOSED");
  });

  it("times out when function takes too long", async () => {
    const fn = vi.fn().mockImplementation(
      () => new Promise((resolve) => setTimeout(resolve, 60_000)),
    );
    const promise = callWithResilience("ETH", fn, { timeoutMs: 1000 });
    promise.catch(() => {}); // prevent unhandled rejection when timeout fires
    // Advance past the timeout
    await vi.advanceTimersByTimeAsync(1001);
    await expect(promise).rejects.toThrow("timed out");
  });

  it("resets failure counter on success", async () => {
    circuitBreaker.reset("ETH::default");
    circuitBreaker.recordFailure("ETH::default"); // 1 failure
    circuitBreaker.recordFailure("ETH::default"); // 2 failures

    const fn = vi.fn().mockResolvedValue("ok");
    await callWithResilience("ETH", fn, { timeoutMs: 5000 });
    // Counter should be reset — need 5 more failures to open
    circuitBreaker.recordFailure("ETH::default");
    circuitBreaker.recordFailure("ETH::default");
    circuitBreaker.recordFailure("ETH::default");
    expect(circuitBreaker.getState("ETH::default")).toBe("CLOSED"); // 3 failures, threshold is 5
  });

  it("uses default 10s timeout when not specified", async () => {
    const fn = vi.fn().mockImplementation(
      () => new Promise((resolve) => setTimeout(resolve, 60_000)),
    );
    const promise = callWithResilience("ETH", fn);
    promise.catch(() => {}); // prevent unhandled rejection when timeout fires
    await vi.advanceTimersByTimeAsync(10_001);
    await expect(promise).rejects.toThrow("timed out after 10000ms");
  });
});
