// 資料完整性檢查：在乾淨 checkout 上以純 Node（不連網、不依賴 data/raw、不安裝套件）核對
// 所有已提交的資料檔、二進位佈局、交叉參照、貼圖尺寸與來源雜湊。
//
// 用法：node scripts/check-data.mjs [--root <專案根目錄>]
// 全部通過 exit 0；只要有任一問題就列出檔案／路徑、期望與實際，最後 exit 1。
//
// 注意：這支腳本只讀檔，不修改任何資料。data/raw 被 .gitignore 忽略、CI 不會有，
// 因此不檢查 raw 快取；改為驗證已提交的 data/validation/horizons 快照與 data/sources.json 一致。
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GAIA_COLOR_METHOD,
  GAIA_CREDIT,
  GAIA_DISTANCE_METHOD,
  GAIA_DISTANCE_PC_RANGE,
  GAIA_EPOCH_METHOD,
  GAIA_EXPECTED_COUNT,
  GAIA_FRAME,
  GAIA_LAYOUT,
  GAIA_LICENSE,
  GAIA_LY_PER_PC,
  GAIA_MAGNITUDE_METHOD,
  GAIA_QUERY,
  GAIA_RAW_KEY,
  GAIA_SELECTION_ZH,
  GAIA_SOURCE,
  gaiaTapUrl,
} from "./lib/gaia.mjs";
import {
  CONSTELLATION_SNAPSHOT_KEY,
  CONSTELLATION_SNAPSHOT_URL,
  CONSTELLATION_SNAPSHOT_VIA,
  CONSTELLATION_SOURCE_URL,
  validateConstellationPayload,
} from "../netlify/lib/constellations-core.js";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// 目前資料集的規模（與 README 及資料原則一致）。資料重新擷取而數量改變時，請同步更新這裡與文件。
const EXPECTED = Object.freeze({
  planets: 8,
  dwarfPlanets: 9,
  moons: 169,
  moonSystems: 7,
  texturedBodies: 23,
  spacecraft: 24,
  deepSpacecraft: 13,
  earthSpacecraft: 11,
  mainbelt: 12000,
  tno: 8332,
  stars: 11389,
  namedStars: 3054,
});

const MOON_SYSTEMS = ["earth", "mars", "jupiter", "saturn", "uranus", "neptune", "pluto"];
const PLANETS = new Set(["mercury", "venus", "earth", "mars", "jupiter", "saturn", "uranus", "neptune"]);
const SMALLBODY_COLUMNS = ["a", "e", "i", "node", "argPeri", "meanAnomaly", "meanMotion"];

// ───────────────────────────── 命令列與錯誤收集 ─────────────────────────────

function usage() {
  console.log("用法：node scripts/check-data.mjs [--root <專案根目錄>]\n預設檢查目前儲存庫；--root 可指向用來測試突變的複本。");
}

function parseRoot(argv) {
  let root = DEFAULT_ROOT;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      usage();
      process.exit(0);
    }
    if (arg === "--root") {
      const value = argv[++i];
      if (!value) throw new Error("--root 需要一個目錄路徑");
      root = resolve(value);
    } else if (arg.startsWith("--root=")) {
      root = resolve(arg.slice("--root=".length));
    } else {
      throw new Error(`未知的參數：${arg}`);
    }
  }
  return root;
}

let root;
try {
  root = parseRoot(process.argv.slice(2));
} catch (err) {
  console.error(`✗ ${err.message}`);
  usage();
  process.exit(2);
}

const errors = [];
const sections = [];
let checks = 0;

function ok(condition, message) {
  checks += 1;
  if (!condition) errors.push(message);
  return !!condition;
}

function fail(message) {
  checks += 1;
  errors.push(message);
}

function section(name, fn) {
  const firstError = errors.length;
  const firstCheck = checks;
  try {
    fn();
  } catch (err) {
    fail(`[${name}] 檢查時發生未預期例外：${err?.stack ?? err}`);
  }
  sections.push({ name, checks: checks - firstCheck, errors: errors.slice(firstError) });
}

const fmt = (value) => {
  if (typeof value === "number") return Object.is(value, -0) ? "-0" : String(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null || value === undefined || typeof value !== "object") return String(value);
  try {
    const s = JSON.stringify(value);
    return s.length > 200 ? `${s.slice(0, 197)}...` : s;
  } catch {
    return String(value);
  }
};

function plainObject(value, label) {
  return ok(value !== null && typeof value === "object" && !Array.isArray(value), `${label} 必須是物件（實際 ${fmt(value)}）`);
}

function arrayOf(value, label, { min = 0 } = {}) {
  return ok(Array.isArray(value) && value.length >= min, `${label} 必須是陣列${min ? `（至少 ${min} 項）` : ""}（實際 ${fmt(value)}）`);
}

function nonEmptyString(value, label) {
  return ok(typeof value === "string" && value.trim().length > 0, `${label} 必須是非空字串（實際 ${fmt(value)}）`);
}

function nullableString(value, label) {
  return ok(value === null || typeof value === "string", `${label} 必須是字串或 null（實際 ${fmt(value)}）`);
}

function finite(value, label, { integer = false, min, max, exclusiveMin, exclusiveMax } = {}) {
  if (!ok(typeof value === "number" && Number.isFinite(value), `${label} 必須是有限數（實際 ${fmt(value)}）`)) return false;
  const requirements = [];
  let valid = true;
  if (integer && !Number.isInteger(value)) {
    valid = false;
    requirements.push("整數");
  }
  if (min !== undefined && !(value >= min)) {
    valid = false;
    requirements.push(`≥ ${min}`);
  }
  if (max !== undefined && !(value <= max)) {
    valid = false;
    requirements.push(`≤ ${max}`);
  }
  if (exclusiveMin !== undefined && !(value > exclusiveMin)) {
    valid = false;
    requirements.push(`> ${exclusiveMin}`);
  }
  if (exclusiveMax !== undefined && !(value < exclusiveMax)) {
    valid = false;
    requirements.push(`< ${exclusiveMax}`);
  }
  if (!valid) fail(`${label} 超出範圍：實際 ${fmt(value)}，要求 ${requirements.join("、")}`);
  return valid;
}

/** 與 finite() 相同，但回傳數值本身（無效時回傳 NaN），供後續直接計算使用。 */
function finiteValue(value, label, options) {
  return finite(value, label, options) ? value : NaN;
}

function optionalFinite(value, label, options) {
  if (value === null) {
    checks += 1;
    return true;
  }
  return finite(value, label, options);
}

function isoTimestamp(value, label) {
  const valid =
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) &&
    !Number.isNaN(Date.parse(value));
  return ok(valid, `${label} 必須是 UTC ISO-8601 時間（實際 ${fmt(value)}）`);
}

function relativePath(value, label) {
  const valid =
    typeof value === "string" &&
    value.length > 0 &&
    !value.startsWith("/") &&
    !/^[A-Za-z]:/.test(value) &&
    !value.replace(/\\/g, "/").split("/").includes("..");
  return ok(valid, `${label} 必須是專案內的相對路徑（實際 ${fmt(value)}）`);
}

function loadJson(rel) {
  const file = join(root, rel);
  if (!ok(existsSync(file), `缺少必要檔案 ${rel}`)) return null;
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    fail(`無法讀取 ${rel}：${err.message}`);
    return null;
  }
  try {
    const value = JSON.parse(text);
    checks += 1;
    return value;
  } catch (err) {
    fail(`${rel} 不是合法的 JSON：${err.message}`);
    return null;
  }
}

function readBinary(rel) {
  const file = join(root, rel);
  if (!ok(existsSync(file) && statSync(file).isFile(), `缺少必要檔案 ${rel}`)) return null;
  try {
    const buf = readFileSync(file);
    checks += 1;
    return buf;
  } catch (err) {
    fail(`無法讀取 ${rel}：${err.message}`);
    return null;
  }
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function directoryFiles(rel) {
  const dir = join(root, rel);
  if (!ok(existsSync(dir) && statSync(dir).isDirectory(), `缺少目錄 ${rel}`)) return null;
  const entries = readdirSync(dir, { withFileTypes: true });
  const bad = entries.filter((e) => !e.isFile()).map((e) => e.name);
  ok(bad.length === 0, `${rel} 只能包含一般檔案；發現 ${bad.map(fmt).join("、") || "（無）"}`);
  return entries.filter((e) => e.isFile()).map((e) => e.name).sort();
}

function sameFileSet(label, actual, expected) {
  const have = new Set(actual);
  const want = new Set(expected);
  const missing = [...want].filter((f) => !have.has(f));
  const extra = [...have].filter((f) => !want.has(f));
  ok(missing.length === 0 && extra.length === 0, `${label} 不一致：缺少 [${missing.join(", ")}]，多出 [${extra.join(", ")}]`);
}

function approx(actual, expected, label, relativeTolerance = 1e-6) {
  const tolerance = relativeTolerance * Math.max(1, Math.abs(expected));
  return ok(
    typeof actual === "number" && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${label} 不一致：索引值 ${fmt(actual)}，由二進位資料重算為 ${fmt(expected)}（差 ${fmt(Math.abs(actual - expected))}，容許 ${fmt(tolerance)}）`,
  );
}

function near(actual, expected, label, tolerance) {
  return ok(
    typeof actual === "number" && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${label} 不一致：實際 ${fmt(actual)}，期望 ${fmt(expected)}（容許誤差 ${fmt(tolerance)}）`,
  );
}

// ───────────────────────────── 共用：驗證來源紀錄 ─────────────────────────────

let sources = null;

function checkSourceRecord(key, rec) {
  const label = `data/sources.json["${key}"]`;
  if (!plainObject(rec, label)) return;
  if (nonEmptyString(rec.url, `${label}.url`)) {
    let url = null;
    try {
      url = new URL(rec.url);
    } catch {
      // 下方 ok 會回報
    }
    ok(url && (url.protocol === "https:" || url.protocol === "http:"), `${label}.url 不是合法的 http(s) 網址：${fmt(rec.url)}`);
  }
  isoTimestamp(rec.retrievedAt, `${label}.retrievedAt`);
  finite(rec.bytes, `${label}.bytes`, { integer: true, min: 1 });
  ok(typeof rec.sha256 === "string" && /^[0-9a-f]{64}$/.test(rec.sha256), `${label}.sha256 必須是 64 位小寫十六進位（實際 ${fmt(rec.sha256)}）`);
}

section("來源紀錄 data/sources.json", () => {
  sources = loadJson("data/sources.json");
  if (!plainObject(sources, "data/sources.json")) {
    sources = null;
    return;
  }
  const entries = Object.entries(sources);
  ok(entries.length > 0, "data/sources.json 必須至少有一筆來源紀錄");
  for (const [key, rec] of entries) {
    ok(
      typeof key === "string" && key.length > 0 && !key.startsWith("/") && !key.includes("\\") && !key.split("/").includes(".."),
      `data/sources.json 的來源鍵不合法：${fmt(key)}`,
    );
    checkSourceRecord(key, rec);
  }
  ok(entries.some(([key]) => key.startsWith("validate/")), "data/sources.json 沒有任何 validate/ 參考星曆紀錄");
});

section("Horizons 驗證快照 data/validation/horizons", () => {
  const dirRel = "data/validation/horizons";
  const files = directoryFiles(dirRel);
  if (!files) return;
  if (!sources) {
    fail("無法檢查快照：data/sources.json 未成功載入");
    return;
  }
  const validateKeys = Object.keys(sources).filter((key) => key.startsWith("validate/"));
  const expected = validateKeys.map((key) => key.slice("validate/".length));
  ok(validateKeys.length > 0, "data/sources.json 沒有任何 validate/ 快照紀錄");
  sameFileSet(`${dirRel} 與 data/sources.json 的 validate/ 條目`, files, expected);
  for (const name of expected) {
    const rel = `${dirRel}/${name}`;
    const rec = sources[`validate/${name}`];
    if (!existsSync(join(root, rel))) continue; // 已由 sameFileSet 回報
    if (!rec) continue;
    const buf = readBinary(rel);
    if (!buf) continue;
    ok(buf.length === rec.bytes, `${rel} 大小不符：實際 ${buf.length} bytes，sources.json 記錄 ${fmt(rec.bytes)}`);
    const digest = sha256(buf);
    ok(digest === rec.sha256, `${rel} SHA-256 不符：實際 ${digest}，sources.json 記錄 ${fmt(rec.sha256)}`);
  }
});

// ───────────────────────────── 太陽系、行星與矮行星 ─────────────────────────────

let solar = null;
const solarById = new Map();

function checkElementPair(table, label, { planet = false } = {}) {
  if (!plainObject(table, label)) return;
  const keys = planet ? ["a", "e", "I", "L", "peri", "node"] : ["a", "e", "i", "node", "argPeri", "meanAnomaly", "meanMotionDegPerDay"];
  for (const key of keys) {
    const value = table[key];
    if (planet) {
      if (!arrayOf(value, `${label}.${key}`)) continue;
      ok(value.length === 2, `${label}.${key} 必須是 [常數, 每世紀變率] 兩項（實際長度 ${value.length}）`);
      value.forEach((v, i) => finite(v, `${label}.${key}[${i}]`));
      if (key === "a" && finite(value[0], `${label}.a[0]`)) ok(value[0] > 0, `${label}.a[0] 必須為正（實際 ${fmt(value[0])}）`);
      if (key === "e" && finite(value[0], `${label}.e[0]`)) ok(value[0] >= 0 && value[0] < 1, `${label}.e[0] 必須在 [0, 1)（實際 ${fmt(value[0])}）`);
      // 地球的短週期表 I[0] 是 −0.00001531°（黃道面微小負傾角），故下界容許 −1°。
      if (key === "I" && finite(value[0], `${label}.I[0]`)) ok(value[0] >= -1 && value[0] <= 180, `${label}.I[0] 必須在 [-1, 180] 度（實際 ${fmt(value[0])}）`);
    } else {
      finite(value, `${label}.${key}`);
    }
  }
}

function checkMissingRecords(missing, label, lookup, { fields }) {
  if (!arrayOf(missing, label)) return;
  const seen = new Set();
  for (let i = 0; i < missing.length; i++) {
    const entry = missing[i];
    const at = `${label}[${i}]`;
    if (!plainObject(entry, at)) continue;
    nonEmptyString(entry.body, `${at}.body`);
    nonEmptyString(entry.field, `${at}.field`);
    nonEmptyString(entry.reason, `${at}.reason`);
    const id = `${entry.body}\u0000${entry.field}`;
    ok(!seen.has(id), `${at} 重複列出 ${fmt(entry.body)} 的 ${fmt(entry.field)}`);
    seen.add(id);
    const body = lookup.get(entry.body);
    if (!body) {
      fail(`${at}.body 指向不存在的天體：${fmt(entry.body)}`);
      continue;
    }
    ok(fields.has(entry.field), `${at}.field 不是可缺漏的欄位：${fmt(entry.field)}`);
    if (fields.has(entry.field)) {
      ok(Object.prototype.hasOwnProperty.call(body, entry.field) && body[entry.field] === null, `${at} 宣稱 ${entry.body} 缺 ${entry.field}，但資料中的值不是 null`);
    }
  }
  return seen;
}

section("太陽系資料 app/data/solar-system.json", () => {
  solar = loadJson("app/data/solar-system.json");
  if (!plainObject(solar, "app/data/solar-system.json")) {
    solar = null;
    return;
  }
  solarById.clear();

  if (nonEmptyString(solar.generatedBy, "solar-system.generatedBy")) {
    relativePath(solar.generatedBy, "solar-system.generatedBy");
    ok(existsSync(join(root, solar.generatedBy)), `solar-system.generatedBy 指向不存在的腳本：${solar.generatedBy}`);
  }

  if (plainObject(solar.retrieved, "solar-system.retrieved")) {
    for (const [key, at] of Object.entries(solar.retrieved)) {
      isoTimestamp(at, `solar-system.retrieved["${key}"]`);
      if (sources) {
        ok(Object.prototype.hasOwnProperty.call(sources, key), `solar-system.retrieved 的來源 ${fmt(key)} 不在 data/sources.json`);
        if (sources[key]) ok(at === sources[key].retrievedAt, `solar-system.retrieved["${key}"] 與 data/sources.json 的擷取時間不一致（${fmt(at)} vs ${fmt(sources[key].retrievedAt)}）`);
      }
    }
  }

  if (plainObject(solar.constants, "solar-system.constants")) {
    const c = solar.constants;
    finite(c.auKm, "solar-system.constants.auKm", { exclusiveMin: 0 });
    finite(c.obliquityDeg, "solar-system.constants.obliquityDeg", { min: 0, exclusiveMax: 90 });
    for (const key of ["elementsShortValidYears", "elementsLongValidYears"]) {
      const v = c[key];
      if (arrayOf(v, `solar-system.constants.${key}`)) {
        ok(v.length === 2, `solar-system.constants.${key} 必須是 [起, 迄] 兩項（實際 ${v.length}）`);
        v.forEach((x, i) => finite(x, `solar-system.constants.${key}[${i}]`));
        if (v.length === 2 && v.every(Number.isFinite)) ok(v[0] < v[1], `solar-system.constants.${key} 的起始年必須小於結束年（${fmt(v)}）`);
      }
    }
    const short = c.elementsShortValidYears;
    const long = c.elementsLongValidYears;
    if (Array.isArray(short) && Array.isArray(long) && short.every(Number.isFinite) && long.every(Number.isFinite)) {
      ok(short[0] >= long[0] && short[1] <= long[1], `solar-system 的短週期根數有效範圍必須落在長週期範圍內（short ${fmt(short)}、long ${fmt(long)}）`);
    }
  }

  const sun = solar.sun;
  if (plainObject(sun, "solar-system.sun")) {
    nonEmptyString(sun.id, "solar-system.sun.id");
    nonEmptyString(sun.en, "solar-system.sun.en");
    nonEmptyString(sun.zh, "solar-system.sun.zh");
    ok(sun.id === "sun", `solar-system.sun.id 必須是 "sun"（實際 ${fmt(sun.id)}）`);
    ok(sun.kind === "star", `solar-system.sun.kind 必須是 "star"（實際 ${fmt(sun.kind)}）`);
    finite(sun.naifId, "solar-system.sun.naifId", { integer: true, min: 1 });
    ok(sun.naifId === 10, `solar-system.sun.naifId 應為 10（實際 ${fmt(sun.naifId)}）`);
    finite(sun.gm, "solar-system.sun.gm", { exclusiveMin: 0 });
    if (plainObject(sun.phys, "solar-system.sun.phys")) {
      finite(sun.phys.meanRadiusKm, "solar-system.sun.phys.meanRadiusKm", { exclusiveMin: 0 });
      optionalFinite(sun.phys.massKg, "solar-system.sun.phys.massKg", { exclusiveMin: 0 });
    }
    solarById.set(sun.id, { ...sun, kind: "sun", label: "Sun" });
  }

  const addBody = (rec, label, kind) => {
    if (!plainObject(rec, label)) return null;
    const id = rec.id;
    const name = nonEmptyString(id, `${label}.id`) ? `${label}（${id}）` : label;
    const displayPrefix = `${label.replace(/\[\d+\]$/, "")}[${id ?? "?"}]`;
    if (nonEmptyString(id, `${label}.id`)) {
      ok(!solarById.has(id), `${displayPrefix}.id 重複：${fmt(id)}`);
      solarById.set(id, { ...rec, kind, label: id });
    }
    nonEmptyString(rec.en, `${displayPrefix}.en`);
    nonEmptyString(rec.zh, `${displayPrefix}.zh`);
    ok(rec.parent === "sun", `${displayPrefix}.parent 必須是 "sun"（實際 ${fmt(rec.parent)}）`);
    finite(rec.naifId ?? rec.spkId, `${displayPrefix}.${rec.naifId !== undefined ? "naifId" : "spkId"}`, { integer: true, min: 1 });
    if (kind === "planet") {
      ok(rec.kind === "planet", `${displayPrefix}.kind 必須是 "planet"（實際 ${fmt(rec.kind)}）`);
      nonEmptyString(rec.subtype, `${displayPrefix}.subtype`);
      nonEmptyString(rec.elementsFor, `${displayPrefix}.elementsFor`);
      if (plainObject(rec.elements, `${displayPrefix}.elements`)) {
        checkElementPair(rec.elements.short, `${displayPrefix}.elements.short`, { planet: true });
        checkElementPair(rec.elements.long, `${displayPrefix}.elements.long`, { planet: true });
      }
      if (plainObject(rec.phys, `${displayPrefix}.phys`)) {
        finite(rec.phys.meanRadiusKm, `${displayPrefix}.phys.meanRadiusKm`, { exclusiveMin: 0 });
        optionalFinite(rec.phys.massKg, `${displayPrefix}.phys.massKg`, { exclusiveMin: 0 });
        optionalFinite(rec.phys.densityGcm3, `${displayPrefix}.phys.densityGcm3`, { exclusiveMin: 0 });
        optionalFinite(rec.phys.geometricAlbedo, `${displayPrefix}.phys.geometricAlbedo`, { min: 0, max: 1 });
        if (arrayOf(rec.radiiKm, `${displayPrefix}.radiiKm`)) {
          ok(rec.radiiKm.length === 3, `${displayPrefix}.radiiKm 必須有 3 軸（實際長度 ${rec.radiiKm.length}）`);
          rec.radiiKm.forEach((v, i) => finite(v, `${displayPrefix}.radiiKm[${i}]`, { exclusiveMin: 0 }));
        }
      }
      optionalFinite(rec.gm, `${displayPrefix}.gm`, { exclusiveMin: 0 });
    } else {
      ok(rec.kind === "dwarf", `${displayPrefix}.kind 必須是 "dwarf"（實際 ${fmt(rec.kind)}）`);
      nonEmptyString(rec.designation, `${displayPrefix}.designation`);
      nonEmptyString(rec.status, `${displayPrefix}.status`);
      nonEmptyString(rec.orbitClass, `${displayPrefix}.orbitClass`);
      nonEmptyString(rec.physSource, `${displayPrefix}.physSource`);
      finite(rec.spkId, `${displayPrefix}.spkId`, { integer: true, min: 1 });
      if (plainObject(rec.elements, `${displayPrefix}.elements`)) {
        const e = rec.elements;
        finite(e.epochJd, `${displayPrefix}.elements.epochJd`, { min: 2000000 });
        finite(e.a, `${displayPrefix}.elements.a`, { exclusiveMin: 0 });
        finite(e.e, `${displayPrefix}.elements.e`, { min: 0, exclusiveMax: 1 });
        finite(e.i, `${displayPrefix}.elements.i`, { min: 0, max: 180 });
        finite(e.node, `${displayPrefix}.elements.node`);
        finite(e.argPeri, `${displayPrefix}.elements.argPeri`);
        finite(e.meanAnomaly, `${displayPrefix}.elements.meanAnomaly`);
        finite(e.meanMotionDegPerDay, `${displayPrefix}.elements.meanMotionDegPerDay`, { exclusiveMin: 0 });
        finite(e.periodDays, `${displayPrefix}.elements.periodDays`, { exclusiveMin: 0 });
      }
      if (plainObject(rec.phys, `${displayPrefix}.phys`)) {
        optionalFinite(rec.phys.meanRadiusKm, `${displayPrefix}.phys.meanRadiusKm`, { exclusiveMin: 0 });
        optionalFinite(rec.phys.massKg, `${displayPrefix}.phys.massKg`, { exclusiveMin: 0 });
        optionalFinite(rec.phys.densityGcm3, `${displayPrefix}.phys.densityGcm3`, { exclusiveMin: 0 });
        optionalFinite(rec.phys.geometricAlbedo, `${displayPrefix}.phys.geometricAlbedo`, { min: 0, max: 1 });
        // 逆行自轉（冥王星）用負值表示；只要求有限且非零。部分候選矮行星沒有 equatorialRadiusKm。
        if (rec.phys.rotationPeriodDays !== null && rec.phys.rotationPeriodDays !== undefined) {
          if (optionalFinite(rec.phys.rotationPeriodDays, `${displayPrefix}.phys.rotationPeriodDays`)) {
            ok(rec.phys.rotationPeriodDays !== 0, `${displayPrefix}.phys.rotationPeriodDays 不可為 0`);
          }
        }
        if (rec.phys.equatorialRadiusKm !== undefined) {
          optionalFinite(rec.phys.equatorialRadiusKm, `${displayPrefix}.phys.equatorialRadiusKm`, { exclusiveMin: 0 });
        }
      }
    }
    if (rec.pole !== undefined && rec.pole !== null) {
      if (plainObject(rec.pole, `${displayPrefix}.pole`)) {
        finite(rec.pole.raDeg, `${displayPrefix}.pole.raDeg`);
        finite(rec.pole.decDeg, `${displayPrefix}.pole.decDeg`, { min: -90, max: 90 });
        finite(rec.pole.rotationDegPerDay, `${displayPrefix}.pole.rotationDegPerDay`);
        ok(rec.pole.rotationDegPerDay !== 0, `${displayPrefix}.pole.rotationDegPerDay 不可為 0`);
      }
    }
    return rec;
  };

  if (arrayOf(solar.planets, "solar-system.planets")) {
    ok(solar.planets.length === EXPECTED.planets, `solar-system.planets 數量應為 ${EXPECTED.planets}（實際 ${solar.planets.length}）`);
    solar.planets.forEach((p, i) => addBody(p, `planets[${i}]`, "planet"));
  }
  if (arrayOf(solar.dwarfPlanets, "solar-system.dwarfPlanets")) {
    ok(solar.dwarfPlanets.length === EXPECTED.dwarfPlanets, `solar-system.dwarfPlanets 數量應為 ${EXPECTED.dwarfPlanets}（實際 ${solar.dwarfPlanets.length}）`);
    solar.dwarfPlanets.forEach((d, i) => addBody(d, `dwarfPlanets[${i}]`, "dwarf"));
  }

  // 缺漏清單必須與 phys 的 null 欄位雙向一致：不能漏報，也不能把有值的欄位列成缺漏。
  const lookup = new Map();
  for (const b of [...(solar.planets ?? []), ...(solar.dwarfPlanets ?? [])]) {
    if (b && typeof b.en === "string" && b.phys && typeof b.phys === "object") lookup.set(b.en, b.phys);
  }
  const solarMissingFields = new Set(["meanRadiusKm", "massKg", "gm", "densityGcm3", "geometricAlbedo", "rotationPeriodDays", "equatorialRadiusKm"]);
  const listed = checkMissingRecords(solar.missing, "solar-system.missing", lookup, { fields: solarMissingFields }) ?? new Set();
  for (const b of [...(solar.planets ?? []), ...(solar.dwarfPlanets ?? [])]) {
    if (!b || typeof b.en !== "string" || !b.phys || typeof b.phys !== "object") continue;
    for (const [field, value] of Object.entries(b.phys)) {
      if (value === null && solarMissingFields.has(field)) {
        ok(listed.has(`${b.en}\u0000${field}`), `solar-system.missing 漏列 ${b.en} 的 ${field}（phys.${field} 為 null）`);
      }
    }
  }
});

// ───────────────────────────── 衛星名錄與軌道資料 ─────────────────────────────

let moonIndex = null;
const moonById = new Map();
const moonByNaif = new Map();
const moonDisplayData = new Map(); // "Jupiter/Io" -> { gm, meanRadiusKm, discoveryYear, discoverer }

function checkMoonOrbit(orbit, label) {
  if (!plainObject(orbit, label)) return;
  finite(orbit.epochJd, `${label}.epochJd`, { min: 2000000 });
  finite(orbit.a, `${label}.a`, { exclusiveMin: 0 });
  finite(orbit.e, `${label}.e`, { min: 0, exclusiveMax: 1 });
  finite(orbit.i, `${label}.i`, { min: 0, max: 180 });
  finite(orbit.node, `${label}.node`);
  finite(orbit.argPeri, `${label}.argPeri`);
  finite(orbit.meanAnomaly, `${label}.meanAnomaly`);
  finite(orbit.meanAnomalyRate, `${label}.meanAnomalyRate`);
  ok(orbit.meanAnomalyRate !== 0, `${label}.meanAnomalyRate 不可為 0（無法推進相位）`);
  finite(orbit.nodeRate, `${label}.nodeRate`);
  finite(orbit.apsisRate, `${label}.apsisRate`);
  const poleRa = orbit.poleRaDeg;
  const poleDec = orbit.poleDecDeg;
  ok((poleRa === null) === (poleDec === null), `${label} 的 poleRaDeg 與 poleDecDeg 必須成對為 null 或數值（實際 ${fmt(poleRa)} / ${fmt(poleDec)}）`);
  if (poleRa !== null || poleDec !== null) {
    finite(poleRa, `${label}.poleRaDeg`);
    finite(poleDec, `${label}.poleDecDeg`, { min: -90, max: 90 });
  }
}

section("衛星名錄 app/data/moon-index.json", () => {
  moonIndex = loadJson("app/data/moon-index.json");
  if (!plainObject(moonIndex, "app/data/moon-index.json")) {
    moonIndex = null;
    return;
  }
  if (plainObject(moonIndex.retrievedAt, "moon-index.retrievedAt")) {
    const provenance = {
      elements: "jpl-sats-elem.html",
      physical: "jpl-sats-phys_par.html",
      discovery: "jpl-sats-discovery.html",
      pck: "naif-pck00011.tpc",
      horizons: "horizons-moons/301-c399.txt",
    };
    for (const [field, at] of Object.entries(moonIndex.retrievedAt)) {
      isoTimestamp(at, `moon-index.retrievedAt.${field}`);
      const sourceKey = provenance[field];
      if (sourceKey && sources) {
        ok(Object.prototype.hasOwnProperty.call(sources, sourceKey), `moon-index.retrievedAt.${field} 對應的來源 ${fmt(sourceKey)} 不在 data/sources.json`);
        if (sources[sourceKey]) {
          ok(at === sources[sourceKey].retrievedAt, `moon-index.retrievedAt.${field} 與 sources["${sourceKey}"] 的擷取時間不一致（${fmt(at)} vs ${fmt(sources[sourceKey].retrievedAt)}）`);
        }
      }
    }
  }
  if (!plainObject(moonIndex.systems, "moon-index.systems")) return;
  const systemKeys = Object.keys(moonIndex.systems).sort();
  ok(systemKeys.length === EXPECTED.moonSystems, `moon-index.systems 應有 ${EXPECTED.moonSystems} 個行星系（實際 ${systemKeys.length}）`);
  sameFileSet("moon-index.systems 的行星系", systemKeys, [...MOON_SYSTEMS].sort());
  let countSum = 0;
  for (const [planet, sys] of Object.entries(moonIndex.systems)) {
    const label = `moon-index.systems.${planet}`;
    if (!plainObject(sys, label)) continue;
    if (finite(sys.count, `${label}.count`, { integer: true, min: 0 })) countSum += sys.count;
    finite(sys.unnamedExcluded, `${label}.unnamedExcluded`, { integer: true, min: 0 });
    finite(sys.extentKm, `${label}.extentKm`, { exclusiveMin: 0 });
  }
  ok(countSum === EXPECTED.moons, `moon-index.systems 的衛星數總和應為 ${EXPECTED.moons}（實際 ${countSum}）`);
  if (arrayOf(moonIndex.moons, "moon-index.moons", { min: 1 })) {
    ok(moonIndex.moons.length === EXPECTED.moons, `moon-index.moons 應有 ${EXPECTED.moons} 筆（實際 ${moonIndex.moons.length}）`);
    const seen = new Set();
    for (let i = 0; i < moonIndex.moons.length; i++) {
      const m = moonIndex.moons[i];
      const label = `moon-index.moons[${i}]`;
      if (!plainObject(m, label)) continue;
      nonEmptyString(m.id, `${label}.id`);
      nonEmptyString(m.en, `${label}.en`);
      nullableString(m.zh, `${label}.zh`);
      ok(MOON_SYSTEMS.includes(m.planet), `${label}.planet 必須是已知行星系（實際 ${fmt(m.planet)}）`);
      if (typeof m.id === "string") {
        ok(!seen.has(m.id), `${label}.id 重複：${fmt(m.id)}`);
        seen.add(m.id);
      }
    }
  }
});

section("衛星資料 public/data/moons/*.json", () => {
  const dirRel = "public/data/moons";
  const files = directoryFiles(dirRel);
  if (!files) return;
  const expectedFiles = MOON_SYSTEMS.map((p) => `${p}.json`).sort();
  sameFileSet(`${dirRel} 的檔案`, files, expectedFiles);
  if (!moonIndex) {
    fail("無法完整交叉檢查衛星檔：moon-index.json 未成功載入");
    return;
  }
  const systems = moonIndex.systems ?? {};
  const indexById = new Map();
  for (const m of Array.isArray(moonIndex.moons) ? moonIndex.moons : []) {
    if (m && typeof m.id === "string") indexById.set(m.id, m);
  }
  const planetEn = new Map();
  for (const p of ["earth", "mars", "jupiter", "saturn", "uranus", "neptune", "pluto"]) {
    const fromSolar = solarById.get(p);
    planetEn.set(p, fromSolar?.en ?? p[0].toUpperCase() + p.slice(1));
  }
  const indexMissing = Array.isArray(moonIndex.missing) ? moonIndex.missing : [];
  const missingSet = new Set();
  for (let i = 0; i < indexMissing.length; i++) {
    const entry = indexMissing[i];
    const at = `moon-index.missing[${i}]`;
    if (!plainObject(entry, at)) continue;
    nonEmptyString(entry.body, `${at}.body`);
    nonEmptyString(entry.field, `${at}.field`);
    nonEmptyString(entry.reason, `${at}.reason`);
    missingSet.add(`${entry.body}\u0000${entry.field}`);
  }
  const allowedMissingFields = new Set(["gm", "meanRadiusKm", "discovery"]);
  for (const [display, d] of moonDisplayData) void display, void d; // 僅聲明用途：保留供除錯
  const allDisplay = new Set();
  let total = 0;

  for (const planet of MOON_SYSTEMS) {
    const rel = `${dirRel}/${planet}.json`;
    if (!files.includes(`${planet}.json`)) continue;
    const file = loadJson(rel);
    if (!plainObject(file, rel)) continue;
    ok(file.planet === planet, `${rel} 的 planet 應為 ${fmt(planet)}（實際 ${fmt(file.planet)}）`);
    nonEmptyString(file.source, `${rel}.source`);
    if (!arrayOf(file.moons, `${rel}.moons`)) continue;
    const sys = systems[planet];
    if (finite(file.unnamedExcluded, `${rel}.unnamedExcluded`, { integer: true, min: 0 }) && sys) {
      ok(file.unnamedExcluded === sys.unnamedExcluded, `${rel}.unnamedExcluded 與 moon-index 不一致（${file.unnamedExcluded} vs ${fmt(sys.unnamedExcluded)}）`);
    }
    if (sys) ok(file.moons.length === sys.count, `${rel}.moons 數量與 moon-index.systems.${planet}.count 不一致（${file.moons.length} vs ${fmt(sys.count)}）`);
    total += file.moons.length;
    let maxApoapsis = 0;
    for (let i = 0; i < file.moons.length; i++) {
      const m = file.moons[i];
      const label = `${rel}.moons[${i}]${m && typeof m.id === "string" ? `（${m.id}）` : ""}`;
      if (!plainObject(m, label)) continue;
      nonEmptyString(m.id, `${label}.id`);
      nonEmptyString(m.en, `${label}.en`);
      nullableString(m.zh, `${label}.zh`);
      if (nonEmptyString(m.id, `${label}.id`)) {
        ok(m.id.startsWith(`${planet}-`), `${label}.id 應以 "${planet}-" 開頭（實際 ${fmt(m.id)}）`);
        ok(!moonById.has(m.id), `${label}.id 重複：${fmt(m.id)}`);
        moonById.set(m.id, { ...m, planet });
      }
      if (finite(m.naifId, `${label}.naifId`, { integer: true, min: 1 })) {
        ok(!moonByNaif.has(m.naifId), `${label}.naifId 重複：${fmt(m.naifId)}`);
        moonByNaif.set(m.naifId, m.id);
      }
      const indexed = typeof m.id === "string" ? indexById.get(m.id) : undefined;
      if (indexed) {
        ok(indexed.planet === planet, `${label} 在 moon-index 的 planet 不一致（${fmt(indexed.planet)} vs ${fmt(planet)}）`);
        ok(indexed.en === m.en, `${label} 的 en 與 moon-index 不一致（${fmt(m.en)} vs ${fmt(indexed.en)}）`);
        ok(indexed.zh === m.zh, `${label} 的 zh 與 moon-index 不一致（${fmt(m.zh)} vs ${fmt(indexed.zh)}）`);
      } else if (typeof m.id === "string") {
        fail(`${label} 不存在於 moon-index.moons`);
      }
      optionalFinite(m.discoveryYear, `${label}.discoveryYear`, { integer: true, min: 1500, max: 2100 });
      nullableString(m.discoverer, `${label}.discoverer`);
      if (plainObject(m.mean, `${label}.mean`)) {
        nonEmptyString(m.mean.ephemeris, `${label}.mean.ephemeris`);
        nonEmptyString(m.mean.frame, `${label}.mean.frame`);
        nonEmptyString(m.mean.epoch, `${label}.mean.epoch`);
        finite(m.mean.a, `${label}.mean.a`, { exclusiveMin: 0 });
        finite(m.mean.e, `${label}.mean.e`, { min: 0, exclusiveMax: 1 });
        finite(m.mean.i, `${label}.mean.i`, { min: 0, max: 180 });
        finite(m.mean.periodDays, `${label}.mean.periodDays`, { exclusiveMin: 0 });
        // 0 代表 JPL 表未給進動週期（視為不進動）；只有負值才不合理。
        optionalFinite(m.mean.apsisPeriodYr, `${label}.mean.apsisPeriodYr`, { min: 0 });
        optionalFinite(m.mean.nodePeriodYr, `${label}.mean.nodePeriodYr`, { min: 0 });
        optionalFinite(m.mean.tiltDeg, `${label}.mean.tiltDeg`);
      }
      checkMoonOrbit(m.orbit, `${label}.orbit`);
      // 海王星有些衛星的 GM 在 JPL 表為 0（未知／小到無法測量），0 是合法值；null 才列入 DATA_GAPS。
      optionalFinite(m.gm, `${label}.gm`, { min: 0 });
      optionalFinite(m.meanRadiusKm, `${label}.meanRadiusKm`, { exclusiveMin: 0 });
      nullableString(m.radiusSource, `${label}.radiusSource`);
      if (m.radiiKm !== null) {
        if (arrayOf(m.radiiKm, `${label}.radiiKm`)) {
          ok(m.radiiKm.length === 3, `${label}.radiiKm 必須有 3 軸（實際長度 ${m.radiiKm.length}）`);
          m.radiiKm.forEach((v, j) => finite(v, `${label}.radiiKm[${j}]`, { exclusiveMin: 0 }));
        }
      }
      optionalFinite(m.densityGcm3, `${label}.densityGcm3`, { exclusiveMin: 0 });
      if (m.orbit && Number.isFinite(m.orbit.a) && Number.isFinite(m.orbit.e)) {
        maxApoapsis = Math.max(maxApoapsis, m.orbit.a * (1 + m.orbit.e));
      }

      const display = `${planetEn.get(planet) ?? planet}/${m.en}`;
      allDisplay.add(display);
      moonDisplayData.set(display, {
        gm: m.gm,
        meanRadiusKm: m.meanRadiusKm,
        discoveryYear: m.discoveryYear,
        discoverer: m.discoverer,
      });
      const gm = m.gm;
      const radius = m.meanRadiusKm;
      const noDiscovery = m.discoveryYear === null && m.discoverer === null;
      ok(!(gm === null) || missingSet.has(`${display}\u0000gm`), `moon-index.missing 漏列 ${display} 的 gm（gm 為 null）`);
      ok(!(radius === null) || missingSet.has(`${display}\u0000meanRadiusKm`), `moon-index.missing 漏列 ${display} 的 meanRadiusKm（meanRadiusKm 為 null）`);
      ok(!noDiscovery || missingSet.has(`${display}\u0000discovery`), `moon-index.missing 漏列 ${display} 的 discovery（發現資料為 null）`);
    }
    if (sys && Number.isFinite(sys.extentKm) && maxApoapsis > 0) {
      approx(sys.extentKm, maxApoapsis, `moon-index.systems.${planet}.extentKm（應等於最遠衛星的遠心點 a(1+e)）`, 1e-6);
    }
  }
  ok(total === EXPECTED.moons, `${dirRel} 的衛星總數應為 ${EXPECTED.moons}（實際 ${total}）`);

  // 缺漏清單反向檢查：每一筆都必須對應真實衛星且該欄位確實為 null。
  for (const entry of indexMissing) {
    if (!entry || typeof entry.body !== "string" || typeof entry.field !== "string") continue;
    const data = moonDisplayData.get(entry.body);
    if (!data) {
      fail(`moon-index.missing 指向不存在的衛星：${fmt(entry.body)}`);
      continue;
    }
    ok(allowedMissingFields.has(entry.field), `moon-index.missing 的欄位不在允許範圍：${fmt(entry.field)}`);
    if (entry.field === "gm") ok(data.gm === null, `moon-index.missing 列 ${entry.body} 缺 gm，但資料中的 gm 為 ${fmt(data.gm)}`);
    if (entry.field === "meanRadiusKm") ok(data.meanRadiusKm === null, `moon-index.missing 列 ${entry.body} 缺 meanRadiusKm，但資料中的值為 ${fmt(data.meanRadiusKm)}`);
    if (entry.field === "discovery") ok(data.discoveryYear === null && data.discoverer === null, `moon-index.missing 列 ${entry.body} 缺 discovery，但資料中仍有 discoveryYear/discoverer`);
  }
});

// ───────────────────────────── 貼圖與自轉模型 ─────────────────────────────

let textures = null;
let rotation = null;

function jpegSize(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let o = 2;
  while (o + 4 <= buf.length) {
    if (buf[o] !== 0xff) {
      o += 1;
      continue;
    }
    let marker = buf[o + 1];
    while (marker === 0xff) {
      o += 1;
      marker = buf[o + 1];
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      o += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break;
    if (o + 4 > buf.length) break;
    const length = buf.readUInt16BE(o + 2);
    if (length < 2) break;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      if (o + 9 > buf.length) return null;
      return { height: buf.readUInt16BE(o + 5), width: buf.readUInt16BE(o + 7) };
    }
    o += 2 + length;
  }
  return null;
}

function pngSize(buf) {
  if (buf.length < 24 || buf.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") return null;
  if (buf.subarray(12, 16).toString("ascii") !== "IHDR") return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function checkTextureFile(rec, label, refs) {
  if (!plainObject(rec, label)) return;
  if (nonEmptyString(rec.file, `${label}.file`)) {
    relativePath(rec.file, `${label}.file`);
    refs.add(rec.file);
    const rel = `public/${rec.file}`;
    const buf = readBinary(rel);
    const width = rec.width;
    const height = rec.height;
    finite(width, `${label}.width`, { integer: true, min: 1 });
    finite(height, `${label}.height`, { integer: true, min: 1 });
    if (!buf) return;
    ok(buf.length > 0, `${rel} 是空檔案`);
    const ext = rec.file.toLowerCase().split(".").pop();
    const dims = ext === "png" ? pngSize(buf) : ext === "jpg" || ext === "jpeg" ? jpegSize(buf) : null;
    if (!dims) {
      fail(`${rel} 不是可辨識的 ${ext === "png" ? "PNG" : "JPEG"} 圖檔，或檔案已損壞`);
      return;
    }
    if (Number.isInteger(width) && Number.isInteger(height)) {
      ok(dims.width === width && dims.height === height, `${rel} 實際尺寸 ${dims.width}×${dims.height} 與 textures.json 的 ${width}×${height} 不一致`);
    }
  }
}

section("表面貼圖 app/data/textures.json 與 public/textures", () => {
  textures = loadJson("app/data/textures.json");
  if (!plainObject(textures, "app/data/textures.json")) {
    textures = null;
    return;
  }
  if (nonEmptyString(textures.generatedBy, "textures.generatedBy")) {
    relativePath(textures.generatedBy, "textures.generatedBy");
    ok(existsSync(join(root, textures.generatedBy)), `textures.generatedBy 指向不存在的腳本：${textures.generatedBy}`);
  }
  nonEmptyString(textures.convention, "textures.convention");
  const refs = new Set();
  if (!plainObject(textures.bodies, "textures.bodies")) return;
  const bodyIds = Object.keys(textures.bodies);
  ok(bodyIds.length === EXPECTED.texturedBodies, `textures.bodies 應有 ${EXPECTED.texturedBodies} 個天體（實際 ${bodyIds.length}）`);
  ok(!("sun" in textures.bodies), "textures.bodies 不應包含沒有表面觀測影像的 sun");
  for (const id of bodyIds) {
    const b = textures.bodies[id];
    const label = `textures.bodies.${id}`;
    if (!plainObject(b, label)) continue;
    const solarBody = solarById.get(id);
    const moonBody = moonById.get(id);
    ok(!!(solarBody || moonBody), `${label} 指向不存在於 solar-system.json 或 moons/*.json 的天體 id：${fmt(id)}`);
    if (finite(b.naifId, `${label}.naifId`, { integer: true, min: 1 })) {
      if (solarBody && solarBody.kind !== "dwarf") ok(b.naifId === solarBody.naifId, `${label}.naifId=${b.naifId} 與 ${id} 的 naifId=${fmt(solarBody.naifId)} 不一致`);
      if (moonBody) ok(b.naifId === moonBody.naifId, `${label}.naifId=${b.naifId} 與衛星 ${id} 的 naifId=${fmt(moonBody.naifId)} 不一致`);
    }
    ok(b.lat === "planetocentric" || b.lat === "planetographic", `${label}.lat 必須是 planetocentric 或 planetographic（實際 ${fmt(b.lat)}）`);
    nonEmptyString(b.source, `${label}.source`);
    nonEmptyString(b.url, `${label}.url`);
    if (b.unimagedFraction !== undefined) optionalFinite(b.unimagedFraction, `${label}.unimagedFraction`, { min: 0, max: 1 });
    checkTextureFile(b, label, refs);
    if (b.hi !== undefined) checkTextureFile(b.hi, `${label}.hi`, refs);
  }
  if (plainObject(textures.saturnRing, "textures.saturnRing")) {
    const ring = textures.saturnRing;
    const label = "textures.saturnRing";
    nonEmptyString(ring.source, `${label}.source`);
    nonEmptyString(ring.url, `${label}.url`);
    nonEmptyString(ring.note, `${label}.note`);
    if (finite(ring.innerKm, `${label}.innerKm`, { exclusiveMin: 0 }) && finite(ring.outerKm, `${label}.outerKm`, { exclusiveMin: 0 })) {
      ok(ring.innerKm < ring.outerKm, `${label} 的 innerKm 必須小於 outerKm（${fmt(ring.innerKm)} / ${fmt(ring.outerKm)}）`);
    }
    finite(ring.unconstrainedSamples, `${label}.unconstrainedSamples`, { integer: true, min: 0 });
    if (nonEmptyString(ring.file, `${label}.file`)) {
      relativePath(ring.file, `${label}.file`);
      refs.add(ring.file);
      const rel = `public/${ring.file}`;
      const buf = readBinary(rel);
      if (buf) {
        const dims = pngSize(buf);
        ok(!!dims, `${rel} 必須是有效的 PNG（簽章或 IHDR 不正確）`);
        if (dims) ok(dims.width > 0 && dims.height > 0, `${rel} 的尺寸無效：${dims.width}×${dims.height}`);
      }
    }
  } else {
    fail("textures.saturnRing 必須是物件");
  }
  if (arrayOf(textures.missing, "textures.missing")) {
    for (let i = 0; i < textures.missing.length; i++) {
      const m = textures.missing[i];
      const label = `textures.missing[${i}]`;
      if (!plainObject(m, label)) continue;
      nonEmptyString(m.body, `${label}.body`);
      nonEmptyString(m.reason, `${label}.reason`);
    }
  }
  const files = directoryFiles("public/textures");
  if (files) sameFileSet("public/textures 的檔案與 textures.json 參照", files, [...refs].map((f) => f.replace(/^textures\//, "")));
});

section("自轉模型 app/data/rotation.json", () => {
  rotation = loadJson("app/data/rotation.json");
  if (!plainObject(rotation, "app/data/rotation.json")) {
    rotation = null;
    return;
  }
  nonEmptyString(rotation.source, "rotation.source");
  if (!plainObject(rotation.bodies, "rotation.bodies")) return;
  const ids = Object.keys(rotation.bodies);
  const expectedIds = [...Object.keys(textures?.bodies ?? {}), "sun"].sort();
  sameFileSet("rotation.bodies 的天體", ids, expectedIds);
  const rotateExpected = Object.keys(textures?.bodies ?? {});
  for (const id of rotateExpected) {
    ok(Object.prototype.hasOwnProperty.call(rotation.bodies, id), `有貼圖的天體 ${id} 在 rotation.bodies 中沒有自轉模型`);
  }
  for (const id of ids) {
    const m = rotation.bodies[id];
    const label = `rotation.bodies.${id}`;
    if (!plainObject(m, label)) continue;
    const known = solarById.get(id) ?? moonById.get(id);
    ok(!!known || id === "sun", `${label} 指向不存在於天體資料的 id：${fmt(id)}`);
    if (finite(m.naifId, `${label}.naifId`, { integer: true, min: 1 }) && known) {
      if (known.kind !== "dwarf") ok(m.naifId === known.naifId, `${label}.naifId=${m.naifId} 與 ${id} 的 naifId=${fmt(known.naifId)} 不一致`);
    }
    for (const table of ["ra", "dec", "pm"]) {
      if (!arrayOf(m[table], `${label}.${table}`, { min: 2 })) continue;
      ok(m[table].length >= 2, `${label}.${table} 至少需要常數項與一次項（實際長度 ${m[table].length}）`);
      m[table].forEach((v, i) => finite(v, `${label}.${table}[${i}]`));
    }
    if (Array.isArray(m.dec) && Number.isFinite(m.dec[0])) ok(m.dec[0] >= -90 && m.dec[0] <= 90, `${label}.dec[0] 必須在 [-90, 90] 度（實際 ${fmt(m.dec[0])}）`);
    if (Array.isArray(m.pm) && Number.isFinite(m.pm[1])) ok(m.pm[1] !== 0, `${label}.pm[1] 自轉速率不可為 0`);
    const angles = m.ang;
    if (angles !== undefined) {
      if (arrayOf(angles, `${label}.ang`)) {
        for (let i = 0; i < angles.length; i++) {
          const term = angles[i];
          if (!arrayOf(term, `${label}.ang[${i}]`)) continue;
          ok(term.length === 2 || term.length === 3, `${label}.ang[${i}] 必須有 2 或 3 項（實際長度 ${term.length}）`);
          term.forEach((v, j) => finite(v, `${label}.ang[${i}][${j}]`));
        }
        for (const table of ["nra", "ndec", "npm"]) {
          if (m[table] === undefined) continue;
          if (!arrayOf(m[table], `${label}.${table}`)) continue;
          ok(m[table].length <= angles.length, `${label}.${table} 長度 ${m[table].length} 不可超過 ang 的 ${angles.length}（rotation.ts 逐項對應）`);
          m[table].forEach((v, i) => finite(v, `${label}.${table}[${i}]`));
        }
      }
    } else {
      for (const table of ["nra", "ndec", "npm"]) {
        if (m[table] !== undefined) ok(Array.isArray(m[table]) && m[table].length === 0, `${label}.${table} 存在但沒有 ang 週期項可就對應`);
      }
    }
  }
});

// ───────────────────────────── 人造探測器 ─────────────────────────────

function checkCoverage(cov, label) {
  if (!plainObject(cov, label)) return false;
  const start = finite(cov.start, `${label}.start`, { min: 2000000 });
  const end = finite(cov.end, `${label}.end`, { min: 2000000 });
  if (start && end) ok(cov.start < cov.end, `${label} 的 start 必須小於 end（${fmt(cov.start)} / ${fmt(cov.end)}）`);
  const startMs = isoTimestamp(cov.startIso, `${label}.startIso`) ? Date.parse(cov.startIso) : NaN;
  const endMs = isoTimestamp(cov.endIso, `${label}.endIso`) ? Date.parse(cov.endIso) : NaN;
  if (Number.isFinite(cov.start) && Number.isFinite(startMs)) {
    const expectedMs = (cov.start - 2440587.5) * 86400000;
    ok(Math.abs(startMs - expectedMs) <= 1000, `${label}.startIso 與 start 的 JD 不一致（${cov.startIso} vs ${fmt(cov.start)}）`);
  }
  if (Number.isFinite(cov.end) && Number.isFinite(endMs)) {
    const expectedMs = (cov.end - 2440587.5) * 86400000;
    ok(Math.abs(endMs - expectedMs) <= 1000, `${label}.endIso 與 end 的 JD 不一致（${cov.endIso} vs ${fmt(cov.end)}）`);
  }
  return start && end;
}

section("探測器索引 app/data/spacecraft.json", () => {
  const indexRel = "app/data/spacecraft.json";
  const index = loadJson(indexRel);
  if (!plainObject(index, indexRel)) return;
  if (nonEmptyString(index.generatedBy, "spacecraft.generatedBy")) {
    relativePath(index.generatedBy, "spacecraft.generatedBy");
    ok(existsSync(join(root, index.generatedBy)), `spacecraft.generatedBy 指向不存在的腳本：${index.generatedBy}`);
  }
  nonEmptyString(index.source, "spacecraft.source");
  nonEmptyString(index.retrieved, "spacecraft.retrieved");
  nonEmptyString(index.segmentRule, "spacecraft.segmentRule");
  if (!arrayOf(index.craft, "spacecraft.craft", { min: 1 })) return;
  ok(index.craft.length === EXPECTED.spacecraft, `spacecraft.craft 應有 ${EXPECTED.spacecraft} 個探測器（實際 ${index.craft.length}）`);
  const ids = new Set();
  const expectedFiles = [];
  let deep = 0;
  let earth = 0;
  for (let i = 0; i < index.craft.length; i++) {
    const c = index.craft[i];
    const label = `spacecraft.craft[${i}]${c && typeof c.id === "string" ? `（${c.id}）` : ""}`;
    if (!plainObject(c, label)) continue;
    nonEmptyString(c.id, `${label}.id`);
    nonEmptyString(c.en, `${label}.en`);
    nullableString(c.zh, `${label}.zh`);
    nonEmptyString(c.horizonsId, `${label}.horizonsId`);
    nonEmptyString(c.horizonsName, `${label}.horizonsName`);
    if (nonEmptyString(c.id, `${label}.id`)) {
      ok(!ids.has(c.id), `${label}.id 重複：${fmt(c.id)}`);
      ids.add(c.id);
    }
    ok(c.group === "deep" || c.group === "earth", `${label}.group 必須是 deep 或 earth（實際 ${fmt(c.group)}）`);
    if (c.group === "deep") deep += 1;
    if (c.group === "earth") earth += 1;
    const expectedFile = `data/spacecraft/${c.id}.bin`;
    ok(c.file === expectedFile, `${label}.file 應為 ${fmt(expectedFile)}（實際 ${fmt(c.file)}）`);
    if (typeof c.file === "string") expectedFiles.push(c.file.replace(/^data\/spacecraft\//, ""));
    finite(c.bytes, `${label}.bytes`, { integer: true, min: 1 });
    checkCoverage(c.coverage, `${label}.coverage`);
    if (c.group === "deep") {
      ok(!c.elements, `${label} 是 deep，不應有 elements`);
      if (!arrayOf(c.segments, `${label}.segments`, { min: 1 })) continue;
    } else if (c.group === "earth") {
      ok(Array.isArray(c.segments) && c.segments.length === 0, `${label} 是 earth，segments 應為空陣列`);
      if (!plainObject(c.elements, `${label}.elements`)) continue;
    }
  }
  ok(deep === EXPECTED.deepSpacecraft, `深空探測器應有 ${EXPECTED.deepSpacecraft} 個（實際 ${deep}）`);
  ok(earth === EXPECTED.earthSpacecraft, `地球衛星應有 ${EXPECTED.earthSpacecraft} 個（實際 ${earth}）`);
  const files = directoryFiles("public/data/spacecraft");
  if (files) sameFileSet("public/data/spacecraft 的檔案與 spacecraft.json 參照", files, expectedFiles);
});

section("探測器二進位資料 public/data/spacecraft/*.bin", () => {
  const indexRel = "app/data/spacecraft.json";
  const index = loadJson(indexRel);
  if (!plainObject(index, indexRel) || !Array.isArray(index.craft)) return;
  const planets = new Set(PLANETS);
  for (let ci = 0; ci < index.craft.length; ci++) {
    const c = index.craft[ci];
    if (!plainObject(c, `spacecraft.craft[${ci}]`)) continue;
    const label = `spacecraft ${c.id}`;
    if (typeof c.id !== "string" || typeof c.file !== "string") continue;
    const rel = `public/${c.file}`;
    const buf = readBinary(rel);
    if (!buf) continue;
    if (finite(c.bytes, `${label}.bytes`, { integer: true, min: 1 })) {
      ok(buf.length === c.bytes, `${rel} 大小不符：實際 ${buf.length} bytes，spacecraft.json 記錄 ${c.bytes}`);
    }
    if (c.group === "earth" || (c.elements && c.group !== "deep")) {
      const e = c.elements;
      if (!plainObject(e, `${label}.elements`)) continue;
      ok(e.center === "earth", `${label}.elements.center 應為 "earth"（實際 ${fmt(e.center)}）`);
      const t0 = finiteValue(e.t0, `${label}.elements.t0`, { min: 2000000 });
      const step = finiteValue(e.stepDays, `${label}.elements.stepDays`, { exclusiveMin: 0 });
      const n = finiteValue(e.n, `${label}.elements.n`, { integer: true, min: 2 });
      if (Number.isFinite(n)) {
        ok(buf.length === n * 6 * 4, `${rel} 大小應為 n×6×4 = ${n * 6 * 4} bytes（實際 ${buf.length}；n=${n}）`);
        ok(buf.byteOffset % 4 === 0, `${rel} 的 Buffer 位址未 4 對齊，無法讀成 Float32Array`);
        if (buf.byteOffset % 4 === 0 && buf.length === n * 6 * 4) {
          const f = new Float32Array(buf.buffer, buf.byteOffset, n * 6);
          let bad = 0;
          let badIndex = -1;
          for (let k = 0; k < f.length; k++) {
            if (!Number.isFinite(f[k])) {
              bad += 1;
              if (badIndex < 0) badIndex = k;
            }
          }
          ok(bad === 0, `${rel} 有 ${bad} 個非有限值（第一個在 float 索引 ${badIndex}，對應軌道根數第 ${Math.floor(badIndex / 6)} 組第 ${badIndex % 6} 欄）`);
          if (bad === 0) {
            for (let row = 0; row < n; row++) {
              const o = row * 6;
              const a = f[o],
                ecc = f[o + 1],
                inc = f[o + 2];
              ok(a > 0, `${rel} 第 ${row} 組 a=${a} 必須為正`);
              ok(ecc >= 0 && ecc < 1, `${rel} 第 ${row} 組 e=${ecc} 必須在 [0, 1)`);
              ok(inc >= 0 && inc <= Math.PI + 1e-6, `${rel} 第 ${row} 組 i=${inc} rad 超出 [0, π]`);
              // Ω、ω 為任意有限角度；M 為任意有限角度（都會在後續計算取模），有限性已於上方確認。
            }
          }
        }
      }
      if (Number.isFinite(t0) && Number.isFinite(step) && Number.isFinite(n) && c.coverage) {
        near(c.coverage.start, e.t0, `${label}.coverage.start 與 elements.t0`, 1e-6);
        near(c.coverage.end, e.t0 + (e.n - 1) * e.stepDays, `${label}.coverage.end 與 elements.t0+(n-1)×stepDays`, 1e-4);
      }
      continue;
    }

    // 深空：segments 內是 [t;pv] 交錯排列的緊密二進位區塊。
    if (!Array.isArray(c.segments) || c.segments.length === 0) {
      fail(`${label} 是 deep 但沒有 segments`);
      continue;
    }
    let previousEnd = 0;
    let previousT1 = -Infinity;
    const segments = [];
    for (let si = 0; si < c.segments.length; si++) {
      const s = c.segments[si];
      const sl = `${label}.segments[${si}]`;
      if (!plainObject(s, sl)) continue;
      const validCenter = nonEmptyString(s.center, `${sl}.center`) && (s.center === "sun" || planets.has(s.center));
      if (validCenter) ok(s.center === "sun" || planets.has(s.center), `${sl}.center=${fmt(s.center)} 不是 sun 或已知行星`);
      const n = finiteValue(s.n, `${sl}.n`, { integer: true, min: 2 });
      const tOff = finiteValue(s.tOff, `${sl}.tOff`, { integer: true, min: 0 });
      const pvOff = finiteValue(s.pvOff, `${sl}.pvOff`, { integer: true, min: 0 });
      const t0 = finiteValue(s.t0, `${sl}.t0`, { min: 2000000 });
      const t1 = finiteValue(s.t1, `${sl}.t1`, { min: 2000000 });
      if (Number.isFinite(t0) && Number.isFinite(t1)) ok(s.t0 < s.t1, `${sl}.t0 必須小於 t1（${fmt(s.t0)} / ${fmt(s.t1)}）`);
      if (Number.isFinite(n) && Number.isFinite(tOff) && Number.isFinite(pvOff)) {
        ok(tOff % 8 === 0, `${sl}.tOff=${tOff} 必須 8-byte 對齊（Float64）`);
        ok(pvOff % 4 === 0, `${sl}.pvOff=${pvOff} 必須 4-byte 對齊（Float32）`);
        ok(tOff + n * 8 === pvOff, `${sl} 的 tOff + n×8 應等於 pvOff（${tOff} + ${n}×8 ≠ ${pvOff}）`);
        ok(tOff === previousEnd, `${sl}.tOff 應緊接前一區塊結束位置 ${previousEnd}（實際 ${tOff}）`);
        const end = pvOff + n * 24;
        ok(end <= buf.length, `${sl} 的資料延伸到 ${end} bytes，超出檔案大小 ${buf.length}`);
        if (end <= buf.length) {
          previousEnd = end;
          // 第一段之前沒有前一級；其後相鄰段只容許不重疊，且行星段→日心段有 ≤0.008 日的取樣小缺口。
          if (si > 0 && Number.isFinite(previousT1) && Number.isFinite(s.t0)) {
            ok(s.t0 >= previousT1 - 1e-4, `${sl} 的時間與前一級重疊（t0=${fmt(s.t0)} < 前一 t1=${fmt(previousT1)}）`);
            ok(s.t0 - previousT1 <= 0.02, `${sl} 與前一級的時間間隔 ${fmt(s.t0 - previousT1)} 天超過容許 0.02 天`);
          }
          previousT1 = t1;
          if (tOff + n * 8 === pvOff) {
            const t = new Float64Array(buf.buffer, buf.byteOffset + tOff, n);
            const pv = new Float32Array(buf.buffer, buf.byteOffset + pvOff, n * 6);
            let badT = 0;
            let badPv = 0;
            for (let k = 0; k < n; k++) if (!Number.isFinite(t[k])) badT += 1;
            for (let k = 0; k < n * 6; k++) if (!Number.isFinite(pv[k])) badPv += 1;
            ok(badT === 0, `${sl} 的時間陣列有 ${badT} 個非有限值`);
            ok(badPv === 0, `${sl} 的位置/速度陣列有 ${badPv} 個非有限值`);
            if (badT === 0 && badPv === 0) {
              if (Number.isFinite(t0)) near(t[0], s.t0, `${sl} 的第一個時間樣本 t[0] 與 t0`, 1e-3);
              if (Number.isFinite(t1)) near(t[n - 1], s.t1, `${sl} 的最後一個時間樣本 t[n-1] 與 t1`, 1e-3);
              let monotonic = true;
              let badAt = -1;
              for (let k = 1; k < n; k++) {
                if (!(t[k] > t[k - 1])) {
                  monotonic = false;
                  badAt = k;
                  break;
                }
              }
              ok(monotonic, `${sl} 的時間樣本必須嚴格遞增（首個違反在索引 ${badAt}）`);
              let zeroPos = -1;
              for (let k = 0; k < n; k++) {
                if (Math.hypot(pv[k * 6], pv[k * 6 + 1], pv[k * 6 + 2]) === 0) {
                  zeroPos = k;
                  break;
                }
              }
              ok(zeroPos < 0, `${sl} 第 ${zeroPos} 個位置樣本為零向量`);
            }
          }
        }
      }
      segments.push(s);
    }
    if (finite(c.bytes, `${label}.bytes`, { integer: true, min: 1 })) {
      ok(previousEnd === buf.length && previousEnd === c.bytes, `${label} 的 segments 未緊密排滿檔案：區塊結束於 ${previousEnd} bytes，檔案 ${buf.length} bytes，bytes 欄位 ${fmt(c.bytes)}`);
    }
    if (segments.length > 0 && c.coverage) {
      const first = segments[0];
      const last = segments[segments.length - 1];
      if (Number.isFinite(first.t0)) ok(c.coverage.start <= first.t0 + 1e-3, `${label}.coverage.start=${fmt(c.coverage.start)} 晚於第一段起點 t0=${fmt(first.t0)}`);
      if (Number.isFinite(last.t1)) ok(c.coverage.end >= last.t1 - 1e-3, `${label}.coverage.end=${fmt(c.coverage.end)} 早於最後一段終點 t1=${fmt(last.t1)}`);
    }
  }
});

// ───────────────────────────── 小天體 ─────────────────────────────

function percentile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

function smallbodyStats(rows) {
  const a = rows.map((r) => r[0]).sort((x, y) => x - y);
  return {
    count: rows.length,
    aMinAU: a[0],
    aP05AU: percentile(a, 0.05),
    aMedianAU: percentile(a, 0.5),
    aP95AU: percentile(a, 0.95),
    aMaxAU: a[a.length - 1],
  };
}

function checkSmallbodyRegion(key, region, rawRows, boundary = null) {
  const label = `smallbodies.index.${key}`;
  if (!plainObject(region, label)) return;
  nonEmptyString(region.file, `${label}.file`);
  ok(Array.isArray(region.sbdbClasses) && region.sbdbClasses.length > 0 && region.sbdbClasses.every((c) => typeof c === "string" && c), `${label}.sbdbClasses 必須是非空字串陣列`);
  if (finite(region.totalInSbdb, `${label}.totalInSbdb`, { integer: true, min: 0 }) && rawRows.length) {
    ok(region.totalInSbdb >= region.count, `${label}.totalInSbdb 不可小於收錄數 count`);
  }
  finite(region.skipped, `${label}.skipped`, { integer: true, min: 0 });
  if (region.note !== undefined) nonEmptyString(region.note, `${label}.note`);
  const count = finiteValue(region.count, `${label}.count`, { integer: true, min: 1 });
  if (Number.isFinite(count)) ok(count === rawRows.length, `${label}.count=${count} 與二進位實際 ${rawRows.length} 筆不一致`);
  if (!rawRows.length) return;
  const stats = smallbodyStats(rawRows);
  for (const field of ["count", "aMinAU", "aP05AU", "aMedianAU", "aP95AU", "aMaxAU"]) {
    if (field === "count") {
      ok(region.count === stats.count, `${label}.count=${fmt(region.count)}，重算為 ${stats.count}`);
    } else if (!(field in region)) {
      fail(`${label} 缺少統計欄位 ${field}`);
    } else if (finite(region[field], `${label}.${field}`)) {
      approx(region[field], stats[field], `${label}.${field}`, 1e-6);
    }
  }
  if (boundary !== null) {
    const kuiperRows = rawRows.filter((r) => r[0] <= boundary);
    const scatteredRows = rawRows.filter((r) => r[0] > boundary);
    ok(region.kuiperCount === kuiperRows.length, `${label}.kuiperCount=${fmt(region.kuiperCount)}，依 a≤${boundary} 重算為 ${kuiperRows.length}`);
    ok(kuiperRows.length + scatteredRows.length === rawRows.length, `${label} 的柯伊伯帶與離散盤筆數和不等於總數`);
    for (const [field, rows] of [["kuiper", kuiperRows], ["scattered", scatteredRows]]) {
      const sub = region[field];
      if (!plainObject(sub, `${label}.${field}`)) continue;
      const s = smallbodyStats(rows);
      if (rows.length === 0) {
        fail(`${label}.${field} 沒有任何天體`);
        continue;
      }
      for (const stat of ["count", "aMinAU", "aP05AU", "aMedianAU", "aP95AU", "aMaxAU"]) {
        if (!(stat in sub)) fail(`${label}.${field} 缺少統計欄位 ${stat}`);
        else if (stat === "count") ok(sub.count === s.count, `${label}.${field}.count=${fmt(sub.count)}，重算為 ${s.count}`);
        else if (finite(sub[stat], `${label}.${field}.${stat}`)) approx(sub[stat], s[stat], `${label}.${field}.${stat}`, 1e-6);
      }
    }
    ok(kuiperRows.length > 0 && kuiperRows.every((r) => r[0] <= boundary), `${label} 的柯伊伯帶邊界 ${boundary} AU 檢查失敗`);
    ok(scatteredRows.every((r) => r[0] > boundary), `${label} 的離散盤應全部大於 ${boundary} AU`);
  }
}

section("小天體 public/data/smallbodies", () => {
  const rel = "public/data/smallbodies/index.json";
  const index = loadJson(rel);
  if (!plainObject(index, rel)) return;
  nonEmptyString(index.source, `${rel}.source`);
  ok(index.source.includes("jpl.nasa.gov") || index.source.includes("JPL"), `${rel}.source 應註明 JPL 來源`);
  finite(index.refEpochJd, `${rel}.refEpochJd`, { min: 2000000 });
  if (plainObject(index.retrievedAt, `${rel}.retrievedAt`)) {
    isoTimestamp(index.retrievedAt.mainbelt, `${rel}.retrievedAt.mainbelt`);
    isoTimestamp(index.retrievedAt.tno, `${rel}.retrievedAt.tno`);
    if (sources) {
      for (const [region, sourceKey] of [["mainbelt", "sbdb-mainbelt.json"], ["tno", "sbdb-tno.json"]]) {
        ok(Object.prototype.hasOwnProperty.call(sources, sourceKey), `${rel}.retrievedAt.${region} 對應的來源 ${fmt(sourceKey)} 不在 data/sources.json`);
        if (sources[sourceKey]) ok(index.retrievedAt[region] === sources[sourceKey].retrievedAt, `${rel}.retrievedAt.${region} 與 sources["${sourceKey}"] 不一致`);
      }
    }
  } else {
    fail(`${rel}.retrievedAt 必須是物件`);
  }
  if (!arrayOf(index.layout, `${rel}.layout`)) return;
  ok(index.layout.length === 7, `${rel}.layout 應有 7 欄（實際 ${index.layout.length}）`);
  index.layout.forEach((x, i) => nonEmptyString(x, `${rel}.layout[${i}]`));
  const files = directoryFiles("public/data/smallbodies");
  if (files) {
    ok(files.includes("index.json"), "public/data/smallbodies/index.json 不存在");
    const expectedFiles = [index.mainbelt?.file, index.tno?.file].filter((f) => typeof f === "string");
    sameFileSet("public/data/smallbodies 的資料檔與 index 參照", files.filter((f) => f !== "index.json"), expectedFiles.map((f) => f.replace(/^smallbodies\//, "")));
  }
  const rawRows = {};
  for (const [key, expectedCount] of [["mainbelt", EXPECTED.mainbelt], ["tno", EXPECTED.tno]]) {
    const region = index[key];
    if (!plainObject(region, `${rel}.${key}`)) continue;
    const file = typeof region.file === "string" && !region.file.includes("/") && !region.file.includes("\\") ? region.file : null;
    ok(!!file, `${rel}.${key}.file 必須是 public/data/smallbodies 下的檔名（實際 ${fmt(region.file)}）`);
    if (!file) continue;
    const binRel = `public/data/smallbodies/${file}`;
    const buf = readBinary(binRel);
    if (!buf) continue;
    const count = region.count;
    if (finite(count, `${rel}.${key}.count`, { integer: true, min: 1 })) {
      ok(buf.length === count * 7 * 4, `${binRel} 大小不符：實際 ${buf.length} bytes，應為 count×7×4 = ${count * 28} bytes`);
      ok(count === expectedCount, `${rel}.${key}.count 應為 ${expectedCount}（實際 ${count}）`);
    }
    if (buf.byteOffset % 4 !== 0) {
      fail(`${binRel} 的 Buffer 位址未 4 對齊，無法讀成 Float32Array`);
      continue;
    }
    if (buf.length % 28 !== 0) {
      fail(`${binRel} 大小 ${buf.length} 不是 7 欄 Float32 的整數倍（28 bytes）`);
      continue;
    }
    const floats = new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
    const n = floats.length / 7;
    ok(n === count, `${binRel} 實際有 ${n} 筆（7 欄），與 index count=${fmt(count)} 不一致`);
    const rows = [];
    let badRows = 0;
    let badRowIndex = -1;
    for (let i = 0; i < n; i++) {
      const o = i * 7;
      const row = [floats[o], floats[o + 1], floats[o + 2], floats[o + 3], floats[o + 4], floats[o + 5], floats[o + 6]];
      let rowOk = true;
      if (!row.every(Number.isFinite)) {
        rowOk = false;
      } else if (!(row[0] > 0 && row[1] >= 0 && row[1] < 0.995 && row[2] >= 0 && row[2] <= 180 && row[3] >= 0 && row[3] <= 360 && row[4] >= 0 && row[4] <= 360 && row[5] >= 0 && row[5] <= 360 && row[6] > 0)) {
        rowOk = false;
      }
      if (!rowOk) {
        badRows += 1;
        if (badRowIndex < 0) badRowIndex = i;
        continue;
      }
      rows.push(row);
    }
    ok(badRows === 0, `${binRel} 有 ${badRows} 筆根數非有限或超出合理範圍（a>0、0≤e<0.995、0≤i≤180°、角度於 [0,360]、n>0）；首筆索引 ${badRowIndex}，值 ${badRowIndex >= 0 ? fmt(Array.from(floats.subarray(badRowIndex * 7, badRowIndex * 7 + 7))) : "—"}`);
    if (badRows > 0) continue;
    if (key === "tno") {
      let orderOk = true;
      let orderAt = -1;
      for (let i = 1; i < rows.length; i++) {
        if (rows[i][0] < rows[i - 1][0]) {
          orderOk = false;
          orderAt = i;
          break;
        }
      }
      ok(orderOk, `${binRel} 必須依半長軸 a 遞增排序（首個違反在索引 ${orderAt}：a=${orderAt > 0 ? fmt(rows[orderAt]?.[0]) : "?"} < 前一筆）`);
    }
    rawRows[key] = rows;
  }
  if (rawRows.mainbelt) checkSmallbodyRegion("mainbelt", index.mainbelt, rawRows.mainbelt);
  if (rawRows.tno && plainObject(index.tno, `${rel}.tno`)) {
    const boundary = finiteValue(index.tno.kuiperOuterAU, `${rel}.tno.kuiperOuterAU`, { exclusiveMin: 0 });
    if (Number.isFinite(boundary)) checkSmallbodyRegion("tno", index.tno, rawRows.tno, boundary);
  }
});

// ───────────────────────────── 恆星 ─────────────────────────────

section("恆星 public/data/stars", () => {
  const rel = "public/data/stars/stars.json";
  const binRel = "public/data/stars/stars.bin";
  const stars = loadJson(rel);
  if (!plainObject(stars, rel)) return;
  nonEmptyString(stars.source, `${rel}.source`);
  nonEmptyString(stars.license, `${rel}.license`);
  isoTimestamp(stars.retrievedAt, `${rel}.retrievedAt`);
  if (sources) {
    ok(Object.prototype.hasOwnProperty.call(sources, "hyg/hyg_v44.csv.gz"), "stars.retrievedAt 對應的來源 hyg/hyg_v44.csv.gz 不在 data/sources.json");
    if (sources["hyg/hyg_v44.csv.gz"]) ok(stars.retrievedAt === sources["hyg/hyg_v44.csv.gz"].retrievedAt, `${rel}.retrievedAt 與 sources["hyg/hyg_v44.csv.gz"] 不一致`);
  }
  nonEmptyString(stars.selection, `${rel}.selection`);
  nonEmptyString(stars.zhNameSource, `${rel}.zhNameSource`);
  const countOk = finite(stars.count, `${rel}.count`, { integer: true, min: 1 });
  const count = countOk ? stars.count : NaN;
  ok(stars.count === EXPECTED.stars, `${rel}.count 應為 ${EXPECTED.stars}（實際 ${fmt(stars.count)}）`);
  finite(stars.excludedUnknownDistance, `${rel}.excludedUnknownDistance`, { integer: true, min: 0 });
  const buf = readBinary(binRel);
  if (buf) {
    if (Number.isFinite(count)) ok(buf.length === count * 5 * 4, `${binRel} 大小應為 count×5×4 = ${count * 20} bytes（實際 ${buf.length}）`);
    if (buf.byteOffset % 4 !== 0) {
      fail(`${binRel} 的 Buffer 位址未 4 對齊，無法讀成 Float32Array`);
    } else if (Number.isFinite(count) && buf.length === count * 20) {
      const floats = new Float32Array(buf.buffer, buf.byteOffset, count * 5);
      let badPos = 0;
      let badAbs = 0;
      let badCi = 0;
      let zeroPos = 0;
      for (let i = 0; i < count; i++) {
        const o = i * 5;
        const x = floats[o],
          y = floats[o + 1],
          z = floats[o + 2],
          absmag = floats[o + 3],
          ci = floats[o + 4];
        if (![x, y, z].every(Number.isFinite)) badPos += 1;
        else if (Math.hypot(x, y, z) === 0) zeroPos += 1;
        if (!Number.isFinite(absmag)) badAbs += 1;
        // HYG 對缺 B−V 的星存 NaN（stars.json 記為 null），這是合法的缺值；只有 ±Infinity 才是不合法。
        if (!Number.isFinite(ci) && !Number.isNaN(ci)) badCi += 1;
      }
      ok(badPos === 0, `${binRel} 有 ${badPos} 顆恆星的座標非有限值（x/y/z 必須有限）`);
      ok(zeroPos === 0, `${binRel} 有 ${zeroPos} 顆恆星位於原點（距離為 0）`);
      ok(badAbs === 0, `${binRel} 有 ${badAbs} 顆恆星的絕對星等非有限值`);
      ok(badCi === 0, `${binRel} 有 ${badCi} 顆恆星的 B−V 色指數為 ±Infinity（允許缺值 NaN，但不可為無限大）`);

      if (arrayOf(stars.stars, `${rel}.stars`, { min: 1 })) {
        ok(stars.stars.length === EXPECTED.namedStars, `${rel}.stars 應有 ${EXPECTED.namedStars} 筆有名稱或拜耳／佛氏編號的恆星（實際 ${stars.stars.length}）`);
        const seen = new Set();
        let prevI = -1;
        for (let j = 0; j < stars.stars.length; j++) {
          const s = stars.stars[j];
          const label = `${rel}.stars[${j}]`;
          if (!plainObject(s, label)) continue;
          nullableString(s.en, `${label}.en`);
          nullableString(s.bf, `${label}.bf`);
          const hasEn = typeof s.en === "string" && s.en.trim().length > 0;
          const hasBf = typeof s.bf === "string" && s.bf.trim().length > 0;
          ok(hasEn || hasBf, `${label} 必須至少有名稱 en 或拜耳／佛氏編號 bf（實際 ${fmt(s.en)} / ${fmt(s.bf)}）`);
          nullableString(s.zh, `${label}.zh`);
          nullableString(s.con, `${label}.con`);
          nullableString(s.spect, `${label}.spect`);
          optionalFinite(s.hip, `${label}.hip`, { integer: true, min: 1 });
          optionalFinite(s.hd, `${label}.hd`, { integer: true, min: 1 });
          finite(s.mag, `${label}.mag`);
          finite(s.absmag, `${label}.absmag`);
          finite(s.distLy, `${label}.distLy`, { exclusiveMin: 0 });
          optionalFinite(s.ci, `${label}.ci`);
          const iOk = finite(s.i, `${label}.i`, { integer: true, min: 0 });
          if (iOk) {
            ok(s.i < count, `${label}.i=${s.i} 超出 stars.bin 的 count=${fmt(count)}`);
            ok(!seen.has(s.i), `${label}.i 重複指向 stars.bin 第 ${s.i} 筆`);
            ok(s.i > prevI, `${label}.i=${s.i} 未依 stars.bin 索引遞增排序（前一筆 ${prevI}）`);
            seen.add(s.i);
            prevI = s.i;
            if (Number.isFinite(count) && s.i < count && buf.byteOffset % 4 === 0 && buf.length === count * 20) {
              const off = s.i * 5;
              const binAbs = floats[off + 3];
              const binCi = floats[off + 4];
              ok(Math.abs(s.absmag - binAbs) <= 1e-4, `${label}.absmag=${fmt(s.absmag)} 與 stars.bin 的 ${fmt(binAbs)} 不一致`);
              ok((s.ci === null) === !Number.isFinite(binCi), `${label}.ci=${fmt(s.ci)} 與 stars.bin 的 ${fmt(binCi)} 空值狀態不一致`);
              if (s.ci !== null && Number.isFinite(binCi)) {
                ok(Math.abs(s.ci - binCi) <= 1e-4, `${label}.ci=${fmt(s.ci)} 與 stars.bin 的 ${fmt(binCi)} 不一致`);
              }
            }
          }
        }
        if (arrayOf(stars.properNamesWithoutZh, `${rel}.properNamesWithoutZh`)) {
          const derived = stars.stars.filter((s) => s && s.en && !s.zh).map((s) => s.en);
          ok(
            stars.properNamesWithoutZh.length === derived.length && stars.properNamesWithoutZh.every((name, k) => name === derived[k]),
            `${rel}.properNamesWithoutZh 與 stars 記錄中「有英文專名但無中文名」的清單不一致（記錄 ${derived.length} 筆，欄位 ${stars.properNamesWithoutZh.length} 筆）`,
          );
        }
      }
    }
  }
});

// ───────────────────────────── Gaia 25–50 pc 補充層 ─────────────────────────────

section("Gaia 近鄰星 public/data/stars/gaia.bin、gaia.json", () => {
  const metaRel = "public/data/stars/gaia.json";
  const binRel = "public/data/stars/gaia.bin";
  const dirRel = "public/data/stars";
  const files = directoryFiles(dirRel);
  if (files) sameFileSet(`${dirRel} 的檔案`, files, ["stars.bin", "stars.json", "gaia.bin", "gaia.json"]);
  const meta = loadJson(metaRel);
  if (!plainObject(meta, metaRel)) return;

  if (nonEmptyString(meta.generatedBy, `${metaRel}.generatedBy`)) {
    relativePath(meta.generatedBy, `${metaRel}.generatedBy`);
    ok(existsSync(join(root, meta.generatedBy)), `${metaRel}.generatedBy 指向不存在的腳本：${meta.generatedBy}`);
  }
  ok(meta.source === GAIA_SOURCE, `${metaRel}.source 與 scripts/lib/gaia.mjs 的 GAIA_SOURCE 不一致`);
  ok(meta.credit === GAIA_CREDIT, `${metaRel}.credit 應為 ${fmt(GAIA_CREDIT)}（實際 ${fmt(meta.credit)}）`);
  ok(meta.license === GAIA_LICENSE, `${metaRel}.license 應為 ${fmt(GAIA_LICENSE)}（實際 ${fmt(meta.license)}）`);
  ok(meta.query === GAIA_QUERY, `${metaRel}.query 與 scripts/lib/gaia.mjs 的 GAIA_QUERY 不一致`);
  ok(meta.rawSourceKey === GAIA_RAW_KEY, `${metaRel}.rawSourceKey 應為 ${fmt(GAIA_RAW_KEY)}（實際 ${fmt(meta.rawSourceKey)}）`);
  ok(meta.selection === GAIA_SELECTION_ZH, `${metaRel}.selection 與 scripts/lib/gaia.mjs 的選取說明不一致`);
  ok(meta.frame === GAIA_FRAME, `${metaRel}.frame 與 scripts/lib/gaia.mjs 的 GAIA_FRAME 不一致`);
  ok(meta.epochMethod === GAIA_EPOCH_METHOD, `${metaRel}.epochMethod 與 scripts/lib/gaia.mjs 不一致`);
  ok(meta.distanceMethod === GAIA_DISTANCE_METHOD, `${metaRel}.distanceMethod 與 scripts/lib/gaia.mjs 不一致`);
  ok(meta.magnitudeMethod === GAIA_MAGNITUDE_METHOD, `${metaRel}.magnitudeMethod 與 scripts/lib/gaia.mjs 不一致`);
  ok(meta.colorMethod === GAIA_COLOR_METHOD, `${metaRel}.colorMethod 與 scripts/lib/gaia.mjs 不一致`);
  ok(meta.extinctionCorrected === false, `${metaRel}.extinctionCorrected 應為 false（原型未修正消光）`);
  ok(meta.bailerJonesUsed === false, `${metaRel}.bailerJonesUsed 應為 false（原型未使用 Bailer-Jones）`);
  nonEmptyString(meta.completenessNote, `${metaRel}.completenessNote`);
  ok(meta.sort === "phot_g_mean_mag ascending, source_id ascending", `${metaRel}.sort 與擷取腳本的排序方式不一致`);
  ok(
    Array.isArray(meta.layout) && meta.layout.length === GAIA_LAYOUT.length && meta.layout.every((v, i) => v === GAIA_LAYOUT[i]),
    `${metaRel}.layout 應為 ${fmt(GAIA_LAYOUT)}（實際 ${fmt(meta.layout)}）`,
  );
  isoTimestamp(meta.retrievedAt, `${metaRel}.retrievedAt`);
  if (sources) {
    const rec = sources[GAIA_RAW_KEY];
    ok(Object.prototype.hasOwnProperty.call(sources, GAIA_RAW_KEY), `data/sources.json 缺少 Gaia 原始查詢紀錄 ${fmt(GAIA_RAW_KEY)}`);
    if (rec) {
      ok(meta.retrievedAt === rec.retrievedAt, `${metaRel}.retrievedAt 與 sources["${GAIA_RAW_KEY}"] 不一致（${fmt(meta.retrievedAt)} vs ${fmt(rec.retrievedAt)}）`);
      ok(rec.url === gaiaTapUrl("csv"), `sources["${GAIA_RAW_KEY}"].url 與 scripts/lib/gaia.mjs 目前的查詢 URL 不一致（查詢條件或編碼可能已變更）`);
    }
  }

  const countOk = finite(meta.count, `${metaRel}.count`, { integer: true, min: 1 });
  const count = countOk ? meta.count : NaN;
  ok(meta.count === GAIA_EXPECTED_COUNT, `${metaRel}.count 應為 ${GAIA_EXPECTED_COUNT}（實際 ${fmt(meta.count)}）`);
  ok(meta.expectedCount === GAIA_EXPECTED_COUNT, `${metaRel}.expectedCount 應為 ${GAIA_EXPECTED_COUNT}（實際 ${fmt(meta.expectedCount)}）`);
  if (!plainObject(meta.ranges, `${metaRel}.ranges`)) return;
  for (const key of ["distancePc", "absG", "bpRp"]) {
    const range = meta.ranges[key];
    if (arrayOf(range, `${metaRel}.ranges.${key}`)) {
      ok(range.length === 2, `${metaRel}.ranges.${key} 必須是 [最小, 最大]（實際長度 ${range.length}）`);
      range.forEach((v, i) => finite(v, `${metaRel}.ranges.${key}[${i}]`));
      if (range.length === 2 && range.every(Number.isFinite)) ok(range[0] <= range[1], `${metaRel}.ranges.${key} 最小值不可大於最大值`);
    }
  }

  const buf = readBinary(binRel);
  if (!buf) return;
  if (Number.isFinite(count)) ok(buf.length === count * 5 * 4, `${binRel} 大小應為 count×5×4 = ${count * 20} bytes（實際 ${buf.length}）`);
  if (buf.byteOffset % 4 !== 0) {
    fail(`${binRel} 的 Buffer 位址未 4 對齊，無法讀成 Float32Array`);
    return;
  }
  if (!Number.isFinite(count) || buf.length !== count * 20) return;
  const floats = new Float32Array(buf.buffer, buf.byteOffset, count * 5);
  let badPos = 0;
  let zeroPos = 0;
  let badDist = 0;
  let badAbs = 0;
  let badAbsRange = 0;
  let badColor = 0;
  let badColorRange = 0;
  let minD = Infinity;
  let maxD = -Infinity;
  let minAbs = Infinity;
  let maxAbs = -Infinity;
  let minBp = Infinity;
  let maxBp = -Infinity;
  for (let i = 0; i < count; i++) {
    const o = i * 5;
    const x = floats[o],
      y = floats[o + 1],
      z = floats[o + 2],
      absG = floats[o + 3],
      bpRp = floats[o + 4];
    if (![x, y, z].every(Number.isFinite)) {
      badPos += 1;
    } else {
      const dPc = Math.hypot(x, y, z) / GAIA_LY_PER_PC;
      if (dPc === 0) zeroPos += 1;
      if (dPc < GAIA_DISTANCE_PC_RANGE[0] || dPc > GAIA_DISTANCE_PC_RANGE[1]) badDist += 1;
      minD = Math.min(minD, dPc);
      maxD = Math.max(maxD, dPc);
    }
    if (!Number.isFinite(absG)) badAbs += 1;
    else {
      if (absG < -5 || absG > 25) badAbsRange += 1;
      minAbs = Math.min(minAbs, absG);
      maxAbs = Math.max(maxAbs, absG);
    }
    if (!Number.isFinite(bpRp)) badColor += 1;
    else {
      if (bpRp < -2 || bpRp > 8) badColorRange += 1;
      minBp = Math.min(minBp, bpRp);
      maxBp = Math.max(maxBp, bpRp);
    }
  }
  ok(badPos === 0, `${binRel} 有 ${badPos} 顆 Gaia 星的座標非有限值`);
  ok(zeroPos === 0, `${binRel} 有 ${zeroPos} 顆 Gaia 星位於原點（距離為 0）`);
  ok(badDist === 0, `${binRel} 有 ${badDist} 顆 Gaia 星的距離超出選取範圍 ${fmt(GAIA_DISTANCE_PC_RANGE)} pc（可能是位置、視差零點或單位換算錯誤）`);
  ok(badAbs === 0, `${binRel} 有 ${badAbs} 顆 Gaia 星的 G 波段絕對星等非有限值`);
  ok(badAbsRange === 0, `${binRel} 有 ${badAbsRange} 顆 Gaia 星的 absG 超出合理範圍 [-5, 25]`);
  ok(badColor === 0, `${binRel} 有 ${badColor} 顆 Gaia 星的 BP−RP 非有限值`);
  ok(badColorRange === 0, `${binRel} 有 ${badColorRange} 顆 Gaia 星的 BP−RP 超出合理範圍 [-2, 8]`);
  if (badPos === 0 && zeroPos === 0) {
    near(meta.ranges.distancePc?.[0], minD, `${metaRel}.ranges.distancePc[0] 與二進位資料重算的最小距離`, 0.01);
    near(meta.ranges.distancePc?.[1], maxD, `${metaRel}.ranges.distancePc[1] 與二進位資料重算的最大距離`, 0.01);
  }
  if (badAbs === 0) {
    near(meta.ranges.absG?.[0], minAbs, `${metaRel}.ranges.absG[0] 與二進位資料重算的最小 absG`, 0.01);
    near(meta.ranges.absG?.[1], maxAbs, `${metaRel}.ranges.absG[1] 與二進位資料重算的最大 absG`, 0.01);
  }
  if (badColor === 0) {
    near(meta.ranges.bpRp?.[0], minBp, `${metaRel}.ranges.bpRp[0] 與二進位資料重算的最小 BP−RP`, 0.01);
    near(meta.ranges.bpRp?.[1], maxBp, `${metaRel}.ranges.bpRp[1] 與二進位資料重算的最大 BP−RP`, 0.01);
  }
});

// ───────────────────────────── 在軌衛星（CelesTrak active）─────────────────────────────

section("在軌衛星 public/data/constellations/active.json", () => {
  const rel = "public/data/constellations/active.json";
  const dirRel = "public/data/constellations";
  const files = directoryFiles(dirRel);
  if (files) sameFileSet(`${dirRel} 的檔案`, files, ["active.json"]);
  const payload = loadJson(rel);
  if (!plainObject(payload, rel)) return;
  const schemaErrors = validateConstellationPayload(payload);
  ok(schemaErrors.length === 0, `${rel} 未通過在軌衛星 schema／一致性檢查（共 ${schemaErrors.length} 項，詳見下方）`);
  for (const e of schemaErrors) fail(`${rel}：${e}`);
  const meta = payload.meta;
  if (!plainObject(meta, `${rel}.meta`)) return;
  ok(meta.sourceUrl === CONSTELLATION_SOURCE_URL, `${rel}.meta.sourceUrl 與 CelesTrak active GP 查詢不一致`);

  // 靜態檔是沒有 Netlify Function 時的 fallback；必須明示它是從哪個公開鏡像取得，且與
  // data/sources.json 的鏡像快取紀錄相符（不能把過期或不明來源的目錄當成 CelesTrak 直抓）。
  if (!plainObject(meta.snapshot, `${rel}.meta.snapshot`)) {
    fail(`${rel}.meta.snapshot 必須標明靜態快照的鏡像來源、URL 與 SHA-256`);
  } else {
    ok(meta.snapshot.via === CONSTELLATION_SNAPSHOT_VIA, `${rel}.meta.snapshot.via 應為 ${fmt(CONSTELLATION_SNAPSHOT_VIA)}（實際 ${fmt(meta.snapshot.via)}）`);
    ok(meta.snapshot.url === CONSTELLATION_SNAPSHOT_URL, `${rel}.meta.snapshot.url 與 scripts/fetch-constellations-snapshot.mjs 的鏡像 URL 不一致`);
    if (sources) {
      const rec = sources[CONSTELLATION_SNAPSHOT_KEY];
      ok(Object.prototype.hasOwnProperty.call(sources, CONSTELLATION_SNAPSHOT_KEY), `data/sources.json 缺少在軌衛星鏡像快照紀錄 ${fmt(CONSTELLATION_SNAPSHOT_KEY)}`);
      if (rec) {
        ok(rec.url === meta.snapshot.url, `sources["${CONSTELLATION_SNAPSHOT_KEY}"].url 與 ${rel}.meta.snapshot.url 不一致`);
        ok(rec.sha256 === meta.snapshot.sha256, `${rel}.meta.snapshot.sha256 與 sources["${CONSTELLATION_SNAPSHOT_KEY}"].sha256 不一致`);
      }
    }
  }
  // 重要的外部來源字串：SGP4 與 Netlify 排程的行為寫在 metadata 之外，這裡只確認快照聲明
  // 的原始資料時間不晚於快照產生時間，避免把未來時間或亂填的時間當成資料時間。
  if (plainObject(meta, `${rel}.meta`) && typeof meta.fetchedAt === "string" && typeof meta.upstreamFetchedAt === "string") {
    ok(Date.parse(meta.upstreamFetchedAt) <= Date.parse(meta.fetchedAt) + 24 * 3600 * 1000, `${rel}.meta.upstreamFetchedAt 晚於 fetchedAt 超過 24 小時`);
  }
});

// ───────────────────────────── 報告 ─────────────────────────────

const elapsedMs = Math.round(performance.now());
for (const s of sections) {
  console.log(`${s.errors.length === 0 ? "✓" : "✗"} ${s.name}（${s.checks} 項檢查${s.errors.length ? `，${s.errors.length} 個問題` : ""}）`);
}
if (errors.length > 0) {
  console.error(`\n✗ 資料完整性檢查失敗：${errors.length} 個問題（共 ${checks} 項檢查）\n`);
  for (const s of sections) {
    for (const message of s.errors) console.error(`  ✗ ${message}`);
  }
  console.error(`\n資料完整性檢查未通過，請修正上述資料檔或索引後重跑。`);
  process.exitCode = 1;
} else {
  console.log(`\n✓ 資料完整性檢查通過：${sections.length} 個領域、${checks} 項檢查，全部一致。`);
  process.exitCode = 0;
}
console.log(`（耗時 ${elapsedMs} ms；root=${root}）`);
