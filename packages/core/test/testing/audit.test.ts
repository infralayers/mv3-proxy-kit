import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import {
  auditServiceWorkerSource,
  auditServiceWorkerFile,
} from "../../src/testing/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLE_BG_PATH = path.resolve(
  __dirname,
  "../../../example-extension/src/background.ts"
);

describe("@infralayers/mv3-proxy-kit/testing — MV3 static anti-pattern analyzer", () => {
  it("passes cleanly for safe MV3 service worker patterns", () => {
    const safeSource = `
      import { createPersistedState, registerProxyAuth } from "@infralayers/mv3-proxy-kit";

      const creds = createPersistedState<{ username: string; password: string }>("creds");
      registerProxyAuth(async () => creds.get());

      chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        let localCounter = 0;
        localCounter += 1;
        sendResponse({ ok: true, count: localCounter });
        return true;
      });
    `;

    const result = auditServiceWorkerSource(safeSource, "background.ts");
    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
  });

  it("flags top-level mutable let and var globals as unpersisted-global errors", () => {
    const badSource = `
      let activeToken: string | null = null;
      var requestCount = 0;
      const safeConstant = "ok";
    `;

    const result = auditServiceWorkerSource(badSource, "background.ts");
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(2);
    expect(result.errors.map((f) => f.rule)).toEqual([
      "unpersisted-global",
      "unpersisted-global",
    ]);
    expect(result.errors[0].line).toBe(2);
    expect(result.errors[1].line).toBe(3);
  });

  it("ignores let/var inside comments, strings, and local function scopes", () => {
    const source = `
      // let commentedOut = 1;
      /* var alsoCommented = 2; */
      const msg = "let fake = 3;";
      async function handleWork() {
        let localOnly = 1;
        var alsoLocal = 2;
        return localOnly + alsoLocal;
      }
    `;

    const result = auditServiceWorkerSource(source);
    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
  });

  it("flags chrome.*.addListener and browser.*.addListener inside async functions", () => {
    const badSource = `
      async function init() {
        const cfg = await chrome.storage.local.get("cfg");
        chrome.runtime.onMessage.addListener(() => {});
        browser.webRequest.onAuthRequired.addListener(() => ({}), { urls: ["<all_urls>"] }, ["blocking"]);
      }
      init();
    `;

    const result = auditServiceWorkerSource(badSource);
    expect(result.ok).toBe(false);
    const deferred = result.errors.filter((f) => f.rule === "deferred-listener");
    expect(deferred).toHaveLength(2);
    expect(deferred[0].line).toBe(4);
    expect(deferred[1].line).toBe(5);
  });

  it("flags listeners registered inside .then() or setTimeout callbacks", () => {
    const badSource = `
      chrome.storage.session.get("k").then(() => {
        chrome.runtime.onMessage.addListener(() => {});
      });

      setTimeout(() => {
        chrome.alarms.onAlarm.addListener(() => {});
      }, 100);
    `;

    const result = auditServiceWorkerSource(badSource);
    expect(result.ok).toBe(false);
    const deferred = result.errors.filter((f) => f.rule === "deferred-listener");
    expect(deferred).toHaveLength(2);
  });

  it("warns on setTimeout and setInterval usage in MV3 service workers", () => {
    const timerSource = `
      function scheduleRefresh() {
        setTimeout(() => {}, 5000);
        setInterval(() => {}, 60000);
      }
    `;

    const result = auditServiceWorkerSource(timerSource);
    expect(result.ok).toBe(true); // warnings do not fail ok unless errors exist
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings.map((f) => f.rule)).toEqual([
      "ephemeral-timer",
      "ephemeral-timer",
    ]);
  });

  it("flags listeners registered after a module top-level await", () => {
    const badSource = `
      const cfg = await chrome.storage.local.get("cfg");
      chrome.runtime.onMessage.addListener(() => {});
      registerProxyAuth(async () => cfg as any);
    `;

    const result = auditServiceWorkerSource(badSource, "background.ts");
    expect(result.ok).toBe(false);
    const deferred = result.errors.filter((f) => f.rule === "deferred-listener");
    expect(deferred).toHaveLength(2);
    expect(deferred[0].line).toBe(3);
    expect(deferred[0].message).toMatch(/top-level "await"/i);
    expect(deferred[1].line).toBe(4);
  });

  it("flags braceless arrow callbacks in .then() and setTimeout()", () => {
    const badSource = `
      chrome.storage.session.get("k").then(() => chrome.runtime.onMessage.addListener(() => {}));
      setTimeout(() => chrome.alarms.onAlarm.addListener(() => {}), 50);
    `;

    const result = auditServiceWorkerSource(badSource);
    expect(result.ok).toBe(false);
    const deferred = result.errors.filter((f) => f.rule === "deferred-listener");
    expect(deferred).toHaveLength(2);
  });

  it("handles regex literals with quotes/braces and flags destructured top-level let/var", () => {
    const source = `
      const quoteRegex = /['"{}]/g;
      const url = \`https://\${host}:\${port}/\`;
      let { activeHost, activePort } = defaults;
    `;

    const result = auditServiceWorkerSource(source);
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].rule).toBe("unpersisted-global");
    expect(result.errors[0].line).toBe(4);
  });

  it("does not flag top-level for-loop counters as unpersisted-global", () => {
    const source = `
      const urls = ["https://a.example", "https://b.example"];
      for (let i = 0; i < urls.length; i += 1) {
        console.log(urls[i]);
      }
      for (let url of urls) {
        console.log(url);
      }
    `;

    const result = auditServiceWorkerSource(source, "background.ts");
    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("warns on self.setTimeout and globalThis.setInterval while ignoring unrelated object methods", () => {
    const source = `
      function scheduleWork(customTimer: { setTimeout: (fn: () => void, ms: number) => void }) {
        self.setTimeout(() => {}, 1000);
        globalThis.setInterval(() => {}, 5000);
        customTimer.setTimeout(() => {}, 1000);
      }
    `;

    const result = auditServiceWorkerSource(source, "background.ts");
    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings.map((f) => f.rule)).toEqual([
      "ephemeral-timer",
      "ephemeral-timer",
    ]);
    expect(result.warnings[0].line).toBe(3);
    expect(result.warnings[1].line).toBe(4);
  });

  it("flags deferred listeners inside TypeScript arrow functions with explicit return types", () => {
    const source = `
      const init = async (): Promise<void> => {
        chrome.runtime.onMessage.addListener(() => {});
      };
      chrome.storage.session.get("k").then((): void => {
        chrome.alarms.onAlarm.addListener(() => {});
      });
      chrome.storage.session.get("k").then((): void => chrome.tabs.onUpdated.addListener(() => {}));
      init();
    `;

    const result = auditServiceWorkerSource(source, "background.ts");
    expect(result.ok).toBe(false);
    const deferred = result.errors.filter((f) => f.rule === "deferred-listener");
    expect(deferred).toHaveLength(3);
    expect(deferred.map((f) => f.line)).toEqual([3, 6, 8]);
  });

  it("catches parenthesized top-level await while ignoring await inside braceless async arrows", () => {
    const safeBracelessSource = `
      const getCfg = async () => await chrome.storage.local.get("cfg");
      registerProxyAuth(async () => await getCfg());
      chrome.runtime.onMessage.addListener(() => {});
    `;
    const safeResult = auditServiceWorkerSource(safeBracelessSource, "background.ts");
    expect(safeResult.findings).toEqual([]);
    expect(safeResult.ok).toBe(true);

    const badParenthesizedAwait = `
      const cfg = (await chrome.storage.local.get("cfg")).cfg;
      chrome.runtime.onMessage.addListener(() => {});
    `;
    const badResult = auditServiceWorkerSource(badParenthesizedAwait, "background.ts");
    expect(badResult.ok).toBe(false);
    expect(badResult.errors).toHaveLength(1);
    expect(badResult.errors[0].rule).toBe("deferred-listener");
    expect(badResult.errors[0].line).toBe(3);
  });

  it("runs cleanly against packages/example-extension/src/background.ts with zero false positives", async () => {
    const result = await auditServiceWorkerFile(EXAMPLE_BG_PATH);
    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });
});
