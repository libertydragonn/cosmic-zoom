// 在軌衛星（CelesTrak GP active 群組）點雲資料：型別、載入與 SGP4 傳播。
// 只作為地球旁的可視化圖層：不 registerEntity、不進搜尋／標籤／InfoPanel，
// 也不影響既有的 24 個人造探測器清單。
import { type OMMJsonObject, type SatRec, json2satrec, propagate } from "satellite.js";
import { OBLIQUITY } from "./constants";

export type ConstellationGroupId = "starlink" | "oneweb" | "kuiper" | "qianfan" | "guowang" | "other";

export interface ConstellationGroup {
  id: ConstellationGroupId;
  zh: string;
  en: string;
  /** 顯示用 sRGB 0–1（直接交給點雲 shader，不經 three 的色彩管理）。 */
  color: [number, number, number];
}

/** 六個分組，順序對應 payload 的 categoryIndex 與 meta.categories。 */
export const CONSTELLATION_GROUPS: readonly ConstellationGroup[] = [
  { id: "starlink", zh: "星鏈", en: "Starlink", color: [0.42, 0.72, 1.0] },
  { id: "oneweb", zh: "OneWeb", en: "OneWeb", color: [1.0, 0.8, 0.38] },
  { id: "kuiper", zh: "Kuiper", en: "Kuiper", color: [1.0, 0.56, 0.36] },
  { id: "qianfan", zh: "千帆", en: "Qianfan", color: [0.38, 0.93, 0.74] },
  { id: "guowang", zh: "國網", en: "Guowang", color: [0.8, 0.6, 1.0] },
  { id: "other", zh: "其他", en: "Other", color: [0.76, 0.81, 0.9] },
];

export const CONSTELLATION_GROUP_IDS: readonly ConstellationGroupId[] = CONSTELLATION_GROUPS.map((g) => g.id);

/** 只顯示距各自 TLE 曆元 ±14 日內的衛星（SGP4 在此範圍外誤差會快速放大）。 */
export const EPOCH_WINDOW_DAYS = 14;
/** 半徑低於此值視為已衰減／入地，高於此值視為 SGP4 發散，皆不顯示。 */
export const MIN_RADIUS_KM = 6000;
export const MAX_RADIUS_KM = 600000;

// J2000 黃赤交角：TEME（赤道面）→ 黃道座標。
const COS_E = Math.cos(OBLIQUITY);
const SIN_E = Math.sin(OBLIQUITY);

export interface ConstellationMeta {
  source: string;
  sourceUrl: string;
  /** 本專案取得／產生這份資料的時間（ISO，UTC）。 */
  fetchedAt: string;
  /** 上游 CelesTrak 資料的取得時間（ISO，UTC）；沒有時為 null。 */
  upstreamFetchedAt: string | null;
  count: number;
  /** 固定六組順序（starlink, oneweb, kuiper, qianfan, guowang, other）。 */
  categories: { id: ConstellationGroupId; count: number }[];
  epochRange: { start: string; end: string };
  /** 由本機鏡像產生的離線快照資訊；即時抓取時為 null。 */
  snapshot: { via?: string; url?: string; sha256?: string } | null;
}

/**
 * 單顆衛星的 payload 列：
 * [name, noradId, epochIsoZ, meanMotion, eccentricity, inclinationDeg, raanDeg,
 *  argPeriDeg, meanAnomalyDeg, bstar, meanMotionDot, meanMotionDdot, categoryIndex]
 */
export type ConstellationRow = [
  name: string,
  noradId: number,
  epochIsoZ: string,
  meanMotion: number,
  eccentricity: number,
  inclinationDeg: number,
  raanDeg: number,
  argPeriDeg: number,
  meanAnomalyDeg: number,
  bstar: number,
  meanMotionDot: number,
  meanMotionDdot: number,
  categoryIndex: number,
];

/** 解析並建立好 SatRec 的星表（執行期資料，不持久化）。 */
export interface ConstellationCatalog {
  version: 1;
  meta: ConstellationMeta;
  /** payload 的衛星總數（HUD 分母；等於 satellites.length）。 */
  total: number;
  /** 實際保留、可傳播的衛星數；個別列格式錯誤或 json2satrec 失敗時會略過。 */
  count: number;
  /** 被略過的列數。 */
  skipped: number;
  /** 每個分組的計數（payload 的 meta.categories，固定六組順序）。 */
  groupCounts: number[];
  /** 每顆衛星的名稱與 NORAD 編號（僅供除錯／統計，不進搜尋或標籤）。 */
  names: string[];
  noradIds: number[];
  /** 各衛星的 TLE 曆元（儒略日）。 */
  epochJd: Float64Array;
  /** 各衛星所屬分組索引（0–5）。 */
  categoryIndex: Uint8Array;
  /** 與 names／epochJd／categoryIndex 同索引的 SGP4 紀錄。 */
  satrecs: SatRec[];
}

export type ConstellationLoadState = "loading" | "ready" | "error";

const DAY_MS = 86400000;

function jdFromMs(ms: number): number {
  return ms / DAY_MS + 2440587.5;
}

/** 把任意來源的 meta 正規化成固定形狀；缺欄位時用衛星列推得合理預設值。 */
function normalizeMeta(rawMeta: unknown, rows: unknown[]): ConstellationMeta {
  const m = rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta) ? (rawMeta as Record<string, unknown>) : {};
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const idCounts = new Map<string, number>();
  if (Array.isArray(m.categories)) {
    for (const c of m.categories) {
      if (!c || typeof c !== "object") continue;
      const id = (c as Record<string, unknown>).id;
      const count = (c as Record<string, unknown>).count;
      if (typeof id === "string" && typeof count === "number" && Number.isFinite(count)) idCounts.set(id, Math.max(0, Math.round(count)));
    }
  }
  // meta.categories 缺少某些分組時，改由衛星列計數補上
  const rowCounts = CONSTELLATION_GROUPS.map(() => 0);
  let minEpoch = Infinity;
  let maxEpoch = -Infinity;
  for (const r of rows) {
    if (!Array.isArray(r)) continue;
    const ci = Math.round(Number((r as unknown[])[12]));
    if (ci >= 0 && ci < rowCounts.length) rowCounts[ci]++;
    const t = Date.parse(String((r as unknown[])[2] ?? ""));
    if (Number.isFinite(t)) {
      if (t < minEpoch) minEpoch = t;
      if (t > maxEpoch) maxEpoch = t;
    }
  }
  const range = m.epochRange && typeof m.epochRange === "object" ? (m.epochRange as Record<string, unknown>) : {};
  const start = str(range.start) || (Number.isFinite(minEpoch) ? new Date(minEpoch).toISOString() : "");
  const end = str(range.end) || (Number.isFinite(maxEpoch) ? new Date(maxEpoch).toISOString() : "");
  const snap = m.snapshot && typeof m.snapshot === "object" && !Array.isArray(m.snapshot) ? (m.snapshot as Record<string, unknown>) : null;
  const categories = CONSTELLATION_GROUPS.map((g, i) => ({ id: g.id, count: idCounts.get(g.id) ?? rowCounts[i] }));
  const metaCount = m.count;
  return {
    source: str(m.source),
    sourceUrl: str(m.sourceUrl),
    fetchedAt: str(m.fetchedAt),
    upstreamFetchedAt: typeof m.upstreamFetchedAt === "string" && m.upstreamFetchedAt ? m.upstreamFetchedAt : null,
    count: typeof metaCount === "number" && Number.isFinite(metaCount) ? Math.max(0, Math.round(metaCount)) : rows.length,
    categories,
    epochRange: { start, end },
    snapshot: snap ? { via: str(snap.via) || undefined, url: str(snap.url) || undefined, sha256: str(snap.sha256) || undefined } : null,
  };
}

/** 驗證 payload 形狀並建立 SatRec；個別壞列略過，不讓整份資料失敗。 */
function buildCatalog(raw: unknown): ConstellationCatalog {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("在軌衛星資料格式錯誤");
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) throw new Error(`不支援的在軌衛星資料版本：${String(obj.version)}`);
  if (!Array.isArray(obj.satellites)) throw new Error("在軌衛星資料缺少 satellites 陣列");
  const rows = obj.satellites as unknown[];
  const meta = normalizeMeta(obj.meta, rows);

  const names: string[] = [];
  const noradIds: number[] = [];
  const epochJd: number[] = [];
  const categoryIndex: number[] = [];
  const satrecs: SatRec[] = [];
  let skipped = 0;

  for (const rawRow of rows) {
    if (!Array.isArray(rawRow) || rawRow.length < 13) {
      skipped++;
      continue;
    }
    const r = rawRow as unknown[];
    const name = r[0];
    const noradId = r[1];
    const epochIso = r[2];
    const nums = [r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10], r[11], r[12]];
    if (typeof name !== "string" || typeof epochIso !== "string" || !nums.every((n) => typeof n === "number" && Number.isFinite(n))) {
      skipped++;
      continue;
    }
    const epochMs = Date.parse(epochIso);
    if (!Number.isFinite(epochMs)) {
      skipped++;
      continue;
    }
    const [meanMotion, eccentricity, inclinationDeg, raanDeg, argPeriDeg, meanAnomalyDeg, bstar, meanMotionDot, meanMotionDdot, rawCategory] = nums as number[];
    const ci = Math.min(CONSTELLATION_GROUPS.length - 1, Math.max(0, Math.round(rawCategory)));
    // json2satrec 需要完整的 OMM 物件；payload 只帶 SGP4 實際用到的欄位。
    const omm = {
      OBJECT_NAME: name,
      NORAD_CAT_ID: noradId as number,
      EPOCH: /Z$/i.test(epochIso) ? epochIso : `${epochIso}Z`,
      MEAN_MOTION: meanMotion,
      ECCENTRICITY: eccentricity,
      INCLINATION: inclinationDeg,
      RA_OF_ASC_NODE: raanDeg,
      ARG_OF_PERICENTER: argPeriDeg,
      MEAN_ANOMALY: meanAnomalyDeg,
      BSTAR: bstar,
      MEAN_MOTION_DOT: meanMotionDot,
      MEAN_MOTION_DDOT: meanMotionDdot,
      OBJECT_ID: "",
      ELEMENT_SET_NO: 0,
    } as unknown as OMMJsonObject;
    let satrec: SatRec;
    try {
      satrec = json2satrec(omm);
    } catch {
      skipped++;
      continue;
    }
    // 初始化已失敗（例如平均橢圓率超界）的紀錄不留
    if (!satrec || satrec.error !== 0) {
      skipped++;
      continue;
    }
    names.push(name);
    noradIds.push(typeof noradId === "number" ? noradId : Number(noradId));
    epochJd.push(jdFromMs(epochMs));
    categoryIndex.push(ci);
    satrecs.push(satrec);
  }

  return {
    version: 1,
    meta,
    total: rows.length,
    count: satrecs.length,
    skipped,
    groupCounts: meta.categories.map((c) => c.count),
    names,
    noradIds,
    epochJd: Float64Array.from(epochJd),
    categoryIndex: Uint8Array.from(categoryIndex),
    satrecs,
  };
}

/**
 * 最近一次完整 SGP4 掃描的統計，由 ConstellationLayer 寫入、HUD 輪詢顯示。
 * 不放進 zustand：更新頻率約 10 Hz，沒必要讓整個 UI 跟著重繪。
 */
export interface ConstellationStats {
  /** 是否已完成至少一次完整掃描（目前有效數才有意義）。 */
  ready: boolean;
  /** 目前時刻有效（±14 日內且傳播成功）的衛星總數。 */
  valid: number;
  /** 各分組的有效數（固定六組順序）。 */
  validByGroup: number[];
}

export const constellationStats: ConstellationStats = {
  ready: false,
  valid: 0,
  validByGroup: CONSTELLATION_GROUPS.map(() => 0),
};

/** 換了一份星表時重設統計（在第一次完整掃描前 HUD 顯示載入中）。 */
export function resetConstellationStats(): void {
  constellationStats.ready = false;
  constellationStats.valid = 0;
  constellationStats.validByGroup.fill(0);
}

// ---------- 傳播 ----------

// 使用 satellite.js 6.x 的純 JS 實作（7.x 的 root export 會把 WASM／worker 一起打包，
// 在 Vite 的 iife worker 建置中因 top-level await 失敗）。6.x 的 propagate() 沒有第三個
// options 參數，也不含 communityDecayCheckEnabled；衰減／入地由下方的半徑防護處理。
const DATE_TMP = new Date(0);

/**
 * 以 SGP4 推算 stars 在儒略日 jd 的位置，寫入相對地球的黃道座標（km，Float64）。
 *
 * - outRel：長度至少 catalog.count × 3，依序為 x, y, z（相對地球、黃道座標）。
 * - outValid：長度至少 catalog.count；1＝有效、0＝無效（超出曆元 ±14 日、SGP4 失敗、
 *   非有限值或半徑異常）。無效者的 outRel 會清為 0。
 * - start／end：可只處理索引區間 [start, end)，讓呼叫端把 1.7 萬顆分批算，避免卡住單一幀。
 *
 * 回傳這次處理範圍內的有效顆數。
 */
export function propagateConstellations(
  catalog: ConstellationCatalog,
  jd: number,
  outRel: Float64Array,
  outValid: Uint8Array,
  start = 0,
  end = catalog.count,
): number {
  const { satrecs, epochJd, count } = catalog;
  const from = Math.max(0, Math.min(count, start));
  const to = Math.max(from, Math.min(count, end));
  DATE_TMP.setTime((jd - 2440587.5) * DAY_MS);
  let validCount = 0;
  for (let i = from; i < to; i++) {
    const o = i * 3;
    const dt = jd - epochJd[i];
    let ok = false;
    // 先看曆元視窗，範圍外不必呼叫 SGP4
    if (dt >= -EPOCH_WINDOW_DAYS && dt <= EPOCH_WINDOW_DAYS) {
      // v6 的型別標成非 null，但執行期遇到衰減／錯誤仍可能回 null，保留檢查
      const pv = propagate(satrecs[i], DATE_TMP);
      if (pv && pv.position) {
        const { x, y, z } = pv.position;
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
          const r = Math.sqrt(x * x + y * y + z * z);
          if (r >= MIN_RADIUS_KM && r <= MAX_RADIUS_KM) {
            // TEME 赤道座標（km）→ 黃道座標：x, cosε·y + sinε·z, −sinε·y + cosε·z
            outRel[o] = x;
            outRel[o + 1] = COS_E * y + SIN_E * z;
            outRel[o + 2] = -SIN_E * y + COS_E * z;
            ok = true;
          }
        }
      }
    }
    if (ok) {
      outValid[i] = 1;
      validCount++;
    } else {
      outValid[i] = 0;
      outRel[o] = 0;
      outRel[o + 1] = 0;
      outRel[o + 2] = 0;
    }
  }
  return validCount;
}

// ---------- 載入 ----------

async function fetchCatalogJson(url: string, timeoutMs: number): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`${url}：HTTP ${res.status}`);
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  // Netlify 的 SPA 重寫或 dev/preview 伺服器對不存在的函式路徑可能回 200 的 HTML，必須擋掉
  if (!contentType.includes("application/json")) throw new Error(`${url}：content-type 不是 JSON（${contentType || "無"}）`);
  try {
    return (await res.json()) as unknown;
  } catch {
    throw new Error(`${url}：回應不是有效 JSON`);
  }
}

let pending: Promise<ConstellationCatalog> | null = null;

/**
 * 載入在軌衛星星表。先試 Netlify 函式 `${BASE_URL}.netlify/functions/constellations`，
 * 失敗（非 JSON、版本不符、網路錯誤等）再退回靜態 `${BASE_URL}data/constellations/active.json`。
 * 成功後快取 promise（同一份星表只下載、只建 SatRec 一次）；失敗時清除快取，下次呼叫可重試。
 * 透過 onState 回報 loading／ready／error（ready 會在資料解析完成後才通知，失敗則不會）。
 */
export function loadConstellations(onState?: (s: ConstellationLoadState) => void): Promise<ConstellationCatalog> {
  if (pending) {
    onState?.("loading");
    return pending;
  }
  onState?.("loading");
  const base = import.meta.env.BASE_URL ?? "/";
  const p = (async () => {
    try {
      // 函式回應必須同時通過 content-type／JSON／version 與 payload 形狀驗證；任何一項失敗都改試靜態檔
      const raw = await fetchCatalogJson(`${base}.netlify/functions/constellations`, 15000);
      return buildCatalog(raw);
    } catch (fnErr) {
      try {
        const raw = await fetchCatalogJson(`${base}data/constellations/active.json`, 30000);
        return buildCatalog(raw);
      } catch (staticErr) {
        const f = fnErr instanceof Error ? fnErr.message : String(fnErr);
        const s = staticErr instanceof Error ? staticErr.message : String(staticErr);
        throw new Error(`在軌衛星資料載入失敗（函式：${f}；靜態檔：${s}）`);
      }
    }
  })();
  pending = p;
  p.then(
    () => onState?.("ready"),
    () => {
      if (pending === p) pending = null;
      onState?.("error");
    },
  );
  return p;
}

/** 測試用：清掉載入快取（正式流程不需要）。 */
export function resetConstellationsForTest(): void {
  pending = null;
  resetConstellationStats();
}
