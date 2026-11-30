// FE-4.5: API-CANCEL-01…08 — управляемая отмена HTTP-запросов на уровне клиента.
import { afterEach, describe, expect, test } from "bun:test";

import { ApiClient, ApiClientError, ApiRequestAbortedError, isRequestAborted } from "../../src/web/api/client";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

interface PendingCall {
  url: string;
  signal: AbortSignal | undefined;
  aborted: boolean;
  settle: (response: Response) => void;
}

const abortError = (): Error => { const error = new Error("aborted"); error.name = "AbortError"; return error; };
const okBody = (data: unknown) => ({ status: "ok", data, meta: { generatedAt: "2026-06-02T00:00:00Z", source: "test", readOnly: true } });
const jsonResponse = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });

/** Fetch stub: сохраняет signal, держит запрос pending и реагирует на abort (если cooperative). */
function installFetch(options: { cooperative?: boolean } = {}): PendingCall[] {
  const calls: PendingCall[] = [];
  const cooperative = options.cooperative ?? true;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal ?? undefined;
    return new Promise<Response>((resolve, reject) => {
      const call: PendingCall = { url: String(input), signal, aborted: false, settle: resolve };
      calls.push(call);
      if (signal?.aborted) { call.aborted = true; reject(abortError()); return; }
      signal?.addEventListener("abort", () => { call.aborted = true; if (cooperative) reject(abortError()); }, { once: true });
    });
  }) as unknown as typeof fetch;
  return calls;
}

/** Signal-обёртка с учётом добавленных/удалённых слушателей (для проверки очистки). */
function trackedSignal() {
  const controller = new AbortController();
  const added: string[] = [];
  const removed: string[] = [];
  const signal = {
    get aborted() { return controller.signal.aborted; },
    addEventListener: (type: string, listener: EventListenerOrEventListenerObject, opts?: AddEventListenerOptions) => {
      added.push(type);
      controller.signal.addEventListener(type, listener, opts);
    },
    removeEventListener: (type: string, listener: EventListenerOrEventListenerObject, opts?: EventListenerOptions) => {
      removed.push(type);
      controller.signal.removeEventListener(type, listener, opts);
    },
  } as unknown as AbortSignal;
  return { signal, added, removed };
}

describe("FE-4.5 API-CANCEL-01…08", () => {
  test("API-CANCEL-01: запрос без signal — прежнее поведение", async () => {
    const calls = installFetch();
    const promise = new ApiClient().get<{ days: number }>("/api/v1/overview");
    expect(calls).toHaveLength(1);
    calls[0].settle(jsonResponse(okBody({ days: 906 })));
    const result = await promise;
    expect(result.status).toBe("ok");
    if (result.status === "ok") expect(result.data.days).toBe(906);
    expect(calls[0].signal).toBeDefined();
    expect(calls[0].aborted).toBe(false);
  });

  test("API-CANCEL-02: уже отменённый signal — fetch не запускается", async () => {
    const calls = installFetch();
    const controller = new AbortController();
    controller.abort();
    await expect(new ApiClient().get("/api/v1/overview", {}, { signal: controller.signal })).rejects.toBeInstanceOf(ApiRequestAbortedError);
    expect(calls).toHaveLength(0);
  });

  test("API-CANCEL-03: abort во время fetch — отмена, а не TIMEOUT", async () => {
    const calls = installFetch();
    const controller = new AbortController();
    const promise = new ApiClient().get("/api/v1/overview", {}, { signal: controller.signal });
    expect(calls).toHaveLength(1);
    controller.abort();
    const error = await promise.catch((reason) => reason);
    expect(isRequestAborted(error)).toBe(true);
    expect(calls[0].aborted).toBe(true);
    expect(calls[0].signal?.aborted).toBe(true);
    expect((error as ApiClientError).code).toBeUndefined();
  });

  test("API-CANCEL-04: abort во время чтения body", async () => {
    const calls = installFetch();
    const controller = new AbortController();
    const promise = new ApiClient().get("/api/v1/overview", {}, { signal: controller.signal });
    const signal = calls[0].signal!;
    const text = new Promise<string>((_, reject) => {
      signal.addEventListener("abort", () => reject(abortError()), { once: true });
    });
    calls[0].settle({ ok: true, status: 200, text: () => text } as unknown as Response);
    await new Promise((resolve) => { setTimeout(resolve, 0); });   // клиент дошёл до чтения body
    controller.abort();
    await expect(promise).rejects.toBeInstanceOf(ApiRequestAbortedError);
  });

  test("API-CANCEL-05: внутренний timeout — TIMEOUT, не отмена", async () => {
    installFetch();
    const promise = new ApiClient({ timeoutMs: 10 }).get("/api/v1/overview");
    const error = await promise.catch((reason) => reason);
    expect(error).toBeInstanceOf(ApiClientError);
    expect((error as ApiClientError).code).toBe("TIMEOUT");
    expect(isRequestAborted(error)).toBe(false);
  });

  test("API-CANCEL-06: сетевая ошибка — NETWORK_ERROR", async () => {
    globalThis.fetch = (async () => { throw new Error("network down"); }) as unknown as typeof fetch;
    await expect(new ApiClient().get("/api/v1/history")).rejects.toMatchObject({ code: "NETWORK_ERROR" });
  });

  test("API-CANCEL-07: HTTP-ошибка сохраняется", async () => {
    globalThis.fetch = (async () => jsonResponse({ error: "boom" }, 500)) as unknown as typeof fetch;
    await expect(new ApiClient().get("/api/v1/history")).rejects.toMatchObject({ code: "HTTP_500" });
  });

  test("API-CANCEL-08: слушатели и таймер очищаются после завершения", async () => {
    const calls = installFetch();
    const { signal, added, removed } = trackedSignal();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    let created = 0;
    let cleared = 0;
    globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...rest: unknown[]) => {
      created += 1;
      return realSetTimeout(handler, timeout, ...rest);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: number) => { cleared += 1; return realClearTimeout(id); }) as typeof clearTimeout;
    try {
      const promise = new ApiClient().get("/api/v1/overview", {}, { signal });
      calls[0].settle(jsonResponse(okBody({ days: 1 })));
      await promise;
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
    const addedAbort = added.filter((type) => type === "abort").length;
    const removedAbort = removed.filter((type) => type === "abort").length;
    expect(addedAbort).toBe(1);
    expect(removedAbort).toBe(1);
    expect(created).toBeGreaterThanOrEqual(1);
    expect(cleared).toBeGreaterThanOrEqual(created);
  });
});
