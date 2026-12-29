// CelesTrak「active」在軌衛星資料的正規化與驗證（Netlify 函式、快照腳本與 CI 共用）。
//
// 資料原則：
// - 原始資料只來自 CelesTrak GP 的 GROUP=active（OMM JSON）；不把目錄裡的其他群組（碎片、
//   已除役物體）混進來。CelesTrak 的 active 清單包含 Starlink、OneWeb、Kuiper、千帆、
//   國網等仍在運作的衛星。
// - 這個模組只做格式轉換與基本合理性檢查，不改動軌道根數；SGP4 由前端用 satellite.js 計算。
// - 衛星列只保留 json2satrec 需要的欄位與名稱／分組，避免把 7 MB 原始 JSON 原樣送到瀏覽器。

export const CONSTELLATION_PAYLOAD_VERSION = 1;
export const CONSTELLATION_SOURCE_URL = "https://celestrak.org/NORAD/elements/gp.php?GROUP=active&FORMAT=json";
export const CONSTELLATION_SOURCE = "CelesTrak GP（GROUP=active、FORMAT=json；USSF 18th SDS 資料）";
/** 防止把被截斷或錯誤的回應當成有效目錄：目前 active 約 17,000 顆。 */
export const CONSTELLATION_MIN_COUNT = 10000;

// 本機／離線靜態快照（public/data/constellations/active.json）的來源。生產環境由 Netlify
// 排程函式直接向 CelesTrak 下載；靜態檔只是在沒有 Netlify Function 的本機預覽時 fallback。
export const CONSTELLATION_SNAPSHOT_KEY = "constellations/latidude-satellite-data.json";
export const CONSTELLATION_SNAPSHOT_URL =
  "https://raw.githubusercontent.com/LatidudeMaps/satellite-data-processor/main/data/satellite-data.json";
export const CONSTELLATION_SNAPSHOT_VIA = "LatidudeMaps/satellite-data-processor（公開鏡像的 CelesTrak active 群組）";
export const CONSTELLATION_SNAPSHOT_MAX_AGE_DAYS = 7;

/** 分組順序必須與 payload satellites 第 13 欄的 categoryIndex、meta.categories 一致。 */
export const CONSTELLATION_GROUPS = [
  { id: "starlink", match: /STARLINK/i },
  { id: "oneweb", match: /ONEWEB/i },
  { id: "kuiper", match: /KUIPER/i },
  { id: "qianfan", match: /QIANFAN/i },
  { id: "guowang", match: /HULIANWANG|GUOWANG/i },
  { id: "other", match: null },
];

export const CONSTELLATION_CATEGORY_IDS = CONSTELLATION_GROUPS.map((g) => g.id);

export function constellationCategoryIndex(name) {
  const s = typeof name === "string" ? name : "";
  for (let i = 0; i < CONSTELLATION_GROUPS.length - 1; i++) {
    if (CONSTELLATION_GROUPS[i].match.test(s)) return i;
  }
  return CONSTELLATION_GROUPS.length - 1;
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isIso(v) {
  return typeof v === "string" && ISO_RE.test(v) && Number.isFinite(Date.parse(v));
}

function fmt(v) {
  const s = typeof v === "string" ? JSON.stringify(v) : String(v);
  return s.length > 120 ? `${s.slice(0, 117)}...` : s;
}

/**
 * 把 CelesTrak GP JSON 的 active 列轉成精簡 payload。
 *
 * 回傳格式（前端與 Netlify 函式共用）：
 * { version: 1, meta: { source, sourceUrl, fetchedAt, upstreamFetchedAt, count, categories,
 *   epochRange, snapshot? }, satellites: [[name, noradId, epoch, meanMotion, eccentricity,
 *   inclination, raan, argPeri, meanAnomaly, bstar, meanMotionDot, meanMotionDdot, categoryIndex], ...] }
 *
 * 個別不完整／不合理或重複的列會略過；若有效列少於 CONSTELLATION_MIN_COUNT 則丟錯，
 * 讓排程保留上一份成功資料，而不是覆蓋成殘缺目錄。
 */
export function buildConstellationPayload(rows, options = {}) {
  if (!Array.isArray(rows)) throw new Error("CelesTrak active 回應不是陣列");
  const fetchedAt = options.fetchedAt ?? new Date().toISOString();
  if (!isIso(fetchedAt)) throw new Error(`fetchedAt 不是 ISO 時間：${fmt(fetchedAt)}`);
  if (options.upstreamFetchedAt != null && !isIso(options.upstreamFetchedAt)) {
    throw new Error(`upstreamFetchedAt 不是 ISO 時間：${fmt(options.upstreamFetchedAt)}`);
  }
  const snapshot = options.snapshot ?? null;
  if (snapshot !== null) {
    if (!isPlainObject(snapshot) || typeof snapshot.via !== "string" || !snapshot.via) throw new Error("snapshot.via 必須是非空字串");
    if (typeof snapshot.url !== "string" || !/^https?:\/\//.test(snapshot.url)) throw new Error("snapshot.url 必須是 http(s) 網址");
    if (typeof snapshot.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(snapshot.sha256)) throw new Error("snapshot.sha256 必須是 64 位小寫十六進位");
  }

  const byNorad = new Map();
  let skipped = 0;
  let duplicates = 0;
  for (const r of rows) {
    if (!isPlainObject(r)) {
      skipped++;
      continue;
    }
    const name = typeof r.OBJECT_NAME === "string" ? r.OBJECT_NAME.trim() : "";
    const norad = Number(r.NORAD_CAT_ID);
    const epochRaw = typeof r.EPOCH === "string" ? r.EPOCH.trim() : "";
    const epoch = /Z$/.test(epochRaw) ? epochRaw : `${epochRaw}Z`;
    const meanMotion = Number(r.MEAN_MOTION);
    const eccentricity = Number(r.ECCENTRICITY);
    const inclination = Number(r.INCLINATION);
    const raan = Number(r.RA_OF_ASC_NODE);
    const argPeri = Number(r.ARG_OF_PERICENTER);
    const meanAnomaly = Number(r.MEAN_ANOMALY);
    const bstar = Number(r.BSTAR);
    const meanMotionDot = Number(r.MEAN_MOTION_DOT);
    const meanMotionDdot = Number(r.MEAN_MOTION_DDOT);
    const valid =
      name.length > 0 &&
      name.length <= 80 &&
      !/[\u0000-\u001f\u007f]/.test(name) &&
      Number.isSafeInteger(norad) &&
      norad > 0 &&
      isIso(epoch) &&
      Number.isFinite(meanMotion) &&
      meanMotion > 0 &&
      meanMotion <= 20 &&
      Number.isFinite(eccentricity) &&
      eccentricity >= 0 &&
      eccentricity < 1 &&
      Number.isFinite(inclination) &&
      inclination >= 0 &&
      inclination <= 180 &&
      Number.isFinite(raan) &&
      raan >= 0 &&
      raan <= 360 &&
      Number.isFinite(argPeri) &&
      argPeri >= 0 &&
      argPeri <= 360 &&
      Number.isFinite(meanAnomaly) &&
      meanAnomaly >= 0 &&
      meanAnomaly <= 360 &&
      Number.isFinite(bstar) &&
      Number.isFinite(meanMotionDot) &&
      Number.isFinite(meanMotionDdot);
    if (!valid) {
      skipped++;
      continue;
    }
    if (byNorad.has(norad)) {
      duplicates++;
      continue;
    }
    byNorad.set(norad, [
      name,
      norad,
      epoch,
      meanMotion,
      eccentricity,
      inclination,
      raan,
      argPeri,
      meanAnomaly,
      bstar,
      meanMotionDot,
      meanMotionDdot,
      constellationCategoryIndex(name),
    ]);
  }

  const satellites = [...byNorad.values()];
  if (satellites.length < CONSTELLATION_MIN_COUNT) {
    throw new Error(
      `CelesTrak active 只有 ${satellites.length} 顆有效衛星（至少需 ${CONSTELLATION_MIN_COUNT} 顆；掠過 ${skipped}、重複 ${duplicates}）；` +
        "保留上一份資料，不覆蓋成殘缺目錄",
    );
  }
  // 先依分組、再依名稱與 NORAD 編號排序，讓輸出可重現，也方便前端依分組做 alpha 開關。
  satellites.sort((a, b) => a[12] - b[12] || a[0].localeCompare(b[0], "en") || a[1] - b[1]);

  const categories = CONSTELLATION_CATEGORY_IDS.map((id) => ({ id, count: 0 }));
  let start = satellites[0][2];
  let end = start;
  for (const s of satellites) {
    categories[s[12]].count++;
    if (Date.parse(s[2]) < Date.parse(start)) start = s[2];
    if (Date.parse(s[2]) > Date.parse(end)) end = s[2];
  }
  const meta = {
    source: CONSTELLATION_SOURCE,
    sourceUrl: CONSTELLATION_SOURCE_URL,
    fetchedAt,
    upstreamFetchedAt: options.upstreamFetchedAt ?? null,
    count: satellites.length,
    categories,
    epochRange: { start, end },
  };
  if (snapshot !== null) meta.snapshot = { via: snapshot.via, url: snapshot.url, sha256: snapshot.sha256 };
  if (skipped > 0 || duplicates > 0) meta.skipped = { invalid: skipped, duplicate: duplicates };
  return { version: CONSTELLATION_PAYLOAD_VERSION, meta, satellites };
}

/**
 * 驗證 payload 的結構與內部一致性；回傳錯誤字串陣列（空陣列表示通過）。
 * 不驗證 SGP4 數值本身（那是前端衛星.js 的工作），但會檢查欄位有限、軌道根數合理範圍、
 * 分組計數、NORAD 唯一性與曆元範圍一致。
 */
export function validateConstellationPayload(payload) {
  const errors = [];
  const fail = (msg) => errors.push(msg);
  if (!isPlainObject(payload)) return ["payload 必須是物件"];
  if (payload.version !== CONSTELLATION_PAYLOAD_VERSION) fail(`payload.version 應為 ${CONSTELLATION_PAYLOAD_VERSION}（實際 ${fmt(payload.version)}）`);
  const meta = payload.meta;
  if (!isPlainObject(meta)) return [...errors, "payload.meta 必須是物件"];
  if (typeof meta.source !== "string" || !meta.source.includes("CelesTrak")) fail("payload.meta.source 必須註明 CelesTrak");
  if (meta.sourceUrl !== CONSTELLATION_SOURCE_URL) fail(`payload.meta.sourceUrl 應為 ${fmt(CONSTELLATION_SOURCE_URL)}`);
  if (!isIso(meta.fetchedAt)) fail(`payload.meta.fetchedAt 必須是 UTC ISO 時間（實際 ${fmt(meta.fetchedAt)}）`);
  if (meta.upstreamFetchedAt !== null && !isIso(meta.upstreamFetchedAt)) fail(`payload.meta.upstreamFetchedAt 必須是 UTC ISO 時間或 null（實際 ${fmt(meta.upstreamFetchedAt)}）`);
  if (meta.snapshot !== undefined) {
    const s = meta.snapshot;
    if (!isPlainObject(s)) fail("payload.meta.snapshot 必須是物件");
    else {
      if (typeof s.via !== "string" || !s.via) fail("payload.meta.snapshot.via 必須是非空字串");
      if (typeof s.url !== "string" || !/^https?:\/\//.test(s.url)) fail("payload.meta.snapshot.url 必須是 http(s) 網址");
      if (typeof s.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(s.sha256)) fail("payload.meta.snapshot.sha256 必須是 64 位小寫十六進位");
    }
  }
  const count = meta.count;
  if (!Number.isInteger(count) || count < CONSTELLATION_MIN_COUNT) fail(`payload.meta.count 必須是 ≥ ${CONSTELLATION_MIN_COUNT} 的整數（實際 ${fmt(count)}）`);
  if (!Array.isArray(meta.categories) || meta.categories.length !== CONSTELLATION_CATEGORY_IDS.length) {
    fail(`payload.meta.categories 必須有 ${CONSTELLATION_CATEGORY_IDS.length} 組`);
  } else {
    let sum = 0;
    for (let i = 0; i < CONSTELLATION_CATEGORY_IDS.length; i++) {
      const c = meta.categories[i];
      if (!isPlainObject(c)) {
        fail(`payload.meta.categories[${i}] 必須是物件`);
        continue;
      }
      if (c.id !== CONSTELLATION_CATEGORY_IDS[i]) fail(`payload.meta.categories[${i}].id 應為 ${fmt(CONSTELLATION_CATEGORY_IDS[i])}（實際 ${fmt(c.id)}）`);
      if (!Number.isInteger(c.count) || c.count < 0) fail(`payload.meta.categories[${i}].count 必須是非負整數（實際 ${fmt(c.count)}）`);
      else sum += c.count;
    }
    if (sum !== count) fail(`payload.meta.categories 的計數總和 ${sum} 不等於 meta.count ${fmt(count)}`);
  }
  const er = meta.epochRange;
  if (!isPlainObject(er) || !isIso(er.start) || !isIso(er.end)) fail("payload.meta.epochRange 必須有合法的 UTC ISO start/end");
  else if (Date.parse(er.start) > Date.parse(er.end)) fail("payload.meta.epochRange.start 不可晚於 end");

  if (!Array.isArray(payload.satellites)) return [...errors, "payload.satellites 必須是陣列"];
  if (Number.isInteger(count) && payload.satellites.length !== count) fail(`payload.satellites 長度 ${payload.satellites.length} 不等於 meta.count ${count}`);
  const seen = new Set();
  const counts = new Array(CONSTELLATION_CATEGORY_IDS.length).fill(0);
  let startMs = Infinity;
  let endMs = -Infinity;
  let invalidRows = 0;
  for (let i = 0; i < payload.satellites.length; i++) {
    const r = payload.satellites[i];
    let rowError = null;
    if (!Array.isArray(r) || r.length !== 13) {
      rowError = "必須是 13 欄陣列";
    } else {
      const [name, noradId, epoch, meanMotion, ecc, inc, raan, argPeri, meanAnomaly, bstar, nDot, nDdot, categoryIndex] = r;
      if (typeof name !== "string" || !name.trim() || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) rowError = "name 不合法";
      else if (!Number.isSafeInteger(noradId) || noradId <= 0) rowError = "NORAD_CAT_ID 不合法";
      else if (!isIso(epoch)) rowError = "EPOCH 不是 UTC ISO 時間";
      else if (!Number.isFinite(meanMotion) || meanMotion <= 0 || meanMotion > 20) rowError = "MEAN_MOTION 超出合理範圍 (0, 20]";
      else if (!Number.isFinite(ecc) || ecc < 0 || ecc >= 1) rowError = "ECCENTRICITY 超出 [0, 1)";
      else if (!Number.isFinite(inc) || inc < 0 || inc > 180) rowError = "INCLINATION 超出 [0, 180]";
      else if (!Number.isFinite(raan) || raan < 0 || raan > 360) rowError = "RA_OF_ASC_NODE 超出 [0, 360]";
      else if (!Number.isFinite(argPeri) || argPeri < 0 || argPeri > 360) rowError = "ARG_OF_PERICENTER 超出 [0, 360]";
      else if (!Number.isFinite(meanAnomaly) || meanAnomaly < 0 || meanAnomaly > 360) rowError = "MEAN_ANOMALY 超出 [0, 360]";
      else if (!Number.isFinite(bstar) || !Number.isFinite(nDot) || !Number.isFinite(nDdot)) rowError = "BSTAR／MEAN_MOTION_DOT／MEAN_MOTION_DDOT 必須是有限數";
      else if (!Number.isInteger(categoryIndex) || categoryIndex < 0 || categoryIndex >= CONSTELLATION_CATEGORY_IDS.length) rowError = "categoryIndex 不合法";
      else if (seen.has(noradId)) rowError = `NORAD_CAT_ID 重複：${noradId}`;
      if (!rowError) {
        seen.add(noradId);
        counts[categoryIndex]++;
        const ms = Date.parse(epoch);
        if (ms < startMs) startMs = ms;
        if (ms > endMs) endMs = ms;
      }
    }
    if (rowError) {
      invalidRows++;
      if (invalidRows <= 8) fail(`payload.satellites[${i}] ${rowError}`);
    }
  }
  if (invalidRows > 8) fail(`payload.satellites 另有 ${invalidRows - 8} 列不合法（僅列出前 8 列）`);
  if (invalidRows === 0) {
    if (Array.isArray(meta.categories) && meta.categories.length === counts.length) {
      for (let i = 0; i < counts.length; i++) {
        if (meta.categories[i]?.count !== counts[i]) fail(`payload.meta.categories[${i}].count=${fmt(meta.categories[i]?.count)}，實際資料重算為 ${counts[i]}`);
      }
    }
    if (isPlainObject(er) && isIso(er.start) && isIso(er.end) && startMs !== Infinity) {
      if (startMs !== Date.parse(er.start) || endMs !== Date.parse(er.end)) fail("payload.meta.epochRange 與衛星列重算的曆元範圍不一致");
    }
  }
  if (meta.skipped !== undefined) {
    if (!isPlainObject(meta.skipped) || !Number.isInteger(meta.skipped.invalid) || meta.skipped.invalid < 0 || !Number.isInteger(meta.skipped.duplicate) || meta.skipped.duplicate < 0) {
      fail("payload.meta.skipped 必須含非負整數 invalid/duplicate");
    }
  }
  return errors;
}
