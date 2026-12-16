// Black-box HTTP checks from a JSON spec. No third-party dependencies.
//
//   node scripts/functional-check.mjs scripts/functional-check.example.json
//   AGENT_IM_BASE_URL=http://127.0.0.1:8790 AGENT_IM_TOKEN=... \
//     node scripts/functional-check.mjs checks.json
//   node scripts/functional-check.mjs checks.json --dry-run
//
// Spec: [{ name, method, path, body?, expectStatus?, contains? }].
// Tokens, request bodies, and response bodies are never printed.

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_BASE_URL = "http://127.0.0.1:8790";
export const DEFAULT_TIMEOUT_MS = 10_000;

const DEFAULT_EXPECT_STATUS = 200;
const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const MAX_TIMEOUT_MS = 2_147_483_647;

const USAGE = `Usage: node scripts/functional-check.mjs <spec.json> [options]

Options:
  --base-url <url>      Target origin (default: AGENT_IM_BASE_URL or ${DEFAULT_BASE_URL})
  --token-env <name>    Read the Bearer token from this environment variable
  --token <value>       Bearer token directly (prefer --token-env; shell history leaks it)
  --timeout-ms <ms>     Per-request timeout (default: ${DEFAULT_TIMEOUT_MS})
  --dry-run             Validate the spec and exit without sending requests
  -h, --help            Show this help

Without --token-env, AGENT_IM_TOKEN is used when set.`;

export class SpecError extends Error {
  constructor(message) {
    super(message);
    this.name = "SpecError";
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertJsonSerializable(value, label) {
  try {
    if (JSON.stringify(value) === undefined) {
      throw new Error("value is not representable as JSON");
    }
  } catch (err) {
    throw new SpecError(`${label} must be JSON-serializable: ${err.message}`);
  }
}

function normalizeTimeout(value) {
  const timeoutMs = typeof value === "string" && value.trim() ? Number(value) : value;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`timeout must be an integer between 1 and ${MAX_TIMEOUT_MS} ms`);
  }
  return timeoutMs;
}

function normalizeBaseUrl(value) {
  let url;
  try {
    url = new URL(String(value ?? "").trim());
  } catch {
    throw new Error("invalid base URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("base URL must use http or https");
  }
  if (url.username || url.password) {
    throw new Error("base URL must not contain credentials");
  }
  return url.href.replace(/\/+$/, "");
}

export function validateSpec(spec) {
  if (!Array.isArray(spec)) throw new SpecError("spec must be a JSON array of checks");
  if (spec.length === 0) throw new SpecError("spec must contain at least one check");

  return spec.map((item, index) => {
    const where = `spec[${index}]`;
    if (!isObject(item)) throw new SpecError(`${where} must be an object`);

    if (typeof item.name !== "string" || !item.name.trim()) {
      throw new SpecError(`${where}.name must be a non-empty string`);
    }
    if (typeof item.method !== "string" || !item.method.trim()) {
      throw new SpecError(`${where}.method must be a non-empty string`);
    }
    const method = item.method.toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      throw new SpecError(`${where}.method must be one of ${[...ALLOWED_METHODS].join(", ")}`);
    }
    if (
      typeof item.path !== "string" ||
      !item.path.startsWith("/") ||
      item.path.startsWith("//") ||
      /[\r\n]/.test(item.path)
    ) {
      throw new SpecError(`${where}.path must be an absolute path beginning with "/"`);
    }
    if (item.body !== undefined) {
      if (method === "GET" || method === "HEAD") {
        throw new SpecError(`${where}.body is not allowed with ${method}`);
      }
      assertJsonSerializable(item.body, `${where}.body`);
    }
    if (
      item.expectStatus !== undefined &&
      (!Number.isInteger(item.expectStatus) || item.expectStatus < 100 || item.expectStatus > 599)
    ) {
      throw new SpecError(`${where}.expectStatus must be an integer between 100 and 599`);
    }
    if (item.contains !== undefined && typeof item.contains !== "string") {
      throw new SpecError(`${where}.contains must be a string`);
    }

    return {
      name: item.name.trim(),
      method,
      path: item.path,
      ...(item.body !== undefined ? { body: item.body } : {}),
      expectStatus: item.expectStatus ?? DEFAULT_EXPECT_STATUS,
      ...(item.contains !== undefined ? { contains: item.contains } : {}),
    };
  });
}

function isTimeoutError(err) {
  return err?.name === "TimeoutError" || err?.name === "AbortError";
}

function redact(value, token) {
  const text = String(value ?? "");
  return token ? text.split(String(token)).join("[redacted]") : text;
}

async function runStep(step, { baseUrl, token, timeoutMs, fetchImpl }) {
  const startedAt = Date.now();
  try {
    const headers = {};
    if (step.body !== undefined) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = `Bearer ${token}`;

    const response = await fetchImpl(new URL(step.path, `${baseUrl}/`), {
      method: step.method,
      headers,
      body: step.body === undefined ? undefined : JSON.stringify(step.body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();

    let parsedJson = null;
    if (text) {
      try {
        parsedJson = JSON.parse(text);
      } catch {
        // Text response; contains checks still use the raw body.
      }
    }

    let error = null;
    if (response.status !== step.expectStatus) {
      error = `expected HTTP ${step.expectStatus}, got ${response.status}`;
    } else if (step.contains !== undefined) {
      const haystack = parsedJson === null ? text : `${text}\n${JSON.stringify(parsedJson)}`;
      if (!haystack.includes(step.contains)) {
        error = "response body did not contain the expected text";
      }
    }

    return {
      name: step.name,
      method: step.method,
      path: step.path,
      ok: error === null,
      status: response.status,
      durationMs: Date.now() - startedAt,
      ...(error ? { error } : {}),
    };
  } catch (err) {
    const message = isTimeoutError(err)
      ? `timed out after ${timeoutMs}ms`
      : `request failed: ${err?.message ?? "unknown error"}${err?.cause?.code ? ` (${err.cause.code})` : ""}`;
    return {
      name: step.name,
      method: step.method,
      path: step.path,
      ok: false,
      status: null,
      durationMs: Date.now() - startedAt,
      error: redact(message, token),
    };
  }
}

export async function runChecks(spec, options = {}) {
  const steps = validateSpec(spec);
  const baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
  const timeoutMs = normalizeTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const token = options.token ? String(options.token) : null;

  if (options.dryRun) {
    return steps.map((step) => ({
      name: step.name,
      method: step.method,
      path: step.path,
      ok: true,
      dryRun: true,
      status: null,
      durationMs: 0,
    }));
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new Error("fetch is not available in this runtime");

  const results = [];
  for (const step of steps) {
    results.push(await runStep(step, { baseUrl, token, timeoutMs, fetchImpl }));
  }
  return results;
}

function parseArgs(argv, env) {
  const parsed = {
    specPath: null,
    baseUrl: env.AGENT_IM_BASE_URL || DEFAULT_BASE_URL,
    token: undefined,
    tokenEnvName: null,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    dryRun: false,
    help: false,
  };
  let sawSpec = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      if (sawSpec) throw new Error(`unexpected extra argument: ${arg}`);
      parsed.specPath = arg;
      sawSpec = true;
      continue;
    }

    const equalsAt = arg.indexOf("=");
    const name = equalsAt === -1 ? arg : arg.slice(0, equalsAt);
    const inlineValue = equalsAt === -1 ? undefined : arg.slice(equalsAt + 1);
    const takeValue = () => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      if (index >= argv.length) throw new Error(`${name} requires a value`);
      return argv[index];
    };

    switch (name) {
      case "--base-url":
        parsed.baseUrl = takeValue();
        break;
      case "--token-env": {
        const envName = takeValue().trim();
        if (!envName) throw new Error("--token-env requires a non-empty variable name");
        parsed.tokenEnvName = envName;
        break;
      }
      case "--token": {
        const token = takeValue();
        if (!token) throw new Error("--token requires a non-empty value");
        parsed.token = token;
        break;
      }
      case "--timeout-ms":
        parsed.timeoutMs = normalizeTimeout(takeValue());
        break;
      case "--dry-run":
        if (inlineValue !== undefined) throw new Error("--dry-run does not take a value");
        parsed.dryRun = true;
        break;
      default:
        throw new Error(`unknown option: ${name}`);
    }
  }

  if (!parsed.help && !parsed.specPath) throw new Error("a spec file path is required");
  return parsed;
}

function resolveToken(parsed, env) {
  if (parsed.token !== undefined) return parsed.token;
  if (parsed.tokenEnvName) {
    const token = env[parsed.tokenEnvName];
    if (!token) throw new Error(`environment variable ${parsed.tokenEnvName} is not set`);
    return token;
  }
  return env.AGENT_IM_TOKEN || null;
}

function describeResult(result) {
  if (result.dryRun) return `PASS ${result.name} (dry-run: spec valid)`;
  if (result.ok) return `PASS ${result.name} — HTTP ${result.status} (${result.durationMs}ms)`;
  return `FAIL ${result.name} — ${result.error}`;
}

export async function main(argv, options = {}) {
  const {
    env = process.env,
    log = console.log,
    error = console.error,
    fetchImpl = globalThis.fetch,
  } = options;

  let parsed;
  try {
    parsed = parseArgs(argv, env);
  } catch (err) {
    error(`FAIL ${err.message}`);
    return 1;
  }
  if (parsed.help) {
    log(USAGE);
    return 0;
  }

  let spec;
  try {
    spec = JSON.parse(await readFile(parsed.specPath, "utf8"));
  } catch (err) {
    const reason =
      err instanceof SyntaxError
        ? `invalid JSON in spec: ${err.message}`
        : `could not read spec: ${err.message}`;
    error(`FAIL spec — ${reason}`);
    return 1;
  }

  let steps;
  try {
    steps = validateSpec(spec);
  } catch (err) {
    error(`FAIL spec — ${err.message}`);
    return 1;
  }

  if (parsed.dryRun) {
    for (const step of steps) log(`PASS ${step.name} (dry-run: spec valid)`);
    log(`DRY RUN: ${steps.length} checks validated; no requests sent`);
    return 0;
  }

  let token;
  try {
    token = resolveToken(parsed, env);
  } catch (err) {
    error(`FAIL ${err.message}`);
    return 1;
  }

  let results;
  try {
    results = await runChecks(steps, {
      baseUrl: parsed.baseUrl,
      token,
      timeoutMs: parsed.timeoutMs,
      fetchImpl,
    });
  } catch (err) {
    error(`FAIL ${redact(err.message, token)}`);
    return 1;
  }

  let failed = 0;
  for (const result of results) {
    if (!result.ok) failed += 1;
    log(describeResult(result));
  }
  if (failed) {
    log(`FAIL ${failed}/${results.length} checks failed`);
    return 1;
  }
  log(`PASS ${results.length}/${results.length} checks passed`);
  return 0;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await main(process.argv.slice(2));
}
