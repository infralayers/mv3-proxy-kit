export type AuditRule =
  | "unpersisted-global"
  | "deferred-listener"
  | "ephemeral-timer";

export type AuditSeverity = "error" | "warning";

export interface AuditFinding {
  rule: AuditRule;
  severity: AuditSeverity;
  line: number;
  column: number;
  message: string;
  suggestion: string;
  filePath?: string;
}

export interface AuditResult {
  /** `true` when there are zero `error`-severity findings (warnings alone do not fail `ok`). */
  ok: boolean;
  findings: AuditFinding[];
  errors: AuditFinding[];
  warnings: AuditFinding[];
}

function canStartRegex(cleanSoFar: string[]): boolean {
  for (let j = cleanSoFar.length - 1; j >= 0; j -= 1) {
    const c = cleanSoFar[j];
    if (c === " " || c === "\t" || c === "\n" || c === "\r") continue;
    // After an expression-ending token (identifier/number/)/]), `/` is division, not regex
    if (/[A-Za-z0-9_$)\]]/.test(c)) {
      // Check if the preceding token is a keyword like `return`, `throw`, `case`, `in`, `of`, `typeof`, `void`
      let k = j;
      while (k >= 0 && /[A-Za-z0-9_$]/.test(cleanSoFar[k])) k -= 1;
      const word = cleanSoFar.slice(k + 1, j + 1).join("");
      return /^(?:return|throw|case|in|of|typeof|void|delete|await|yield)$/.test(
        word
      );
    }
    return true;
  }
  return true;
}

/**
 * Replaces comments, string/template literals, and regex literals with spaces while
 * keeping every newline intact so 1-based line and column offsets remain exact.
 */
function stripCommentsStringsAndRegex(source: string): string {
  const out: string[] = [];
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    // Single-line comment
    if (ch === "/" && next === "/") {
      out.push(" ", " ");
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
      continue;
    }

    // Multi-line comment
    if (ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (
        i < source.length &&
        !(source[i] === "*" && source[i + 1] === "/")
      ) {
        out.push(source[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      if (i < source.length) {
        out.push(" ", " ");
        i += 2;
      }
      continue;
    }

    // Regex literal (avoid eating quotes/braces inside /.../)
    if (ch === "/" && next !== "/" && next !== "*" && canStartRegex(out)) {
      out.push(" ");
      i += 1;
      let inCharClass = false;
      while (i < source.length && source[i] !== "\n") {
        const rc = source[i];
        if (rc === "\\" && i + 1 < source.length && source[i + 1] !== "\n") {
          out.push(" ", " ");
          i += 2;
          continue;
        }
        if (rc === "[") inCharClass = true;
        else if (rc === "]") inCharClass = false;
        else if (rc === "/" && !inCharClass) {
          out.push(" ");
          i += 1;
          while (i < source.length && /[a-z]/i.test(source[i])) {
            out.push(" ");
            i += 1;
          }
          break;
        }
        out.push(" ");
        i += 1;
      }
      continue;
    }

    // String or template literal
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out.push(" ");
      i += 1;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === "\\" && i + 1 < source.length) {
          out.push(" ", source[i + 1] === "\n" ? "\n" : " ");
          i += 2;
          continue;
        }
        out.push(source[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      if (i < source.length) {
        out.push(" ");
        i += 1;
      }
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join("");
}

function indexToLineCol(
  source: string,
  index: number
): { line: number; column: number } {
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < index; i += 1) {
    if (source[i] === "\n") {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, column: index - lastNewline };
}

interface ScopeFrame {
  braceDepth: number;
  deferred: boolean;
}

/**
 * Statically audits a Manifest V3 service worker source string for common suspension
 * anti-patterns:
 * - `unpersisted-global` (error): Top-level mutable `let`/`var` variables (including destructuring) that are wiped on worker suspension.
 * - `deferred-listener` (error): `chrome.*.addListener` / `browser.*.addListener` / `registerProxyAuth` registered inside `async` functions, `.then()` / timer callbacks (block or braceless arrow), or after a module top-level `await`.
 * - `ephemeral-timer` (warning): `setTimeout` / `setInterval` calls that are lost when Chrome suspends an idle worker.
 */
export function auditServiceWorkerSource(
  source: string,
  filePath?: string
): AuditResult {
  const clean = stripCommentsStringsAndRegex(source);
  const findings: AuditFinding[] = [];

  // Precompute brace depth, parenthesis depth, and deferred-scope status at every character offset
  const braceDepthAt = new Int32Array(clean.length);
  const parenDepthAt = new Int32Array(clean.length);
  const inDeferredScopeAt = new Uint8Array(clean.length);
  const scopeStack: ScopeFrame[] = [];
  let braceDepth = 0;
  let parenDepth = 0;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === "{") {
      const lookbackStart = Math.max(0, i - 160);
      const preamble = clean.slice(lookbackStart, i);
      const isDeferredBlock =
        /\basync\s+(?:function\b[^{;]*|\([^)]*\)(?:\s*:\s*[^=;]+?)?\s*=>|[A-Za-z_$][\w$]*\s*=>)\s*$/.test(
          preamble
        ) ||
        /(?:\.then|\bsetTimeout|\bsetInterval)\s*\(\s*(?:async\s*)?(?:function\b[^{;]*|\([^)]*\)(?:\s*:\s*[^=;]+?)?\s*=>|[A-Za-z_$][\w$]*\s*=>)\s*$/.test(
          preamble
        );

      braceDepth += 1;
      const parentDeferred =
        scopeStack.length > 0 && scopeStack[scopeStack.length - 1].deferred;
      scopeStack.push({
        braceDepth,
        deferred: parentDeferred || isDeferredBlock,
      });
    } else if (ch === "}") {
      if (
        scopeStack.length > 0 &&
        scopeStack[scopeStack.length - 1].braceDepth === braceDepth
      ) {
        scopeStack.pop();
      }
      braceDepth = Math.max(0, braceDepth - 1);
    }

    braceDepthAt[i] = braceDepth;
    parenDepthAt[i] = parenDepth;
    inDeferredScopeAt[i] =
      scopeStack.length > 0 && scopeStack[scopeStack.length - 1].deferred
        ? 1
        : 0;
  }

  // Locate the earliest top-level `await` (if any) at braceDepth === 0,
  // excluding `await` inside braceless `async () => await ...` arrows
  let firstTopLevelAwaitIndex = Number.POSITIVE_INFINITY;
  const awaitRe = /\bawait\b/g;
  let awaitMatch: RegExpExecArray | null;
  while ((awaitMatch = awaitRe.exec(clean)) !== null) {
    const idx = awaitMatch.index;
    const prevChar = idx > 0 ? clean[idx - 1] : "";
    if (prevChar === ".") continue;
    if (braceDepthAt[idx] === 0) {
      const awaitPreamble = clean.slice(Math.max(0, idx - 160), idx);
      const inBracelessAsyncArrow =
        /\basync\s+(?:\([^)]*\)(?:\s*:\s*[^=;]+?)?|[A-Za-z_$][\w$]*)\s*=>[^;{}]*$/.test(
          awaitPreamble
        );
      if (!inBracelessAsyncArrow) {
        firstTopLevelAwaitIndex = idx;
        break;
      }
    }
  }

  // 1. Check top-level mutable `let` / `var` globals (plain or destructured)
  const globalVarRe =
    /\b(let|var)\s+([A-Za-z_$][\w$]*|\{[^}]*\}|\[[^\]]*\])/g;
  let match: RegExpExecArray | null;
  while ((match = globalVarRe.exec(clean)) !== null) {
    const idx = match.index;
    const prevChar = idx > 0 ? clean[idx - 1] : "";
    if (prevChar === ".") continue;

    if (braceDepthAt[idx] === 0 && parenDepthAt[idx] === 0) {
      const { line, column } = indexToLineCol(clean, idx);
      const binding = match[2].replace(/\s+/g, " ").trim();
      const suggestedKey = /^[A-Za-z_$][\w$]*$/.test(binding)
        ? binding
        : "stateKey";
      findings.push({
        rule: "unpersisted-global",
        severity: "error",
        line,
        column,
        filePath,
        message: `Top-level mutable "${match[1]} ${binding}" will be wiped when Chrome suspends the MV3 service worker.`,
        suggestion: `Replace "${match[1]} ${binding}" with createPersistedState("${suggestedKey}") from "@infralayers/mv3-proxy-kit/state".`,
      });
    }
  }

  // 2. Check deferred event listener registrations
  const listenerRe =
    /(?:\b(?:chrome|browser)(?:\.[A-Za-z_$][\w$]*){2,}\.addListener|\bregisterProxyAuth)\s*\(/g;
  while ((match = listenerRe.exec(clean)) !== null) {
    const idx = match.index;
    const prevChar = idx > 0 ? clean[idx - 1] : "";
    if (prevChar === ".") continue;

    const listenerName = match[0].replace(/\s*\($/, "");
    const lookbackStart = Math.max(0, idx - 160);
    const immediatePreamble = clean.slice(lookbackStart, idx);

    // Check braceless arrow callback: `.then(() => chrome.*.addListener(...))` or `setTimeout(() => chrome.*.addListener(...))`
    const inBracelessDeferredArrow =
      /(?:\.then|\bsetTimeout|\bsetInterval)\s*\(\s*(?:async\s*)?(?:\([^)]*\)(?:\s*:\s*[^=;]+?)?|[A-Za-z_$][\w$]*)\s*=>\s*$/.test(
        immediatePreamble
      );

    // Check listener registered after a top-level `await`
    const afterTopLevelAwait =
      braceDepthAt[idx] === 0 && idx > firstTopLevelAwaitIndex;

    if (
      inDeferredScopeAt[idx] === 1 ||
      inBracelessDeferredArrow ||
      afterTopLevelAwait
    ) {
      const { line, column } = indexToLineCol(clean, idx);
      findings.push({
        rule: "deferred-listener",
        severity: "error",
        line,
        column,
        filePath,
        message: afterTopLevelAwait
          ? `Event listener "${listenerName}" is registered after a top-level "await" (runs in a microtask and is rejected by Chrome MV3 service workers).`
          : `Event listener "${listenerName}" is registered inside an async or deferred callback and will miss wake-up events after suspension.`,
        suggestion:
          "Move listener registration to the synchronous top level of your service worker entry file before any async work.",
      });
    }
  }

  // 3. Warn on setTimeout / setInterval (including self.* and globalThis.*) in MV3 service workers
  const timerRe =
    /\b(?:(?:self|globalThis)\s*\.\s*)?(setTimeout|setInterval)\s*\(/g;
  while ((match = timerRe.exec(clean)) !== null) {
    const idx = match.index;
    const prevChar = idx > 0 ? clean[idx - 1] : "";
    if (prevChar === ".") continue;

    const { line, column } = indexToLineCol(clean, idx);
    findings.push({
      rule: "ephemeral-timer",
      severity: "warning",
      line,
      column,
      filePath,
      message: `"${match[1]}()" timers are cancelled when Chrome terminates an idle MV3 service worker.`,
      suggestion:
        "Use chrome.alarms.create() with a top-level chrome.alarms.onAlarm listener for tasks that must survive suspension.",
    });
  }

  findings.sort((a, b) => a.line - b.line || a.column - b.column);
  const errors = findings.filter((f) => f.severity === "error");
  const warnings = findings.filter((f) => f.severity === "warning");

  return {
    ok: errors.length === 0,
    findings,
    errors,
    warnings,
  };
}

/**
 * Reads an MV3 service worker file from disk and runs `auditServiceWorkerSource`.
 */
export async function auditServiceWorkerFile(
  filePath: string
): Promise<AuditResult> {
  const fsModuleId = ["node", "fs/promises"].join(":");
  const fsPromises = (await import(fsModuleId)) as {
    readFile: (path: string, encoding: string) => Promise<string>;
  };
  const source = await fsPromises.readFile(filePath, "utf8");
  return auditServiceWorkerSource(source, filePath);
}
