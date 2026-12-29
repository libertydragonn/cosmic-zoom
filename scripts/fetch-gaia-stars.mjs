// 擷取 ESA Gaia DR3 的 25–50 pc 近鄰星補充層（原型）。
//
// 選取（見 scripts/lib/gaia.mjs）：原始視差 20–40 mas、G ≥ 8、parallax_over_error > 20、
// ruwe < 1.4、BP−RP 與自行非空。這個子集與 HYG 的「V ≤ 6.5 或 d ≤ 25 pc」不重疊：
// HYG 繼續提供亮星、具名星、搜尋與 25 pc 內恆星；Gaia 只新增 25–50 pc 的暗星。
//
// 輸出：public/data/stars/gaia.bin（Float32，每顆 5 個值 x, y, z, absG, BP−RP）
//       public/data/stars/gaia.json（來源、查詢、選取條件、近似方法與筆數）
// 原始查詢回應快取在 data/raw/gaia/gaia-dr3-near25-50pc.csv，並記錄於 data/sources.json。
// 用法：node scripts/fetch-gaia-stars.mjs [--force]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  APP_DATA,
  PUBLIC_DATA,
  RAW_DIR,
  SOURCES_FILE,
  readJson,
  sourceInfo,
  writeJson,
} from "./lib/common.mjs";
import {
  GAIA_COLOR_METHOD,
  GAIA_COLUMNS,
  GAIA_CREDIT,
  GAIA_DISTANCE_METHOD,
  GAIA_EPOCH_METHOD,
  GAIA_EPOCH_JYEAR,
  GAIA_EXPECTED_COUNT,
  GAIA_FRAME,
  GAIA_LAYOUT,
  GAIA_LICENSE,
  GAIA_MAGNITUDE_METHOD,
  GAIA_PARALLAX_ZERO_POINT_MAS,
  GAIA_QUERY,
  GAIA_RAW_KEY,
  GAIA_SELECTION_ZH,
  GAIA_SOURCE,
  GAIA_TARGET_EPOCH_JYEAR,
  gaiaTapUrl,
} from "./lib/gaia.mjs";

const FORCE = process.argv.includes("--force");
const TAP_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 14;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const rawFile = join(RAW_DIR, GAIA_RAW_KEY);
const headerExpected = GAIA_COLUMNS.join(",");

function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length === 0) throw new Error("Gaia TAP 回應是空的");
  const header = lines[0].split(",").map((s) => s.trim());
  if (header.join(",") !== headerExpected) {
    throw new Error(`Gaia TAP 回應的 CSV 表頭不符：${header.join(",").slice(0, 200)}`);
  }
  return lines.slice(1);
}

/**
 * 取得（或讀取快取的）Gaia CSV。同步 TAP 在尖峰時常回 503，因此自行重試並在成功
 * 解析後才寫入 raw 與 sources.json；若已有快取且未加 --force，完全不連網。
 */
async function loadCsv() {
  if (existsSync(rawFile) && !FORCE) {
    console.log(`使用快取 data/raw/${GAIA_RAW_KEY}（加 --force 可重新查詢）`);
    return readFileSync(rawFile, "utf8");
  }

  const url = gaiaTapUrl("csv");
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      console.log(`查詢 Gaia TAP（第 ${attempt}/${MAX_ATTEMPTS} 次；可能因 Archive 佇列而重試）…`);
      const res = await fetch(url, {
        headers: {
          Accept: "text/csv",
          "User-Agent": "astro-viewer-data-script/1.0 (cosmic-zoom Gaia prototype)",
        },
        signal: AbortSignal.timeout(TAP_TIMEOUT_MS),
      });
      if (!res.ok) {
        const body = (await res.text()).replace(/\s+/g, " ").slice(0, 180);
        const err = new Error(`HTTP ${res.status} ${res.statusText}${body ? `：${body}` : ""}`);
        err.status = res.status;
        throw err;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      const text = buf.toString("utf8");
      // 先驗證表頭與資料列，避免把 HTML 錯誤頁或截斷的回應寫進快取。
      const dataLines = parseCsv(text);
      if (dataLines.length === 0) throw new Error("Gaia TAP 回應沒有資料列");

      mkdirSync(join(RAW_DIR, "gaia"), { recursive: true });
      writeFileSync(rawFile, buf);
      const sources = existsSync(SOURCES_FILE) ? JSON.parse(readFileSync(SOURCES_FILE, "utf8")) : {};
      sources[GAIA_RAW_KEY] = {
        url,
        retrievedAt: new Date().toISOString(),
        bytes: buf.length,
        sha256: createHash("sha256").update(buf).digest("hex"),
      };
      writeFileSync(SOURCES_FILE, JSON.stringify(sources, null, 2) + "\n");
      console.log(`已下載 ${dataLines.length} 列、${buf.length} bytes，來源記錄寫入 data/sources.json`);
      return text;
    } catch (err) {
      lastErr = err;
      const status = err.status;
      const retryable = status === undefined || status === 429 || status >= 500;
      if (!retryable || attempt === MAX_ATTEMPTS) break;
      const wait = Math.min(30000, 3000 * attempt) + Math.floor(Math.random() * 1500);
      console.log(`  ${err.message.slice(0, 160)}；${(wait / 1000).toFixed(1)} 秒後重試`);
      await sleep(wait);
    }
  }
  throw new Error(`Gaia TAP 查詢失敗（已嘗試 ${MAX_ATTEMPTS} 次）：${lastErr?.message}`);
}

const solar = await readJson(join(APP_DATA, "solar-system.json"));
const OBL = (solar.constants.obliquityDeg * Math.PI) / 180;
const AU_KM = solar.constants.auKm;
const PC_KM = (AU_KM * 648000) / Math.PI; // IAU 2015 B2
const LY_KM = 299792.458 * 86400 * 365.25; // IAU 光年定義
const LY_PER_PC = PC_KM / LY_KM;
const DEG = Math.PI / 180;
const DT_YEARS = GAIA_TARGET_EPOCH_JYEAR - GAIA_EPOCH_JYEAR; // -16 年

const text = await loadCsv();
const dataLines = parseCsv(text);
const rows = [];
const seenIds = new Set();
for (let n = 0; n < dataLines.length; n++) {
  const cols = dataLines[n].split(",").map((s) => s.trim());
  if (cols.length !== GAIA_COLUMNS.length) throw new Error(`Gaia CSV 第 ${n + 2} 列欄位數錯誤（${cols.length}）`);
  const [sourceId, ra, dec, parallax, parallaxOverError, gMag, bpRp, pmra, pmdec, ruwe] = cols;
  // source_id 是 64 位整數（可達 5.8e18），超過 JS 安全整數範圍；只用字串去重／排序，不轉 Number。
  if (!/^\d+$/.test(sourceId)) throw new Error(`Gaia CSV 第 ${n + 2} 列 source_id 不合法：${sourceId}`);
  if (seenIds.has(sourceId)) throw new Error(`Gaia CSV 第 ${n + 2} 列 source_id 重複：${sourceId}`);
  seenIds.add(sourceId);
  const vals = { ra: Number(ra), dec: Number(dec), parallax: Number(parallax), parallaxOverError: Number(parallaxOverError), gMag: Number(gMag), bpRp: Number(bpRp), pmra: Number(pmra), pmdec: Number(pmdec), ruwe: Number(ruwe) };
  if (!Object.values(vals).every(Number.isFinite)) throw new Error(`Gaia CSV 第 ${n + 2} 列含非有限值：${dataLines[n].slice(0, 200)}`);
  if (!(vals.parallax > 20 && vals.parallax <= 40)) throw new Error(`Gaia CSV 第 ${n + 2} 列視差 ${vals.parallax} 不在 20–40 mas`);
  if (!(vals.parallaxOverError > 20)) throw new Error(`Gaia CSV 第 ${n + 2} 列 parallax_over_error ${vals.parallaxOverError} 未大於 20`);
  if (!(vals.ruwe < 1.4)) throw new Error(`Gaia CSV 第 ${n + 2} 列 ruwe ${vals.ruwe} 未小於 1.4`);
  if (!(vals.gMag >= 8)) throw new Error(`Gaia CSV 第 ${n + 2} 列 G ${vals.gMag} 小於 8`);
  rows.push({ sourceId, ...vals });
}

if (rows.length !== GAIA_EXPECTED_COUNT) {
  throw new Error(
    `Gaia 查詢回傳 ${rows.length} 列，與預期的 ${GAIA_EXPECTED_COUNT} 列不同。` +
      "DR3 應已凍結；若你刻意修改查詢，請同步更新 scripts/lib/gaia.mjs 的 GAIA_EXPECTED_COUNT 與 README／check-data。",
  );
}

rows.sort((a, b) => a.gMag - b.gMag || (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0));

const buf = new Float32Array(rows.length * 5);
let minDpc = Infinity;
let maxDpc = -Infinity;
let minAbsG = Infinity;
let maxAbsG = -Infinity;
let minBpRp = Infinity;
let maxBpRp = -Infinity;

rows.forEach((s, i) => {
  // 1) Gaia DR3 的 ra/dec 在 J2016.0；以自行線性傳播到 J2000.0。
  const decRad0 = s.dec * DEG;
  const dec0 = s.dec + (s.pmdec * DT_YEARS) / 3_600_000; // deg
  const ra0 = s.ra + (s.pmra * DT_YEARS) / (Math.cos(decRad0) * 3_600_000); // deg
  const raRad = ra0 * DEG;
  const decRad = dec0 * DEG;
  // 2) ICRS 赤道單位向量 → J2000 黃道；套用 DR3 全域視差零點近似修正後反演距離。
  const eq = [Math.cos(decRad) * Math.cos(raRad), Math.cos(decRad) * Math.sin(raRad), Math.sin(decRad)];
  const ecl = [
    eq[0],
    Math.cos(OBL) * eq[1] + Math.sin(OBL) * eq[2],
    -Math.sin(OBL) * eq[1] + Math.cos(OBL) * eq[2],
  ];
  const parallaxCorr = s.parallax + GAIA_PARALLAX_ZERO_POINT_MAS;
  const dPc = 1000 / parallaxCorr;
  const dLy = dPc * LY_PER_PC;
  const absG = s.gMag - 5 * Math.log10(dPc / 10);
  const vals = [ecl[0] * dLy, ecl[1] * dLy, ecl[2] * dLy, absG, s.bpRp];
  if (!vals.every(Number.isFinite)) throw new Error(`Gaia 第 ${i} 顆轉換後出現非有限值：${vals.join(", ")}`);
  buf.set(vals, i * 5);
  minDpc = Math.min(minDpc, dPc);
  maxDpc = Math.max(maxDpc, dPc);
  minAbsG = Math.min(minAbsG, absG);
  maxAbsG = Math.max(maxAbsG, absG);
  minBpRp = Math.min(minBpRp, s.bpRp);
  maxBpRp = Math.max(maxBpRp, s.bpRp);
});

const outDir = join(PUBLIC_DATA, "stars");
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "gaia.bin"), Buffer.from(buf.buffer));
const retrievedAt = (await sourceInfo(GAIA_RAW_KEY))?.retrievedAt;
if (!retrievedAt) throw new Error("data/sources.json 缺少 gaia/gaia-dr3-near25-50pc.csv；請加 --force 重新查詢");

await writeJson(join(outDir, "gaia.json"), {
  generatedBy: "scripts/fetch-gaia-stars.mjs",
  source: GAIA_SOURCE,
  credit: GAIA_CREDIT,
  license: GAIA_LICENSE,
  retrievedAt,
  rawSourceKey: GAIA_RAW_KEY,
  query: GAIA_QUERY,
  selection: GAIA_SELECTION_ZH,
  count: rows.length,
  expectedCount: GAIA_EXPECTED_COUNT,
  layout: GAIA_LAYOUT,
  frame: GAIA_FRAME,
  sort: "phot_g_mean_mag ascending, source_id ascending",
  referenceEpoch: `J${GAIA_TARGET_EPOCH_JYEAR.toFixed(1)}`,
  gaiaEpoch: `J${GAIA_EPOCH_JYEAR.toFixed(1)}`,
  epochMethod: GAIA_EPOCH_METHOD,
  distanceMethod: GAIA_DISTANCE_METHOD,
  magnitudeMethod: GAIA_MAGNITUDE_METHOD,
  colorMethod: GAIA_COLOR_METHOD,
  extinctionCorrected: false,
  bailerJonesUsed: false,
  completenessNote:
    "原型只收 25–50 pc、G ≥ 8 的高品質視差子集；V ≤ 6.5 的亮星與 25 pc 內已知距離的恆星仍由 HYG 提供（Gaia 未重複收錄）。50 pc 以外與 G < 8 的 Gaia 星尚未收錄。",
  ranges: {
    distancePc: [Number(minDpc.toFixed(3)), Number(maxDpc.toFixed(3))],
    absG: [Number(minAbsG.toFixed(3)), Number(maxAbsG.toFixed(3))],
    bpRp: [Number(minBpRp.toFixed(3)), Number(maxBpRp.toFixed(3))],
  },
});

console.log(
  `Gaia 補充層：${rows.length} 顆；距離 ${minDpc.toFixed(2)}–${maxDpc.toFixed(2)} pc；` +
    `absG ${minAbsG.toFixed(2)}–${maxAbsG.toFixed(2)}；BP−RP ${minBpRp.toFixed(2)}–${maxBpRp.toFixed(2)}`,
);
console.log(`寫入 ${join("public/data/stars/gaia.bin")}（${buf.byteLength} bytes）與 public/data/stars/gaia.json`);
