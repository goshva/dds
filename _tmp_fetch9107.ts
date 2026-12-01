// Собираем дневной ряд доставленных заказов для магазина 9107 из Superset ds=3035.
// Используем прямой IP-доступ (10.210.254.19), так как DNS superset.svc.vkusvill.ru нестабилен.
// Bun fetch работает с Host-заголовком и tls.rejectUnauthorized=false
const IP = "10.210.254.19";
const SHOP = Number(Bun.argv[2] ?? 9107);
const TZ_OFFSET_MS = 3 * 3600 * 1000; // Europe/Moscow UTC+3

async function fetchSuperset(path: string, init: RequestInit): Promise<Response> {
  return await fetch(`https://${IP}${path}`, {
    ...init,
    headers: {
      ...init.headers,
      "Host": "superset.svc.vkusvill.ru",
      ...(init.headers?.["Content-Type"] ? {} : {"Content-Type": "application/json"}),
    },
    tls: { rejectUnauthorized: false },
  });
}

const login = await fetchSuperset("/api/v1/security/login", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: Bun.env.SUPERSET_USERNAME, password: Bun.env.SUPERSET_PASSWORD, provider: Bun.env.SUPERSET_PROVIDER || "db", refresh: true }),
});
if (!login.ok) { console.log("LOGIN_FAILED", login.status, (await login.text()).slice(0, 80)); process.exit(1); }
const token = (await login.json()).access_token;
const H = { "Content-Type": "application/json", Authorization: `Bearer ${token}`, Accept: "application/json" };

async function dayTotals(time_range: string): Promise<Map<string, number>> {
  const r = await fetchSuperset("/api/v1/chart/data", {
    method: "POST", headers: H,
    body: JSON.stringify({
      datasource: { id: 3035, type: "table" },
      queries: [{ groupby: ["date_supply"],
        metrics: [{ expressionType: "SIMPLE", column: { column_name: "id_order" }, aggregate: "COUNT", label: "orders" }],
        filters: [{ col: "shopno", op: "IN", val: [SHOP] }],
        time_range, row_limit: 100000, is_timeseries: false }],
      form_data: { datasource: "3035__table", viz_type: "table", time_range }, result_type: "full", result_format: "json" }),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${t.slice(0, 200)}`);
  const rows = JSON.parse(t)?.result?.[0]?.data ?? [];
  const byDay = new Map<string, number>();
  for (const row of rows) {
    const ms = Number(row.date_supply);
    if (!Number.isFinite(ms)) continue;
    const day = new Date(ms + TZ_OFFSET_MS).toISOString().slice(0, 10);
    byDay.set(day, (byDay.get(day) ?? 0) + Number(row.orders ?? 0));
  }
  return byDay;
}

// Годы отдельными запросами
const merged = new Map<string, number>();
const periods = [
  "2024-06-01 : 2024-10-01", "2024-10-01 : 2025-02-01", "2025-02-01 : 2025-06-01",
  "2025-06-01 : 2025-10-01", "2025-10-01 : 2026-02-01", "2026-02-01 : 2026-06-01",
  "2026-06-01 : 2026-08-01", "2026-08-01 : 2026-10-01", "2026-10-01 : 2026-12-31"
];
for (const tr of periods) {
  const part = await dayTotals(tr);
  for (const [d, v] of part) merged.set(d, (merged.get(d) ?? 0) + v);
  console.log(`${tr}: days=${part.size}`);
}
const days = [...merged.entries()].sort((a, b) => a[0].localeCompare(b[0]));
console.log("TOTAL days:", days.length, "| range:", days[0]?.[0], "→", days.at(-1)?.[0]);
console.log("sum:", days.reduce((a, [, v]) => a + v, 0));
console.log("sample first3:", JSON.stringify(days.slice(0, 3)));
console.log("sample last3:", JSON.stringify(days.slice(-3)));
await Bun.write(`_tmp_${SHOP}_daily.json`, JSON.stringify(days));
