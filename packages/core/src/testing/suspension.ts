/**
 * Structural subset of a Puppeteer WebWorker (or equivalent CDP worker handle).
 * Keeps `@infralayers/mv3-proxy-kit/testing` free of runtime Puppeteer dependencies.
 */
export interface ServiceWorkerLike {
  evaluate: <T, Args extends unknown[]>(
    fn: (...args: Args) => T | Promise<T>,
    ...args: Args
  ) => Promise<T>;
  close?: () => Promise<void>;
  url?: () => string;
}

/**
 * Structural subset of a Puppeteer Target.
 */
export interface BrowserTargetLike {
  type: () => string;
  url: () => string;
  worker: () => Promise<ServiceWorkerLike | null>;
}

/**
 * Structural subset of a Puppeteer Browser.
 */
export interface BrowserLike {
  waitForTarget: (
    predicate: (target: BrowserTargetLike) => boolean,
    options?: { timeout?: number }
  ) => Promise<BrowserTargetLike>;
  targets?: () => BrowserTargetLike[];
}

/**
 * Structural subset of a Puppeteer Page (an open extension page such as popup.html)
 * capable of sending `chrome.runtime.sendMessage` to wake a suspended service worker.
 */
export interface PageLike {
  evaluate: <T, Args extends unknown[]>(
    fn: (...args: Args) => T | Promise<T>,
    ...args: Args
  ) => Promise<T>;
}

export interface AlarmInfo {
  name: string;
  scheduledTime: number;
  periodInMinutes?: number;
}

export interface SimulateSuspensionOptions {
  /**
   * Optional browser handle. When provided (with `browser.targets()`),
   * `simulateSuspension` waits deterministically until the terminated
   * `service_worker` target is completely removed from Chrome's active target list.
   */
  browser?: BrowserLike;
  /** Maximum time in milliseconds to wait for target teardown (default: 5000). */
  timeoutMs?: number;
}

export interface WaitForWorkerRestartOptions {
  /** Extension ID to match (`chrome-extension://<extensionId>/...`). */
  extensionId?: string;
  /** Maximum time in milliseconds to wait for the restarted worker target. */
  timeoutMs?: number;
}

export interface AssertStatePersistenceOptions {
  /**
   * Storage area to inspect inside the restarted service worker.
   * Defaults to `'auto'` (checks `storage.session` first, then falls back to
   * `storage.local` if the key is not found).
   */
  storageArea?: "auto" | "session" | "local";
}

const EXPECTED_CLOSE_ERROR_PATTERNS = [
  /execution context was destroyed/i,
  /target closed/i,
  /session closed/i,
];

function isExpectedWorkerCloseError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return EXPECTED_CLOSE_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

function isDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    typeof a !== "object" ||
    a === null ||
    typeof b !== "object" ||
    b === null
  ) {
    return false;
  }

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((item, idx) => isDeepEqual(item, b[idx]));
  }

  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;

  return keysA.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(b, key) &&
      isDeepEqual(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key]
      )
  );
}

/**
 * Programmatically terminates an MV3 extension service worker.
 *
 * Prefers `worker.close()` (Puppeteer's `WebWorker.close()`, which sends CDP
 * `Target.closeTarget` to genuinely stop a Chrome MV3 ServiceWorkerGlobalScope),
 * falling back to `self.close()` inside `worker.evaluate()` for environments
 * without `worker.close()`.
 *
 * Swallows expected CDP disconnect errors that occur when the worker closes mid-evaluation.
 * When `options.browser` is provided, waits deterministically until Chrome removes the
 * terminated `service_worker` target from `browser.targets()`.
 */
export async function simulateSuspension(
  worker: ServiceWorkerLike,
  options: SimulateSuspensionOptions = {}
): Promise<void> {
  const workerUrl = worker.url?.();

  try {
    if (typeof worker.close === "function") {
      await worker.close();
    } else {
      await worker.evaluate(() => {
        (
          globalThis as unknown as { self?: { close?: () => void } }
        ).self?.close?.();
      });
    }
  } catch (err) {
    if (!isExpectedWorkerCloseError(err)) {
      throw err;
    }
  }

  if (options.browser?.targets) {
    const timeoutMs = options.timeoutMs ?? 5_000;
    const deadline = Date.now() + timeoutMs;
    const isTargetStillAlive = () =>
      options.browser!.targets!().some(
        (t) =>
          t.type() === "service_worker" &&
          (workerUrl ? t.url() === workerUrl : t.url().startsWith("chrome-extension://"))
      );

    while (isTargetStillAlive()) {
      if (Date.now() >= deadline) {
        throw new Error(
          `mv3-proxy-kit/testing: timed out after ${timeoutMs}ms waiting for service worker target to unload.`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

/**
 * Waits for Chrome to spin up a fresh MV3 extension service worker target after suspension
 * and attaches to its worker handle.
 */
export async function waitForWorkerRestart(
  browser: BrowserLike,
  extensionIdOrOptions?: string | WaitForWorkerRestartOptions
): Promise<ServiceWorkerLike> {
  const options: WaitForWorkerRestartOptions =
    typeof extensionIdOrOptions === "string"
      ? { extensionId: extensionIdOrOptions }
      : (extensionIdOrOptions ?? {});

  const expectedPrefix = options.extensionId
    ? `chrome-extension://${options.extensionId}/`
    : "chrome-extension://";

  const target = await browser.waitForTarget(
    (t) => t.type() === "service_worker" && t.url().startsWith(expectedPrefix),
    options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : undefined
  );

  const worker = await target.worker();
  if (!worker) {
    throw new Error(
      `mv3-proxy-kit/testing: failed to attach to restarted service worker at ${target.url()}`
    );
  }

  return worker;
}

/**
 * Verifies that a state key stored via `createPersistedState` (in `chrome.storage.session`
 * or `chrome.storage.local`) survived service worker suspension and matches `expected`.
 *
 * Returns the actual persisted value on success, or throws a descriptive error on mismatch.
 */
export async function assertStatePersistence<T>(
  worker: ServiceWorkerLike,
  key: string,
  expected: T,
  options: AssertStatePersistenceOptions = {}
): Promise<T> {
  const storageArea = options.storageArea ?? "auto";

  const actual = await worker.evaluate(
    async (storageKey: string, area: "auto" | "session" | "local") => {
      const g = globalThis as unknown as {
        chrome?: {
          storage?: {
            session?: { get: (k: string) => Promise<Record<string, unknown>> };
            local?: { get: (k: string) => Promise<Record<string, unknown>> };
          };
        };
        browser?: {
          storage?: {
            session?: { get: (k: string) => Promise<Record<string, unknown>> };
            local?: { get: (k: string) => Promise<Record<string, unknown>> };
          };
        };
      };

      const storage = g.chrome?.storage ?? g.browser?.storage;
      if (!storage) {
        throw new Error(
          "mv3-proxy-kit/testing: chrome.storage / browser.storage is unavailable inside the worker."
        );
      }

      if (area === "auto") {
        if (!storage.session && !storage.local) {
          throw new Error(
            'mv3-proxy-kit/testing: requested storage area "auto" is unavailable.'
          );
        }
        if (storage.session) {
          const sessionResult = await storage.session.get(storageKey);
          if (
            Object.prototype.hasOwnProperty.call(sessionResult, storageKey) &&
            sessionResult[storageKey] !== undefined
          ) {
            return sessionResult[storageKey];
          }
        }
        if (storage.local) {
          const localResult = await storage.local.get(storageKey);
          return localResult[storageKey];
        }
        return undefined;
      }

      const targetArea = area === "session" ? storage.session : storage.local;
      if (!targetArea) {
        throw new Error(
          `mv3-proxy-kit/testing: requested storage area "${area}" is unavailable.`
        );
      }

      const result = await targetArea.get(storageKey);
      return result[storageKey];
    },
    key,
    storageArea
  );

  if (!isDeepEqual(actual, expected)) {
    throw new Error(
      `mv3-proxy-kit/testing: assertStatePersistence failed for key "${key}". Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}.`
    );
  }

  return actual as T;
}

/**
 * Sends a `chrome.runtime.sendMessage(message)` from an extension page (e.g., popup.html)
 * to wake a suspended MV3 service worker and verifies that a top-level `onMessage` listener
 * handled it cleanly.
 *
 * Catches deferred/async `addListener` bugs where Chrome drops the wake-up message and throws
 * `"Could not establish connection. Receiving end does not exist."`.
 */
export async function assertWakeUpResponse<TResponse = unknown>(
  page: PageLike,
  message: unknown,
  expectedResponse?: TResponse
): Promise<TResponse> {
  let response: TResponse;
  try {
    response = await page.evaluate(async (msg: unknown) => {
      const g = globalThis as unknown as {
        chrome?: {
          runtime?: { sendMessage: (m: unknown) => Promise<unknown> };
        };
        browser?: {
          runtime?: { sendMessage: (m: unknown) => Promise<unknown> };
        };
      };
      const runtime = g.chrome?.runtime ?? g.browser?.runtime;
      if (!runtime) {
        throw new Error(
          "mv3-proxy-kit/testing: chrome.runtime.sendMessage is unavailable on this page (ensure you navigated to a chrome-extension:// page)."
        );
      }
      return (await runtime.sendMessage(msg)) as TResponse;
    }, message);
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    if (/receiving end does not exist|message port closed/i.test(rawMsg)) {
      throw new Error(
        `mv3-proxy-kit/testing: assertWakeUpResponse failed — service worker dropped the wake-up message (${rawMsg}). Ensure chrome.runtime.onMessage.addListener is registered synchronously at the top level of your service worker.`
      );
    }
    throw err;
  }

  if (expectedResponse !== undefined && !isDeepEqual(response, expectedResponse)) {
    throw new Error(
      `mv3-proxy-kit/testing: assertWakeUpResponse mismatch. Expected ${JSON.stringify(expectedResponse)}, received ${JSON.stringify(response)}.`
    );
  }

  return response;
}

/**
 * Verifies that a scheduled `chrome.alarms` alarm survived MV3 service worker suspension
 * (proving the extension uses `chrome.alarms` rather than ephemeral `setTimeout`/`setInterval`).
 */
export async function assertAlarmPersisted(
  worker: ServiceWorkerLike,
  alarmName: string
): Promise<AlarmInfo> {
  const alarm = await worker.evaluate(async (name: string) => {
    const g = globalThis as unknown as {
      chrome?: {
        alarms?: { get: (n: string) => Promise<AlarmInfo | undefined> };
      };
      browser?: {
        alarms?: { get: (n: string) => Promise<AlarmInfo | undefined> };
      };
    };
    const alarms = g.chrome?.alarms ?? g.browser?.alarms;
    if (!alarms) {
      throw new Error(
        'mv3-proxy-kit/testing: chrome.alarms is unavailable inside the worker (add "alarms" to manifest permissions).'
      );
    }
    return alarms.get(name);
  }, alarmName);

  if (!alarm) {
    throw new Error(
      `mv3-proxy-kit/testing: assertAlarmPersisted failed — alarm "${alarmName}" was not found after worker restart. Use chrome.alarms.create("${alarmName}", ...) instead of setTimeout/setInterval.`
    );
  }

  return alarm;
}
