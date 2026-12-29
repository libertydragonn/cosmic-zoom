// CelesTrak active 在軌衛星目錄的排程更新（Netlify 排程函式與 on-demand 函式共用）。
//
// CelesTrak 使用政策（https://celestrak.org/NORAD/documentation/gp-data-formats.php）：
// - GP 資料一天只更新 2–3 次；GROUP=active 每個更新週期只允許下載一次，重複下載會回 HTTP 403
//   「GP data has not updated since your last successful download ...」。
// - 403 不是暫時性錯誤，不重試；保留 Netlify Blobs 內上一份成功資料即可。
// - 其他 HTTP 錯誤也保留上一份資料，讓排程失敗可見但不會把目錄覆蓋成空的。
// - 回應必須完整（至少 CONSTELLATION_MIN_COUNT 顆有效衛星）才會取代舊資料。
import {
  buildConstellationPayload,
  validateConstellationPayload,
  CONSTELLATION_MIN_COUNT,
  CONSTELLATION_SOURCE_URL,
  type ConstellationPayload,
} from "./constellations-core.js";

export const CONSTELLATION_STORE_NAME = "constellations";
export const CONSTELLATION_STORE_KEY = "active";

export interface ConstellationRefreshDeps {
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export interface ConstellationRefreshResult {
  /** 這次是否成功取得並驗證新資料。 */
  updated: boolean;
  /** 可提供的資料：成功時是新資料，403／失敗時是上一份資料（沒有上一份則為 null）。 */
  payload: ConstellationPayload | null;
  /** 給排程日誌／HTTP 錯誤訊息使用的說明。 */
  message: string;
  /** true 表示這次更新失敗（網路、5xx、格式錯誤、筆數不足或沒有舊資料可沿用）；403 且已有舊資料不算失敗。 */
  error: boolean;
}

const short = (s: string, n = 220) => s.replace(/\s+/g, " ").trim().slice(0, n);

/**
 * 向 CelesTrak 抓一次 GROUP=active 並轉成 payload。
 * 不自動重試：避免違反 CelesTrak 的一次下載政策；排程下一次執行時會再試。
 */
export async function refreshConstellations(
  prev: ConstellationPayload | null = null,
  deps: ConstellationRefreshDeps = {},
): Promise<ConstellationRefreshResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => new Date());
  const fallback = (message: string, error: boolean): ConstellationRefreshResult => ({
    updated: false,
    payload: prev,
    message: prev ? `${message}；沿用上一份 ${prev.meta.count} 顆的資料` : message,
    error,
  });

  let res: Response;
  try {
    res = await fetchImpl(CONSTELLATION_SOURCE_URL, {
      headers: {
        Accept: "application/json",
        "User-Agent": "cosmic-zoom-netlify-refresh/1.0 (CelesTrak active GP; low-frequency scheduled fetch)",
      },
      signal: AbortSignal.timeout(25_000),
    });
  } catch (err) {
    return fallback(`CelesTrak active 連線失敗：${err instanceof Error ? err.message : String(err)}`, true);
  }

  let body: string;
  try {
    body = await res.text();
  } catch (err) {
    return fallback(`讀取 CelesTrak active 回應失敗：${err instanceof Error ? err.message : String(err)}`, true);
  }

  if (res.status === 403) {
    // CelesTrak 的 403 有兩種：這個週期已下載過／GP 尚未更新。不要重試。
    const note = short(body);
    return fallback(`CelesTrak active 尚未有可下載的新資料（HTTP 403：${note}）`, prev === null);
  }
  if (!res.ok) return fallback(`CelesTrak active 回應 HTTP ${res.status}：${short(body, 160)}`, true);

  let rows: unknown;
  try {
    rows = JSON.parse(body);
  } catch (err) {
    return fallback(`CelesTrak active 回應不是合法 JSON：${err instanceof Error ? err.message : String(err)}`, true);
  }
  if (!Array.isArray(rows)) return fallback("CelesTrak active 回應不是衛星陣列", true);

  let payload: ConstellationPayload;
  try {
    payload = buildConstellationPayload(rows, { fetchedAt: now().toISOString() });
    const errors = validateConstellationPayload(payload);
    if (errors.length > 0) throw new Error(errors.slice(0, 3).join("；"));
  } catch (err) {
    return fallback(
      `CelesTrak active 資料不完整或格式異常（至少需 ${CONSTELLATION_MIN_COUNT} 顆）：${err instanceof Error ? err.message : String(err)}`,
      true,
    );
  }

  const groups = payload.meta.categories.map((c) => `${c.id} ${c.count}`).join("、");
  return {
    updated: true,
    payload,
    message: `CelesTrak active 更新完成：${payload.meta.count} 顆（${groups}）；資料時間 ${payload.meta.fetchedAt}`,
    error: false,
  };
}
