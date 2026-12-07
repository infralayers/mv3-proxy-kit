import { describe, it, expect, vi } from "vitest";
import {
  simulateSuspension,
  waitForWorkerRestart,
  assertStatePersistence,
  assertWakeUpResponse,
  assertAlarmPersisted,
  type ServiceWorkerLike,
  type BrowserLike,
  type BrowserTargetLike,
  type PageLike,
  type AlarmInfo,
} from "../../src/testing/index.js";

describe("@infralayers/mv3-proxy-kit/testing — suspension harness", () => {
  describe("simulateSuspension", () => {
    it("prefers worker.close() when available (Puppeteer WebWorker.close -> CDP Target.closeTarget)", async () => {
      const closeSpy = vi.fn(async () => {});
      const evaluateSpy = vi.fn();
      const worker: ServiceWorkerLike = {
        close: closeSpy,
        evaluate: evaluateSpy,
      };

      await simulateSuspension(worker);

      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(evaluateSpy).not.toHaveBeenCalled();
    });

    it("falls back to evaluating self.close() when worker.close() is absent", async () => {
      const closeSpy = vi.fn();
      const worker: ServiceWorkerLike = {
        evaluate: vi.fn(async (fn) => {
          const originalSelf = (globalThis as Record<string, unknown>).self;
          (globalThis as Record<string, unknown>).self = { close: closeSpy };
          try {
            return await fn();
          } finally {
            (globalThis as Record<string, unknown>).self = originalSelf;
          }
        }),
      };

      await simulateSuspension(worker);

      expect(worker.evaluate).toHaveBeenCalledTimes(1);
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    it("swallows expected CDP target-closed errors thrown when self.close() terminates mid-eval", async () => {
      const expectedErrors = [
        "Execution context was destroyed, most likely because of a navigation.",
        "Protocol error (Runtime.evaluate): Target closed.",
        "Session closed. Most likely the page has been closed.",
      ];

      for (const message of expectedErrors) {
        const worker: ServiceWorkerLike = {
          evaluate: vi.fn(async () => {
            throw new Error(message);
          }),
        };

        await expect(simulateSuspension(worker)).resolves.toBeUndefined();
      }
    });

    it("rethrows unexpected errors that are not caused by worker termination", async () => {
      const worker: ServiceWorkerLike = {
        evaluate: vi.fn(async () => {
          throw new Error("Permission denied");
        }),
      };

      await expect(simulateSuspension(worker)).rejects.toThrow(
        "Permission denied"
      );
    });

    it("waits deterministically until the terminated service_worker target disappears when browser is provided", async () => {
      const workerUrl = "chrome-extension://abc123/dist/background.js";
      let checks = 0;
      const worker: ServiceWorkerLike = {
        url: () => workerUrl,
        evaluate: vi.fn(async () => {
          throw new Error("Target closed.");
        }),
      };

      const activeTarget: BrowserTargetLike = {
        type: () => "service_worker",
        url: () => workerUrl,
        worker: vi.fn(async () => worker),
      };

      const browser: BrowserLike = {
        waitForTarget: vi.fn(),
        targets: vi.fn(() => {
          checks += 1;
          return checks < 3 ? [activeTarget] : [];
        }),
      };

      await simulateSuspension(worker, { browser, timeoutMs: 2_000 });
      expect(checks).toBe(3);
    });
  });

  describe("waitForWorkerRestart", () => {
    function makeTarget(
      type: string,
      url: string,
      worker: ServiceWorkerLike | null
    ): BrowserTargetLike {
      return {
        type: () => type,
        url: () => url,
        worker: vi.fn(async () => worker),
      };
    }

    it("waits for any chrome-extension service_worker target when extensionId is omitted", async () => {
      const freshWorker: ServiceWorkerLike = { evaluate: vi.fn() };
      const pageTarget = makeTarget("page", "https://example.com", null);
      const swTarget = makeTarget(
        "service_worker",
        "chrome-extension://abcdefghijklmnop/dist/background.js",
        freshWorker
      );

      const browser: BrowserLike = {
        waitForTarget: vi.fn(async (predicate) => {
          expect(predicate(pageTarget)).toBe(false);
          expect(predicate(swTarget)).toBe(true);
          return swTarget;
        }),
      };

      const result = await waitForWorkerRestart(browser);
      expect(result).toBe(freshWorker);
    });

    it("filters strictly by extensionId when provided as string or options", async () => {
      const freshWorker: ServiceWorkerLike = { evaluate: vi.fn() };
      const otherExtTarget = makeTarget(
        "service_worker",
        "chrome-extension://otherext12345678/background.js",
        null
      );
      const matchingTarget = makeTarget(
        "service_worker",
        "chrome-extension://myext12345678901/dist/background.js",
        freshWorker
      );

      const browser: BrowserLike = {
        waitForTarget: vi.fn(async (predicate, opts) => {
          expect(predicate(otherExtTarget)).toBe(false);
          expect(predicate(matchingTarget)).toBe(true);
          expect(opts?.timeout).toBe(8000);
          return matchingTarget;
        }),
      };

      const result = await waitForWorkerRestart(browser, {
        extensionId: "myext12345678901",
        timeoutMs: 8000,
      });
      expect(result).toBe(freshWorker);
    });

    it("accepts a plain extensionId string as the second argument", async () => {
      const freshWorker: ServiceWorkerLike = { evaluate: vi.fn() };
      const matchingTarget = makeTarget(
        "service_worker",
        "chrome-extension://targetid999/bg.js",
        freshWorker
      );

      const browser: BrowserLike = {
        waitForTarget: vi.fn(async (predicate) => {
          expect(predicate(matchingTarget)).toBe(true);
          return matchingTarget;
        }),
      };

      const result = await waitForWorkerRestart(browser, "targetid999");
      expect(result).toBe(freshWorker);
    });

    it("throws a descriptive error if the matched target returns a null worker", async () => {
      const emptyTarget = makeTarget(
        "service_worker",
        "chrome-extension://abc123/bg.js",
        null
      );
      const browser: BrowserLike = {
        waitForTarget: vi.fn(async () => emptyTarget),
      };

      await expect(waitForWorkerRestart(browser, "abc123")).rejects.toThrow(
        /failed to attach to restarted service worker/i
      );
    });
  });

  describe("assertStatePersistence", () => {
    function makeWorkerWithStorage(storage: {
      session?: Record<string, unknown>;
      local?: Record<string, unknown>;
    }): ServiceWorkerLike {
      return {
        evaluate: vi.fn(async (fn, ...args) => {
          const prevChrome = (globalThis as Record<string, unknown>).chrome;
          (globalThis as Record<string, unknown>).chrome = {
            storage: {
              ...(storage.session !== undefined
                ? {
                    session: {
                      get: async (key: string) => ({
                        [key]: storage.session?.[key],
                      }),
                    },
                  }
                : {}),
              local: {
                get: async (key: string) => ({
                  [key]: storage.local?.[key],
                }),
              },
            },
          };
          try {
            return await fn(...args);
          } finally {
            (globalThis as Record<string, unknown>).chrome = prevChrome;
          }
        }),
      };
    }

    it("resolves with the persisted value when chrome.storage.session matches expected", async () => {
      const expected = { host: "127.0.0.1", port: 8080, scheme: "http" };
      const worker = makeWorkerWithStorage({
        session: { proxySettings: expected },
      });

      const actual = await assertStatePersistence(
        worker,
        "proxySettings",
        expected
      );
      expect(actual).toEqual(expected);
    });

    it("falls back to chrome.storage.local when storage.session is unavailable", async () => {
      const expected = { username: "alice", password: "secret" };
      const worker = makeWorkerWithStorage({
        local: { proxyCreds: expected },
      });

      const actual = await assertStatePersistence(
        worker,
        "proxyCreds",
        expected
      );
      expect(actual).toEqual(expected);
    });

    it("falls back to chrome.storage.local in auto mode when storage.session exists but does not contain the key", async () => {
      const expected = { theme: "dark", suspendAfterMins: 30 };
      const worker = makeWorkerWithStorage({
        session: {},
        local: { gsSettings: expected },
      });

      const actual = await assertStatePersistence(
        worker,
        "gsSettings",
        expected
      );
      expect(actual).toEqual(expected);

      // Explicit storageArea: "session" must still stay strictly in session storage
      await expect(
        assertStatePersistence(worker, "gsSettings", expected, {
          storageArea: "session",
        })
      ).rejects.toThrow(/assertStatePersistence failed for key "gsSettings"/);
    });

    it("throws a descriptive mismatch error when persisted state differs from expected", async () => {
      const worker = makeWorkerWithStorage({
        session: { proxySettings: { host: "10.0.0.1", port: 3128 } },
      });

      await expect(
        assertStatePersistence(worker, "proxySettings", {
          host: "127.0.0.1",
          port: 8080,
        })
      ).rejects.toThrow(/assertStatePersistence failed for key "proxySettings"/);
    });

    it("throws when the key is missing after restart", async () => {
      const worker = makeWorkerWithStorage({ session: {} });

      await expect(
        assertStatePersistence(worker, "missingKey", { ok: true })
      ).rejects.toThrow(/assertStatePersistence failed for key "missingKey"/);
    });
  });

  describe("assertWakeUpResponse", () => {
    function makeExtensionPage(
      sendMessageImpl: (msg: unknown) => Promise<unknown>
    ): PageLike {
      return {
        evaluate: vi.fn(async (fn, ...args) => {
          const prevChrome = (globalThis as Record<string, unknown>).chrome;
          (globalThis as Record<string, unknown>).chrome = {
            runtime: { sendMessage: sendMessageImpl },
          };
          try {
            return await fn(...args);
          } finally {
            (globalThis as Record<string, unknown>).chrome = prevChrome;
          }
        }),
      };
    }

    it("resolves with the response when the woken service worker replies as expected", async () => {
      const page = makeExtensionPage(async () => ({ ok: true, reply: "pong" }));
      const res = await assertWakeUpResponse(page, "ping", {
        ok: true,
        reply: "pong",
      });
      expect(res).toEqual({ ok: true, reply: "pong" });
    });

    it("throws a deferred-listener diagnostic when Chrome reports Receiving end does not exist", async () => {
      const page = makeExtensionPage(async () => {
        throw new Error(
          "Could not establish connection. Receiving end does not exist."
        );
      });

      await expect(assertWakeUpResponse(page, "ping")).rejects.toThrow(
        /dropped the wake-up message.*synchronously at the top level/i
      );
    });

    it("throws a mismatch error when the response differs from expected", async () => {
      const page = makeExtensionPage(async () => ({ ok: false }));

      await expect(
        assertWakeUpResponse(page, "ping", { ok: true })
      ).rejects.toThrow(/assertWakeUpResponse mismatch/i);
    });
  });

  describe("assertAlarmPersisted", () => {
    function makeWorkerWithAlarms(
      alarms: Record<string, AlarmInfo | undefined>
    ): ServiceWorkerLike {
      return {
        evaluate: vi.fn(async (fn, ...args) => {
          const prevChrome = (globalThis as Record<string, unknown>).chrome;
          (globalThis as Record<string, unknown>).chrome = {
            alarms: {
              get: async (name: string) => alarms[name],
            },
          };
          try {
            return await fn(...args);
          } finally {
            (globalThis as Record<string, unknown>).chrome = prevChrome;
          }
        }),
      };
    }

    it("resolves with the AlarmInfo when the alarm survived suspension", async () => {
      const expectedAlarm: AlarmInfo = {
        name: "refresh-token",
        scheduledTime: Date.now() + 60_000,
        periodInMinutes: 5,
      };
      const worker = makeWorkerWithAlarms({ "refresh-token": expectedAlarm });

      const alarm = await assertAlarmPersisted(worker, "refresh-token");
      expect(alarm).toEqual(expectedAlarm);
    });

    it("throws a descriptive error when the alarm is missing after restart", async () => {
      const worker = makeWorkerWithAlarms({});

      await expect(
        assertAlarmPersisted(worker, "refresh-token")
      ).rejects.toThrow(/alarm "refresh-token" was not found after worker restart/i);
    });
  });
});
