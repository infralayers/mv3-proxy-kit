[![CI](https://github.com/infralayers/mv3-proxy-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/infralayers/mv3-proxy-kit/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@infralayers/mv3-proxy-kit.svg)](https://www.npmjs.com/package/@infralayers/mv3-proxy-kit)
[![Docs](https://img.shields.io/badge/Docs-infralayers.net-246cae.svg)](https://infralayers.net/products/mv3-proxy-kit/docs/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/infralayers/mv3-proxy-kit/blob/main/LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6.svg)](https://www.typescriptlang.org/)

# @infralayers/mv3-proxy-kit

**Zero-dependency TypeScript toolkit for Chrome & Firefox Manifest V3 extensions — combining cross-browser proxy routing & auth (`/proxy`) with a turnkey MV3 service worker suspension test harness & static anti-pattern CI gate (`/testing`).**

Building reliable MV3 extensions hits two walls that standard polyfills and build frameworks don't solve:

1. **Chrome vs. Firefox Proxy Divergence:** Chrome requires `webRequestAuthProvider` + `asyncBlocking` callbacks and `fixed_servers`, while Firefox requires `webRequestBlocking` + Promise returns, manual `socksVersion` / `passthrough` schemas, and ignores `pacScript.data`.
2. **Silent 30-Second Service Worker Suspension Bugs:** Chrome terminates idle MV3 service workers after ~30 seconds — wiping top-level `let`/`var` state, dropping deferred `addListener()` wake-ups, and cancelling `setTimeout`/`setInterval` timers. Standard unit tests miss all three because the worker stays alive during dev.

`@infralayers/mv3-proxy-kit` solves both with **5 tree-shakeable, zero-dependency subpaths** — so proxy/VPN extensions get cross-browser routing & auth, and **any MV3 extension** can import `/testing`, `/state`, or `/messaging` with zero proxy code bundled.

- **Full Developer Guide:** [infralayers.net/products/mv3-proxy-kit/docs](https://infralayers.net/products/mv3-proxy-kit/docs/)
- **Reference Chrome & Firefox Extension:** [packages/example-extension](https://github.com/infralayers/mv3-proxy-kit/tree/main/packages/example-extension)

---

## Why `@infralayers/mv3-proxy-kit`?

| Problem | With `webextension-polyfill` / Raw Puppeteer | With `@infralayers/mv3-proxy-kit` |
| :--- | :--- | :--- |
| **Chrome vs. Firefox `onAuthRequired`** | Hand-roll `asyncBlocking` callback vs. `blocking` Promise branches | Single typed `registerProxyAuth()` call (`/proxy`) |
| **HTTP / SOCKS4 / SOCKS5 / PAC URL** | Maintain separate `fixed_servers` vs. `manual` (`socksVersion`, `passthrough`) schemas | Unified `setProxyConfig()` & `ProxyManager` (`/proxy`) |
| **Testing 30s SW Suspension** | Wait 30s manually or write custom CDP teardown + target-unload polling | Deterministic `simulateSuspension()` + wake-up & alarm assertions (`/testing`) |
| **Catching MV3 Anti-Patterns in CI** | Discover wiped globals & deferred listeners only in production | Fast zero-dep `auditServiceWorkerFile()` CI gate (`/testing`) |
| **Cold-Restart State Hydration** | Race conditions between `storage.get()` and newer `set()` calls | Lazy auto-hydrating `createPersistedState()` with race protection (`/state`) |

---

## Installation

```bash
npm install @infralayers/mv3-proxy-kit
```

### Modular Subpath Imports (For Any MV3 Extension)

Import only what you need — non-proxy extensions bundle **zero proxy code** and need **zero proxy permissions**:

```ts
import { simulateSuspension, waitForWorkerRestart, assertStatePersistence, auditServiceWorkerFile } from "@infralayers/mv3-proxy-kit/testing";
import { createPersistedState } from "@infralayers/mv3-proxy-kit/state";
import { createChannel } from "@infralayers/mv3-proxy-kit/messaging";
import { setProxyConfig, registerProxyAuth } from "@infralayers/mv3-proxy-kit/proxy";
```

---

## Test MV3 Service Worker Suspension & Audit in CI (`/testing`)

Usable in **any** MV3 extension with **zero runtime dependencies** (structural Puppeteer-compatible types only). Catches all 3 MV3 suspension failure modes:

- **`unpersisted-global` (error):** top-level mutable `let`/`var` variables wiped when Chrome suspends the worker.
- **`deferred-listener` (error):** `chrome.*.addListener` / `browser.*.addListener` / `registerProxyAuth` inside `async` functions, `.then()` / timer callbacks, or after top-level `await`.
- **`ephemeral-timer` (warning):** `setTimeout` / `setInterval` (including `self.*` and `globalThis.*`) cancelled on idle termination.

### 1. Static Anti-Pattern CI Gate (No Browser Required)

```ts
import { auditServiceWorkerFile } from "@infralayers/mv3-proxy-kit/testing";

async function runAuditGate() {
  const report = await auditServiceWorkerFile("src/background.ts");
  if (!report.ok) {
    const details = report.errors
      .map((e) => `L${e.line}:${e.column} [${e.rule}] ${e.message}`)
      .join("\n");
    throw new Error(`MV3 service worker audit failed:\n${details}`);
  }
}
```

### 2. Real Chrome Suspension E2E Harness (`Puppeteer / CDP`)

```ts
import {
  simulateSuspension,
  waitForWorkerRestart,
  assertStatePersistence,
  assertWakeUpResponse,
  assertAlarmPersisted,
  type BrowserLike,
  type ServiceWorkerLike,
  type PageLike,
} from "@infralayers/mv3-proxy-kit/testing";

async function verifySuspensionSurvival(
  browser: BrowserLike,
  worker: ServiceWorkerLike,
  popupPage: PageLike,
  extensionId: string
) {
  // 1. Terminate the active MV3 service worker via CDP and wait for target unload
  await simulateSuspension(worker, { browser, timeoutMs: 10_000 });

  // 2. Wake the worker from an extension page and attach to the fresh instance
  const [restartedWorker] = await Promise.all([
    waitForWorkerRestart(browser, { extensionId, timeoutMs: 15_000 }),
    assertWakeUpResponse(popupPage, { type: "PING" }, { ok: true }),
  ]);

  // 3. Verify persisted state (checks storage.session first, then storage.local)
  await assertStatePersistence(restartedWorker, "proxySettings", {
    host: "127.0.0.1",
    port: 8080,
  });

  // 4. Verify scheduled chrome.alarms survived suspension
  await assertAlarmPersisted(restartedWorker, "refresh-session");
}
```

---

## Quick Start: Cross-Browser MV3 Proxy & Auth (`/proxy` + `/state`)

```ts
import {
  registerProxyAuth,
  createPersistedState,
  setProxyConfig,
  clearProxyConfig,
} from "@infralayers/mv3-proxy-kit";

// Register synchronously at the top level of your MV3 service worker (no top-level await)
const credentials = createPersistedState<{ username: string; password: string }>("proxyCreds");
registerProxyAuth(async () => credentials.get());

// Invoke from your popup/message handler or auth flow
async function enableProxy(host: string, port: number, username: string, password: string) {
  await credentials.set({ username, password });
  await setProxyConfig({
    mode: "fixed_servers",
    rules: { singleProxy: { host, port, scheme: "http" }, bypassList: ["localhost"] },
  });
  // Or use a PAC URL: await setProxyConfig({ mode: "pac_url", url: pacUrl });
}

async function disableProxy() {
  await clearProxyConfig();
}
```

---

## Core Modules

| Export | Subpath | Description |
| :--- | :--- | :--- |
| **`simulateSuspension` / `waitForWorkerRestart` / `assertStatePersistence` / `assertWakeUpResponse` / `assertAlarmPersisted` / `auditServiceWorkerFile` / `auditServiceWorkerSource`** | `/testing` | Zero-dependency Puppeteer/CDP suspension test harness & static MV3 anti-pattern analyzer for **any** MV3 extension. |
| **`setProxyConfig` / `clearProxyConfig` / `getProxyConfig` / `ProxyManager`** | `/proxy` | Cross-browser proxy routing (`fixed_servers`, `pac_url`, `direct`) supporting HTTP, HTTPS, SOCKS4, SOCKS5, and bypass lists. |
| **`registerProxyAuth`** | `/proxy` | Per-request `webRequest.onAuthRequired` handler bridging Chrome (`webRequestAuthProvider` + `asyncBlocking`) and Firefox (`webRequestBlocking` + Promise return). |
| **`createPersistedState`** | `/state` | Suspension-safe state wrapper over `chrome.storage.session` (with `local` fallback) featuring lazy auto-hydration, deduplicated reads, and write-wins race protection. |
| **`createChannel`** | `/messaging` | Lightweight, typed messaging channel for background ↔ popup ↔ content-script communication. |
| **`getBrowserAPI`** | `.` | Cross-browser WebExtension API resolver (`chrome` / `browser`) with strict Firefox detection and mock injection for Node.js unit tests. |

---

## Cross-Browser Support (Chrome vs. Firefox MV3)

| Feature | Chrome MV3 | Firefox MV3 |
| :--- | :--- | :--- |
| **Proxy Auth (`registerProxyAuth`)** | `webRequestAuthProvider` + `asyncBlocking` callback | `webRequestBlocking` + `blocking` Promise return |
| **Declarative Proxy (`fixed_servers`)** | `mode: "fixed_servers"` (`singleProxy` + `bypassList`) | `proxyType: "manual"` (`http`/`ssl` or `socks` + `socksVersion` + `passthrough`) |
| **PAC URL (`pac_url`)** | `mode: "pac_script"` (`pacScript.url`) | `proxyType: "autoConfig"` (`autoConfigUrl`) |
| **Direct (`direct` / `clearProxyConfig`)** | `mode: "direct"` | `proxyType: "none"` |
| **Persisted State (`createPersistedState`)** | `chrome.storage.session` | `browser.storage.session` (fallback to `local`) |
| **Suspension Testing & Audit (`/testing`)** | Puppeteer / CDP harness + static source analyzer | Static source analyzer + storage/alarm checks |

See the [full Developer Guide](https://infralayers.net/products/mv3-proxy-kit/docs/) for manifest permissions, Chrome/Firefox quirks, and complete API documentation.

---

## Monorepo Packages

- [packages/core](https://github.com/infralayers/mv3-proxy-kit/tree/main/packages/core) — `@infralayers/mv3-proxy-kit` (published to npm)
- [packages/example-extension](https://github.com/infralayers/mv3-proxy-kit/tree/main/packages/example-extension) — Working Chrome + Firefox reference extension (private, not published to npm)

---

## Development

```bash
npm install
npm run typecheck
npm test
npm run test:e2e
npm run build --workspace=packages/core
npm run build --workspace=packages/example-extension
```

See [CONTRIBUTING.md](https://github.com/infralayers/mv3-proxy-kit/blob/main/CONTRIBUTING.md) for guidelines on local browser testing and pull requests.

---

## License

MIT © [InfraLayers](https://infralayers.net)
