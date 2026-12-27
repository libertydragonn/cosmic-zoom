// 驗證腳本共用工具：唯讀 Horizons 快照、有限值檢查、門檻閘門與摘要輸出。
//
// 約束（回歸測試會檢查）：
// - 只讀 data/validation/horizons/ 內已提交的快照；不呼叫 fetchCached、不連網，
//   也絕不寫入 data/raw 或 data/sources.json。缺少快照時明確報錯，不自動補下載。
// - 每一個指標都必須是有限數（NaN、±Infinity 一律失敗），且不得超過容許值。
// - 失敗時仍輸出完整表格/摘要，列出天體（或探測器）、日期/JD、實測值與容許值，最後 exit 1。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./common.mjs";

export const SNAPSHOT_SUBDIR = "data/validation/horizons";
export const SNAPSHOT_DIR = join(ROOT, SNAPSHOT_SUBDIR);

// ───────────────────────────── 門檻（依 2026-12-27 基準快照校準） ─────────────────────────────
//
// 校準基準：HEAD 58590f3 的 387 個 validate/ 快照（data/validation/horizons/，逐一與
// data/sources.json 的 bytes/sha256 核對後複製）。原則：門檻＝目前基準最壞值的合理上限，
// 保留可解釋的餘裕，但不放寬到失去回歸偵測意義；任何一列非有限值一律失敗。
// 基準為確定性的（離線快照 + 同一份資料/程式），因此貼近基準的門檻不會造成隨機失敗。

export const ORBIT_LIMITS = Object.freeze({
  // 行星：基準最壞 Saturn 1900-01-01 方向 0.151°（佔門檻 60.4%）、
  // Saturn 2000-01-01 距離 -0.125%（佔 50.0%）。0.25°/0.25% 約為最壞值的 1.65×/2×。
  planet: Object.freeze({ angDeg: 0.25, distPct: 0.25 }),
  // 矮行星：固定克卜勒根數自曆元外推，越遠離曆元誤差越大，因此依日期分開設限。
  // 1900：Ceres 9.113° / -1.345% → 10° / 2%（角度僅約 9% 餘裕，是刻意的壓力日期：
  //       任何超過約 10% 的退步都會被擋下，不能放寬到掩蓋外推模型的回歸）。
  // 2000：Ceres 1.996° / -0.193% → 2.5° / 0.5%。
  // 2026：Pluto 0.032° / 0.088%、Ceres 0.002° → 0.1° / 0.1%（距離最緊，Pluto 佔 88%）。
  dwarf: Object.freeze({
    "1900-01-01": Object.freeze({ angDeg: 10, distPct: 2 }),
    "2000-01-01": Object.freeze({ angDeg: 2.5, distPct: 0.5 }),
    "2026-11-14": Object.freeze({ angDeg: 0.1, distPct: 0.1 }),
  }),
  // 抽樣衛星：外衛星（Carme、Himalia、Sycorax）與 Mimas 在 2000 年的相位/傾角誤差本來就大。
  // 2000：Mimas 87.903°（佔 95° 的 92.5%）、Carme -35.950%（佔 40% 的 89.9%）→ 95° / 40%。
  // 2026：Carme 5.153° / -2.444% → 7° / 3.5%。
  moon: Object.freeze({
    "2000-01-01": Object.freeze({ angDeg: 95, distPct: 40 }),
    "2026-11-14": Object.freeze({ angDeg: 7, distPct: 3.5 }),
  }),
});

// 自轉：13 天體 × 3 日期，基準最壞 0.016°（jupiter-io 2000-01-01 緯度；舊版輸出取到小數 2 位為 0.02°）。
// 0.1° 約 5× 餘裕：仍遠小於軸向/經度慣例錯誤會造成的數十度偏差，可偵測模型回歸。
export const ROTATION_LIMIT_DEG = 0.1;

// 探測器：地球衛星基準最壞 329.9 km（TESS，f=0.6071）→ 500 km（約 1.52×，餘裕 34%）。
// 深空基準最壞 0.0199%（pioneer-11，f=0.211）→ 0.03%（約 1.51×，餘裕 34%）。
export const SPACECRAFT_LIMITS = Object.freeze({
  earthOrbitKm: 500,
  deepSpacePct: 0.03,
});

// validate-moons（除錯用，不在 npm run validate）：只涵蓋有已提交 state 快照的
// 21 顆衛星 × 3 曆元＝63 筆。基準最壞：Carme（jd 2457572.5）法向量差 4.16°、
// 相位差 36.42°、距離比偏差 15.34%。門檻 5° / 45° / 20% 保留約 20% 餘裕，
// 足以抓到座標框、曆元或平均運動的回歸。
export const MOON_STATE_LIMITS = Object.freeze({
  normalDeg: 5,
  phaseDeg: 45,
  distanceRatioPct: 20,
});

// ───────────────────────────── 快照讀取 ─────────────────────────────

const SNAPSHOT_HINT =
  `本驗證只讀已提交的 ${SNAPSHOT_SUBDIR}/ 快照，不會連網下載，也不會改寫 data/raw 或 data/sources.json。`;

/** 快照相關錯誤的基底類別；腳本可逐列捕捉，讓其他列繼續跑完並輸出摘要。 */
export class SnapshotError extends Error {
  constructor(message, { snapshot = null } = {}) {
    super(message);
    this.name = "SnapshotError";
    this.snapshot = snapshot;
  }
}

export class MissingSnapshotError extends SnapshotError {
  constructor(name, { detail = "" } = {}) {
    const base = snapshotBaseName(name);
    const snapshot = `${SNAPSHOT_SUBDIR}/${base}`;
    super(
      `缺少 Horizons 快照 ${snapshot}${detail ? `（${detail}）` : ""}。${SNAPSHOT_HINT}` +
        `請還原或提交該快照後重跑；不要用舊版 fetchCached 補檔（會污染 data/sources.json）。`,
      { snapshot },
    );
    this.name = "MissingSnapshotError";
  }
}

export class SnapshotFormatError extends SnapshotError {
  constructor(name, detail) {
    const base = snapshotBaseName(name);
    const snapshot = `${SNAPSHOT_SUBDIR}/${base}`;
    super(`Horizons 快照格式異常 ${snapshot}：${detail}`, { snapshot });
    this.name = "SnapshotFormatError";
  }
}

/** 接受 "foo.txt" 或 "validate/foo.txt"，回傳安全的最終檔名（禁止路徑穿越）。 */
function snapshotBaseName(name) {
  const base = String(name).replace(/^validate\//, "");
  if (!/^[A-Za-z0-9._-]+$/.test(base) || base.includes("..")) {
    throw new SnapshotError(`快照檔名不合法：${String(name)}`);
  }
  return base;
}

/** 快照目錄不存在時（例如未 checkout data/validation）直接報錯，避免每列重複洗版。 */
export function assertSnapshotDir() {
  if (!existsSync(SNAPSHOT_DIR)) {
    throw new SnapshotError(
      `找不到快照目錄 ${SNAPSHOT_SUBDIR}/（預期 387 個已提交的 Horizons 快照）。${SNAPSHOT_HINT}` +
        `請確認已 checkout 或提交 data/validation/horizons/*.txt 後重跑。`,
    );
  }
}

/** 某個快照是否存在（validate-moons 用來判斷離線涵蓋範圍；只讀，不下載）。 */
export function snapshotExists(name) {
  return existsSync(join(SNAPSHOT_DIR, snapshotBaseName(name)));
}

/** 唯讀的快照內容；不存在時丟 MissingSnapshotError（含路徑與處理提示）。 */
export function readSnapshot(name) {
  const base = snapshotBaseName(name);
  const file = join(SNAPSHOT_DIR, base);
  if (!existsSync(file)) throw new MissingSnapshotError(base);
  return readFileSync(file, "utf8");
}

// ───────────────────────────── 格式化 ─────────────────────────────

/** 有限數用 toFixed；NaN/±Infinity 原樣顯示，讓診斷看得到非有限值本身。 */
export function formatNumber(value, digits = 3) {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(digits) : String(value);
}

// ───────────────────────────── 閘門 ─────────────────────────────

/**
 * 收集逐列檢查結果、最壞值與失敗清單。
 *
 * 一列（row）：{ target, date?, group?, invalid?: string[] }
 * 指標（check）：{ label, value, limit, unit, digits?, mode?: "abs" | "max" }
 *   - mode "abs"（預設）：以 |value| 與 limit 比較（距離誤差可為負，取絕對值）。
 *   - mode "max"：直接以 value 比較（用於本來就非負的量）。
 * value 非有限數（NaN/±Infinity）→ 該列立即失敗，絕不因 NaN 比較為 false 而放行。
 */
export class Gate {
  constructor(name) {
    this.name = name;
    this.total = 0;
    this.passed = 0;
    this.failures = [];
    /** label -> { label, unit, digits, mode, abs: 最壞絕對值那列, ratio: 最接近門檻那列 } */
    this.metrics = new Map();
  }

  /** 一整列無法比對時（缺少/格式異常快照）記為失敗；仍計入檢查筆數。 */
  fail(row, problems) {
    this.total += 1;
    this.failures.push({ target: row.target, date: row.date, group: row.group, problems: [...problems] });
  }

  /** @returns {boolean} 該列是否通過（所有指標有限且不超過容許值，且無 invalid 原因）。 */
  check(row, checks) {
    this.total += 1;
    const problems = [];
    const invalid = Array.isArray(row.invalid) ? row.invalid : [];
    problems.push(...invalid);
    for (const c of checks) {
      const digits = c.digits ?? 3;
      const limit = c.limit;
      if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 0) {
        problems.push(`「${c.label}」的容許值設定無效（${String(limit)}），驗證腳本設定錯誤`);
        continue;
      }
      if (typeof c.value !== "number" || !Number.isFinite(c.value)) {
        problems.push(
          `「${c.label}」非有限值（實測 ${String(c.value)}）；必須為有限數，容許 ≤ ${formatNumber(limit, digits)}${c.unit}`,
        );
        continue;
      }
      const magnitude = c.mode === "max" ? c.value : Math.abs(c.value);
      const ratio = limit > 0 ? magnitude / limit : magnitude === 0 ? 0 : Infinity;
      this._track(c, magnitude, ratio, row);
      if (magnitude > limit) {
        const shown =
          c.mode !== "max" && c.value < 0
            ? `${formatNumber(c.value, digits)}${c.unit}（絕對值 ${formatNumber(magnitude, digits)}${c.unit}）`
            : `${formatNumber(magnitude, digits)}${c.unit}`;
        problems.push(
          `「${c.label}」超出容許：實測 ${shown}，容許 ≤ ${formatNumber(limit, digits)}${c.unit}` +
            `（超出 ${formatNumber(magnitude - limit, digits)}${c.unit}）`,
        );
      }
    }
    if (problems.length > 0) {
      this.failures.push({ target: row.target, date: row.date, group: row.group, problems });
      return false;
    }
    this.passed += 1;
    return true;
  }

  _track(c, magnitude, ratio, row) {
    const digits = c.digits ?? 3;
    let m = this.metrics.get(c.label);
    if (!m) {
      m = { label: c.label, unit: c.unit, digits, mode: c.mode === "max" ? "max" : "abs", abs: null, ratio: null };
      this.metrics.set(c.label, m);
    }
    const entry = {
      value: magnitude,
      raw: c.value,
      limit: c.limit,
      unit: c.unit,
      digits,
      target: row.target,
      date: row.date,
      ratio,
    };
    if (!m.abs || magnitude > m.abs.value) m.abs = entry;
    if (!m.ratio || ratio > m.ratio.ratio) m.ratio = entry;
  }
}

/**
 * 印出閘門摘要（最壞值/最接近門檻、失敗項目、執行錯誤、總結果），回傳是否全部通過。
 * 無論通過與否都應呼叫，確保失敗時仍看得到完整診斷。
 */
export function printGateReport(gate, { fatal = null } = {}) {
  console.log(`\n── 閘門摘要：${gate.name} ──`);
  if (gate.total > 0) {
    console.log(`檢查 ${gate.total} 筆：通過 ${gate.passed}、失敗 ${gate.total - gate.passed}。`);
    for (const m of gate.metrics.values()) {
      const describe = (w) => {
        const signedNote = m.mode === "abs" && w.raw < 0 ? `實測 ${formatNumber(w.raw, m.digits)}${m.unit}，` : "";
        return (
          `${formatNumber(w.value, m.digits)}${m.unit}（${w.target}${w.date ? ` ${w.date}` : ""}；${signedNote}` +
          `容許 ${formatNumber(w.limit, m.digits)}${m.unit}，佔 ${(w.ratio * 100).toFixed(1)}%）`
        );
      };
      const sameRow = m.abs && m.ratio && m.abs.target === m.ratio.target && m.abs.date === m.ratio.date;
      if (m.abs) console.log(`  最壞${m.label}（絕對值）：${describe(m.abs)}`);
      if (m.ratio && !sameRow) console.log(`  最接近容許值（${m.label}）：${describe(m.ratio)}`);
    }
  } else {
    console.log("沒有任何完成的比對列。");
  }
  if (gate.failures.length > 0) {
    console.log(`\n✗ 未通過項目（${gate.failures.length} 筆）：`);
    for (const f of gate.failures) {
      for (const p of f.problems) {
        console.log(`  ✗ ${f.target}${f.date ? `（${f.date}）` : ""}：${p}`);
      }
    }
  }
  if (fatal) {
    console.log(`\n✗ 執行錯誤：${fatal instanceof Error ? fatal.message : String(fatal)}`);
  }
  const ok = !fatal && gate.total > 0 && gate.failures.length === 0;
  console.log(ok ? `\n✓ ${gate.name} 全部通過` : `\n✗ ${gate.name} 未通過（見上方未通過項目）`);
  return ok;
}
