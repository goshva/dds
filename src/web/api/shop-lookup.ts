/** Узкий клиент Shop Lookup: читает envelope ДО проверки response.ok, сохраняет meta.reason, не пишет в storage/URL. */
export type ShopLookupOutcome = "FOUND" | "INVALID" | "NOT_FOUND" | "UNAVAILABLE" | "ERROR";

export interface ShopLookupResult {
  outcome: ShopLookupOutcome;
  /** Всегда строка: ведущие нули не теряются, в число не преобразуется. */
  shopNo: string;
  datasetId?: number;
  reason?: string;
}

export interface ShopLookupDeps {
  fetchImpl?: (input: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ status: number; json: () => Promise<unknown> }>;
  timeoutMs?: number;
}

export const SHOP_LOOKUP_TIMEOUT_MS = 8000;

interface Envelope {
  status?: unknown;
  data?: { code?: unknown; shopNo?: unknown; datasetId?: unknown } | null;
  error?: { code?: unknown } | null;
  meta?: { reason?: unknown } | null;
}

function reasonOf(envelope: Envelope | null): string | undefined {
  const reason = envelope?.meta?.reason;
  return typeof reason === "string" && reason !== "" ? reason : undefined;
}

/** Разбор ответа: код берётся из data.code/error.code; успех требует status=ok, SHOP_FOUND и совпадения ShopNo. */
export function interpretShopLookup(body: unknown, requestedShopNo: string, httpStatus?: number): ShopLookupResult {
  if (body === null || typeof body !== "object") return { outcome: "ERROR", shopNo: requestedShopNo, reason: "INVALID_ENVELOPE" };
  const envelope = body as Envelope;
  const reason = reasonOf(envelope);
  const code = typeof envelope.data?.code === "string" ? envelope.data.code : typeof envelope.error?.code === "string" ? envelope.error.code : null;
  // Согласованность HTTP-статуса и envelope: только парные комбинации считаются достоверными.
  const expectedCode = httpStatus === 200 ? "SHOP_FOUND" : httpStatus === 400 ? "INVALID_SHOPNO" : httpStatus === 404 ? "UNKNOWN_SHOP" : httpStatus === 503 ? "SOURCE_UNAVAILABLE" : null;
  if (expectedCode === null || code !== expectedCode) return { outcome: "ERROR", shopNo: requestedShopNo, reason: reason ?? "HTTP_ENVELOPE_MISMATCH" };
  if (envelope.status === "ok" && code === "SHOP_FOUND") {
    if (envelope.data?.shopNo !== requestedShopNo) return { outcome: "ERROR", shopNo: requestedShopNo, reason: "SHOP_NO_MISMATCH" };
    const datasetId = typeof envelope.data?.datasetId === "number" ? envelope.data.datasetId : undefined;
    return { outcome: "FOUND", shopNo: requestedShopNo, datasetId, reason };
  }
  switch (code) {
    case "INVALID_SHOPNO": return { outcome: "INVALID", shopNo: requestedShopNo, reason };
    case "UNKNOWN_SHOP": return { outcome: "NOT_FOUND", shopNo: requestedShopNo, reason };
    case "SOURCE_UNAVAILABLE": return { outcome: "UNAVAILABLE", shopNo: requestedShopNo, reason };
    default: return { outcome: "ERROR", shopNo: requestedShopNo, reason: reason ?? "UNKNOWN_ENVELOPE" };
  }
}

/** GET /api/multi-shop/shops/:shopNo. ShopNo экранируется; сеть/timeout/битый JSON → ERROR. */
export async function lookupShop(shopNo: string, deps: ShopLookupDeps = {}): Promise<ShopLookupResult> {
  const doFetch = deps.fetchImpl ?? (fetch as unknown as NonNullable<ShopLookupDeps["fetchImpl"]>);
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timeoutMs = deps.timeoutMs ?? SHOP_LOOKUP_TIMEOUT_MS;
  const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let body: unknown;
  let status = 0;
  try {
    const response = await doFetch(`/api/multi-shop/shops/${encodeURIComponent(shopNo)}`, {
      headers: { accept: "application/json" },
      signal: controller?.signal,
    });
    body = await response.json();            // JSON читается ДО любой проверки статуса: not_available сохраняется
    status = response.status;                    // статус не подменяет разбор envelope
  } catch (error) {
    void error;                              // внутренние сообщения и токены наружу не отдаются
    return { outcome: "ERROR", shopNo, reason: "NETWORK_OR_PARSE_ERROR" };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
  return interpretShopLookup(body, shopNo, status);
}
