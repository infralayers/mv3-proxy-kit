import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import puppeteer, { type Browser } from "puppeteer-core";
import {
  simulateSuspension,
  waitForWorkerRestart,
  assertStatePersistence,
  assertWakeUpResponse,
  type BrowserLike,
  type PageLike,
  type ServiceWorkerLike,
} from "../../src/testing/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLE_EXT_DIR = path.resolve(__dirname, "../../../example-extension");

function resolveChromeExecutable(): string {
  const candidates = [
    process.env.CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter((p): p is string => Boolean(p));

  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error(
      `No Chrome/Chromium binary found. Checked: ${candidates.join(", ")}. Set CHROME_PATH to run E2E tests.`
    );
  }
  return found;
}

function stageChromeExtension(): string {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mv3-proxy-kit-e2e-"));
  fs.copyFileSync(
    path.join(EXAMPLE_EXT_DIR, "manifest.chrome.json"),
    path.join(tmpDir, "manifest.json")
  );
  fs.cpSync(path.join(EXAMPLE_EXT_DIR, "dist"), path.join(tmpDir, "dist"), {
    recursive: true,
  });
  fs.cpSync(path.join(EXAMPLE_EXT_DIR, "src"), path.join(tmpDir, "src"), {
    recursive: true,
  });
  return tmpDir;
}

describe("MV3 Service Worker Suspension E2E (Real Chrome)", () => {
  let browser: Browser;
  let stagedExtDir: string;

  beforeAll(async () => {
    const distBg = path.join(EXAMPLE_EXT_DIR, "dist/background.js");
    if (!fs.existsSync(distBg)) {
      throw new Error(
        `Missing ${distBg}. Build example-extension first (npm run build --workspace=packages/example-extension).`
      );
    }

    stagedExtDir = stageChromeExtension();
    browser = await puppeteer.launch({
      executablePath: resolveChromeExecutable(),
      headless: false,
      pipe: true,
      enableExtensions: [stagedExtDir],
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
    if (stagedExtDir) {
      fs.rmSync(stagedExtDir, { recursive: true, force: true });
    }
  });

  it("persists and re-hydrates createPersistedState across a forced MV3 service worker termination", async () => {
    const browserLike = browser as unknown as BrowserLike;

    // 1. Attach to the initial MV3 service worker and extract its extension ID
    const initialWorker = await waitForWorkerRestart(browserLike, {
      timeoutMs: 15_000,
    });
    const workerUrl = initialWorker.url?.() ?? "";
    const match = workerUrl.match(/^chrome-extension:\/\/([^/]+)\//);
    expect(match, `Unexpected service worker URL: ${workerUrl}`).toBeTruthy();
    const extensionId = match![1];

    // 2. Open the extension popup and store proxy state via ENABLE_PROXY
    const popupPage = await browser.newPage();
    const pageErrors: string[] = [];
    popupPage.on("pageerror", (err) => pageErrors.push(err.message));

    await popupPage.goto(
      `chrome-extension://${extensionId}/src/popup.html`,
      { waitUntil: "domcontentloaded" }
    );

    const enableRes = await popupPage.evaluate(async () => {
      const c = (globalThis as unknown as { chrome: { runtime: { sendMessage: (m: unknown) => Promise<unknown> } } }).chrome;
      return c.runtime.sendMessage({
        type: "ENABLE_PROXY",
        payload: {
          host: "127.0.0.1",
          port: 8080,
          username: "e2e-user",
          password: "e2e-password",
        },
      });
    });
    expect(enableRes).toEqual({ ok: true });

    // Confirm state is present before suspension
    await assertStatePersistence(initialWorker, "proxyConfig", {
      host: "127.0.0.1",
      port: 8080,
    });

    // Stamp an ephemeral in-memory global on the worker to prove genuine V8 termination
    await initialWorker.evaluate(() => {
      (globalThis as unknown as Record<string, unknown>).__e2e_ephemeral_marker =
        "alive-before-kill";
    });
    const markerBeforeKill = await initialWorker.evaluate(
      () =>
        (globalThis as unknown as Record<string, unknown>).__e2e_ephemeral_marker
    );
    expect(markerBeforeKill).toBe("alive-before-kill");

    // 3. Forcibly terminate the background service worker and wait deterministically for unload
    await simulateSuspension(initialWorker, {
      browser: browserLike,
      timeoutMs: 10_000,
    });

    // 4. Trigger a wake-up event from the popup via assertWakeUpResponse and attach to the restarted worker
    const [restartedWorker]: [ServiceWorkerLike, unknown] = await Promise.all([
      waitForWorkerRestart(browserLike, {
        extensionId,
        timeoutMs: 15_000,
      }),
      assertWakeUpResponse(
        popupPage as unknown as PageLike,
        { type: "GET_CURRENT_PROXY_CONFIG", payload: {} },
        {
          host: "127.0.0.1",
          port: "8080",
          pacUrl: "",
          username: "e2e-user",
          password: "e2e-password",
        }
      ),
    ]);

    // 5a. Proof of real cold restart: un-persisted in-memory global MUST be wiped
    const markerAfterRestart = await restartedWorker.evaluate(
      () =>
        (globalThis as unknown as Record<string, unknown>).__e2e_ephemeral_marker
    );
    expect(markerAfterRestart).toBeUndefined();

    // 5b. Proof of persistence: storage survived cold restart
    await assertStatePersistence(restartedWorker, "proxyConfig", {
      host: "127.0.0.1",
      port: 8080,
    });
    await assertStatePersistence(restartedWorker, "proxyCredentials", {
      username: "e2e-user",
      password: "e2e-password",
    });

    // 6. Second suspension cycle: update state on restarted worker, kill again, verify updated state survives
    const updateRes = await popupPage.evaluate(async () => {
      const c = (globalThis as unknown as { chrome: { runtime: { sendMessage: (m: unknown) => Promise<unknown> } } }).chrome;
      return c.runtime.sendMessage({
        type: "ENABLE_PROXY",
        payload: {
          host: "10.0.0.2",
          port: 9090,
          username: "e2e-user-2",
          password: "e2e-password-2",
        },
      });
    });
    expect(updateRes).toEqual({ ok: true });

    await restartedWorker.evaluate(() => {
      (globalThis as unknown as Record<string, unknown>).__e2e_ephemeral_marker_2 =
        "alive-before-second-kill";
    });

    await simulateSuspension(restartedWorker, {
      browser: browserLike,
      timeoutMs: 10_000,
    });

    const [thirdWorker, secondHydratedState]: [ServiceWorkerLike, unknown] =
      await Promise.all([
        waitForWorkerRestart(browserLike, {
          extensionId,
          timeoutMs: 15_000,
        }),
        popupPage.evaluate(async () => {
          const c = (
            globalThis as unknown as {
              chrome: {
                runtime: { sendMessage: (m: unknown) => Promise<unknown> };
              };
            }
          ).chrome;
          return c.runtime.sendMessage({
            type: "GET_CURRENT_PROXY_CONFIG",
            payload: {},
          });
        }),
      ]);

    const secondMarkerAfterRestart = await thirdWorker.evaluate(
      () =>
        (globalThis as unknown as Record<string, unknown>).__e2e_ephemeral_marker_2
    );
    expect(secondMarkerAfterRestart).toBeUndefined();

    await assertStatePersistence(thirdWorker, "proxyConfig", {
      host: "10.0.0.2",
      port: 9090,
    });
    expect(secondHydratedState).toEqual({
      host: "10.0.0.2",
      port: "9090",
      pacUrl: "",
      username: "e2e-user-2",
      password: "e2e-password-2",
    });

    // Clean up proxy setting before closing browser
    await popupPage.evaluate(async () => {
      const c = (globalThis as unknown as { chrome: { runtime: { sendMessage: (m: unknown) => Promise<unknown> } } }).chrome;
      return c.runtime.sendMessage({ type: "DISABLE_PROXY", payload: {} });
    });

    await popupPage.close();
    expect(pageErrors).toEqual([]);
  }, 30_000);
});
