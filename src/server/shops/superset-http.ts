import { loadConfig } from "../../config";
import { SupersetClient } from "../../superset";
import { SqlLabClient } from "../../phase1-6/client";
import { registerRetry, type RetryContext } from "./retry-context";

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const AUTH_STATUS = new Set([401, 403]);

export interface HttpResponse { status: number; body: unknown }
/** Транспорт внедряется для тестов. authenticate() — отдельная стадия, не скрытая внутри get/post. */
export interface HttpTransport {
  authenticate(): Promise<HttpResponse>;
  post(path: string, body: unknown): Promise<HttpResponse>;
  get(path: string): Promise<HttpResponse>;
}

export class SupersetHttpError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  constructor(status: number, label: string) { super(`SUPERSET_HTTP_${status} (${label})`); this.name = "SupersetHttpError"; this.status = status; this.retryable = RETRYABLE_STATUS.has(status); }
}
export class ChartApiError extends Error {
  constructor(label: string) { super(`CHART_API_ERROR (${label})`); this.name = "ChartApiError"; }
}

export interface RetryOptions { attempts: number; sleep: (ms: number) => Promise<void>; events: { push: (level: "INFO" | "WARN" | "ERROR" | "SUCCESS", message: string) => void } }

/** Единый retry-wrapper: классификация стадии (login/metadata/fetch) задаётся вызывающим кодом. */
export async function callWithRetry<T>(
  label: string,
  stage: "login" | "metadata" | "fetch",
  context: RetryContext,
  options: RetryOptions,
  request: () => Promise<HttpResponse>,
  validate: (body: unknown) => T,
): Promise<T> {
  for (let attempt = 1; attempt <= options.attempts; attempt++) {
    let response: HttpResponse;
    try {
      response = await request();
    } catch (error) {
      const status = extractStatus(error);
      if (status !== null && AUTH_STATUS.has(status)) { options.events.push("ERROR", `${label}: HTTP ${status} — повтор запрещён`); throw new SupersetHttpError(status, label); }
      // Исключение с HTTP-статусом классифицируется так же, как response: повтор только для RETRYABLE_STATUS.
      if (status !== null && !RETRYABLE_STATUS.has(status)) { options.events.push("ERROR", `${label}: HTTP ${status} — повтор запрещён`); throw new SupersetHttpError(status, label); }
      if (attempt === options.attempts) { options.events.push("ERROR", `${label}: ${status === null ? "сетевой сбой" : `HTTP ${status}`} — попытки исчерпаны (${attempt})`); throw error instanceof SupersetHttpError ? error : new SupersetHttpError(status ?? 503, label); }
      registerRetry(context, stage, attempt, status ?? undefined);
      options.events.push("WARN", `runId=${context.runId} ${label}: ${status === null ? "сетевой сбой" : `HTTP ${status}`} — повтор ${attempt}/${options.attempts}`);
      await options.sleep(Math.min(1000 * 2 ** (attempt - 1), 8000) + Math.floor(Math.random() * 250));
      continue;
    }
    if (response.status >= 200 && response.status < 300) return validate(response.body);
    const error = new SupersetHttpError(response.status, label);
    if (AUTH_STATUS.has(response.status)) { options.events.push("ERROR", `${label}: HTTP ${response.status} — повтор запрещён`); throw error; }
    if (!RETRYABLE_STATUS.has(response.status) || attempt === options.attempts) { options.events.push("ERROR", `${label}: HTTP ${response.status} — попытки исчерпаны (${attempt})`); throw error; }
    registerRetry(context, stage, attempt, response.status);
    options.events.push("WARN", `runId=${context.runId} ${label}: HTTP ${response.status} — повтор ${attempt}/${options.attempts}`);
    await options.sleep(Math.min(1000 * 2 ** (attempt - 1), 8000) + Math.floor(Math.random() * 250));
  }
  throw new Error("unreachable");
}

/** HTTP-статус извлекается из исключения: 401/403 не должны превращаться в сетевую ошибку. */
export function extractStatus(error: unknown): number | null {
  if (error instanceof SupersetHttpError) return error.status;
  const candidate = (error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } }) ?? {};
  for (const value of [candidate.status, candidate.statusCode, candidate.response?.status]) {
    const status = Number(value);
    if (Number.isFinite(status) && status >= 100 && status < 600) return status;
  }
  const match = /HTTP\s+(\d{3})/.exec(String((error as Error).message ?? ""));
  return match ? Number(match[1]) : null;
}

export function defaultTransport(): HttpTransport {
  const cfg = loadConfig();
  const meta = new SupersetClient(cfg);
  const lab = new SqlLabClient(cfg);
  return {
    async authenticate() {
      try { await meta.login(); await lab.login(); await lab.getCsrf(); return { status: 200, body: null }; }
      catch (error) { return { status: extractStatus(error) ?? 503, body: null }; }
    },
    async get(path) {
      try { return { status: 200, body: await meta.get(path) }; }
      catch (error) { return { status: extractStatus(error) ?? 503, body: null }; }
    },
    async post(path, body) {
      const response = await lab.post(path, body);
      return { status: response.status, body: response.body };
    },
  };
}
