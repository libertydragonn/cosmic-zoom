// 除錯用：在衛星根數的曆元時刻，比較軌道面法向量與面內相位。
// 用法：node scripts/validate-moons.mjs [衛星英文名 ...]
//
// 離線可重現：只讀 data/validation/horizons/state-*.txt 的已提交快照（HEAD 共 109 檔），
// 不呼叫 fetchCached、不連網、不改寫 data/raw 或 data/sources.json；缺少快照即失敗。
// 離線涵蓋範圍：HEAD 的 state 快照只夠驗 21 顆衛星 × 3 個曆元＝63 筆（Carme、Himalia、Mimas、
// 外衛星群與主要衛星）；其餘衛星沒有已提交的 state 快照，預設明確略過且不補下載。
// 明確指定名稱但缺快照、或名稱不存在時，列為失敗（exit 1）。
// 閘門（見 scripts/lib/validation.mjs 的 MOON_STATE_LIMITS）：法向量差 ≤ 5°、相位差 ≤ 45°、
// 距離比偏差 ≤ 20%；任何非有限值（NaN/Infinity）一律失敗。
// 本腳本為除錯工具，不在 npm run validate 的 CI 路徑中。
import { createServer } from "vite";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { PUBLIC_DATA, ROOT } from "./lib/common.mjs";
import {
  Gate,
  MOON_STATE_LIMITS,
  SnapshotError,
  SnapshotFormatError,
  assertSnapshotDir,
  formatNumber,
  printGateReport,
  readSnapshot,
  snapshotExists,
} from "./lib/validation.mjs";

const CENTERS = { earth: 399, mars: 499, jupiter: 599, saturn: 699, uranus: 799, neptune: 899, pluto: 999 };
// 與 orbit-fit 擬合時相同的三個曆元：根數曆元、+136 天、-3650 天。
const EPOCH_OFFSETS = [0, 136, -3650];

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => {
  const l = Math.hypot(...a);
  // 零向量或非有限值回傳 NaN 向量，讓下游產生 NaN 並被有限值閘門擋下（不補值）。
  return l > 0 && Number.isFinite(l) ? a.map((x) => x / l) : a.map(() => NaN);
};
const ang = (a, b) => {
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  return (Math.acos(Math.max(-1, Math.min(1, dot))) * 180) / Math.PI;
};

// 快照檔名：state-<naifId>-<母行星中心>-<jd>.txt（已提交到 data/validation/horizons/）。
function state(command, center, jd) {
  const name = `state-${command}-${center}-${jd}.txt`;
  const text = readSnapshot(name);
  const body = text.split("$$SOE")[1]?.split("$$EOE")[0];
  if (body === undefined) throw new SnapshotFormatError(name, "找不到 $$SOE/$$EOE 區塊");
  const line = body.trim().split("\n")[0]?.trim();
  if (!line) throw new SnapshotFormatError(name, "$$SOE 與 $$EOE 之間沒有資料列");
  const c = line.split(",").map(Number);
  // 欄位缺漏時為 NaN，交由有限值閘門判定失敗（不補值）。
  return { r: [c[2], c[3], c[4]], v: [c[5], c[6], c[7]] };
}

const gate = new Gate("validate-moons");
const rows = [];
let coverageNote = "";
let fatal = null;
let server;

try {
  assertSnapshotDir();
  server = await createServer({
    configFile: false,
    root: ROOT,
    resolve: { alias: { "~": join(ROOT, "app") } },
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    logLevel: "error",
  });
  const lib = await server.ssrLoadModule("/app/lib/bodies.ts");
  const moonsModule = await server.ssrLoadModule("/app/lib/moons.ts");
  const names = process.argv.slice(2);
  const seen = new Set();
  let covered = 0;
  let skipped = 0;
  const missingNamed = [];

  for (const [planetId, center] of Object.entries(CENTERS)) {
    moonsModule.addMoonSystem(planetId, JSON.parse(readFileSync(join(PUBLIC_DATA, "moons", `${planetId}.json`), "utf8")));
    const planet = lib.getBody(planetId);
    if (!planet) continue;
    for (const m of planet.children) {
      const target = `${planet.en}/${m.en}`;
      const wanted = names.length === 0 || names.includes(m.en);
      if (!wanted) continue;
      if (names.length > 0) seen.add(m.en);
      const jds = EPOCH_OFFSETS.map((offset) => m.data.orbit.epochJd + offset);
      const snapshotNames = jds.map((jd) => `state-${m.data.naifId}-${center}-${jd}.txt`);
      const missing = snapshotNames.filter((name) => !snapshotExists(name));
      if (missing.length > 0) {
        // 沒有已提交快照：絕不補下載。預設模式略過未涵蓋的衛星；明確指定名稱時視為失敗。
        if (names.length > 0) {
          missingNamed.push(target);
          gate.fail({ target, date: "state 快照" }, [
            `缺少已提交快照 ${missing.join("、")}；validate-moons 只讀 ${"data/validation/horizons"}，不會下載（請勿用舊版 fetchCached 補檔，會污染 data/sources.json）。`,
          ]);
        } else {
          skipped += 1;
        }
        continue;
      }
      for (let k = 0; k < jds.length; k++) {
        const jd = jds[k];
        const row = { target, frame: m.data.mean.frame, jd, normal: NaN, phase: NaN, ratio: NaN, ok: false };
        rows.push(row);
        try {
          lib.updateBodies(jd);
          const ref = state(m.data.naifId, center, jd);
          const rel = [m.pos[0] - planet.pos[0], m.pos[1] - planet.pos[1], m.pos[2] - planet.pos[2]];
          const nMine = norm(cross(Array.from(m.P), Array.from(m.Q)));
          const nRef = norm(cross(ref.r, ref.v));
          const normal = ang(nMine, nRef);
          // 面內相位：把兩個位置向量都投影到 Horizons 的軌道面再比較
          const ex = norm(ref.r);
          const ey = cross(nRef, ex);
          const phase =
            (Math.atan2(rel[0] * ey[0] + rel[1] * ey[1] + rel[2] * ey[2], rel[0] * ex[0] + rel[1] * ex[1] + rel[2] * ex[2]) * 180) /
            Math.PI;
          const distMine = Math.hypot(...rel);
          const distRef = Math.hypot(...ref.r);
          const ratio = distMine / distRef;
          Object.assign(row, { normal, phase, ratio });

          const invalid = [];
          for (const [label, vec] of [
            ["本專案位置", rel],
            ["Horizons 位置", ref.r],
            ["本專案法向量", nMine],
            ["Horizons 法向量", nRef],
          ]) {
            if (vec.length !== 3 || !vec.every((x) => typeof x === "number" && Number.isFinite(x))) {
              invalid.push(`${label}含非有限值或長度錯誤：[${vec.join(", ")}]`);
            }
          }
          if (!Number.isFinite(distMine) || !Number.isFinite(distRef)) {
            invalid.push(`距離非有限（本專案 ${distMine} km、Horizons ${distRef} km）`);
          }
          row.ok = gate.check({ target, date: `jd=${jd}`, invalid }, [
            { label: "法向量差", value: normal, limit: MOON_STATE_LIMITS.normalDeg, unit: "°", digits: 3 },
            { label: "相位差", value: phase, limit: MOON_STATE_LIMITS.phaseDeg, unit: "°", digits: 3 },
            { label: "距離比偏差", value: (ratio - 1) * 100, limit: MOON_STATE_LIMITS.distanceRatioPct, unit: "%", digits: 3 },
          ]);
        } catch (err) {
          if (!(err instanceof SnapshotError)) throw err;
          gate.fail({ target, date: `jd=${jd}` }, [err.message]);
        }
      }
      covered += 1;
    }
  }

  if (names.length > 0) {
    const unknown = names.filter((name) => !seen.has(name));
    if (unknown.length > 0) {
      gate.fail({ target: "名稱篩選", date: "validate-moons" }, [
        `找不到符合的衛星：${unknown.join("、")}（請用英文名，例如 Moon、Carme、Titan、Mimas）。`,
      ]);
    }
    coverageNote =
      `指定衛星：${names.join("、")}；離線快照可完整驗證 ${covered} 顆 × 3 曆元 = ${rows.length} 筆` +
      `${missingNamed.length > 0 ? `；${missingNamed.length} 顆因缺少已提交快照而未能比對（見下方未通過項目）` : ""}。`;
  } else {
    coverageNote =
      `離線快照涵蓋 ${covered} 顆衛星 × 3 曆元 = ${rows.length} 筆；` +
      `${skipped} 顆衛星沒有已提交的完整 state 快照，已略過（不補下載；此腳本為除錯用，不在 npm run validate）。`;
    if (covered === 0) {
      gate.fail({ target: "覆蓋率", date: "validate-moons" }, [
        `沒有任何衛星具備三個曆元的已提交 state 快照（${"data/validation/horizons"}）；無法驗證，請還原快照後重跑。`,
      ]);
    }
  }
} catch (err) {
  fatal = err;
} finally {
  if (server) {
    try {
      await server.close();
    } catch (err) {
      fatal ??= err;
    }
  }
}

// 無論成敗都印出已完成的逐列結果與閘門摘要。
console.log(
  `validate-moons：唯讀 ${"data/validation/horizons/"} 的 state-*.txt 快照（不連網、不改寫 data/raw、data/sources.json）`,
);
if (coverageNote) console.log(coverageNote);
console.log("");
for (const r of rows) {
  console.log(
    `${r.target.padEnd(22)} ${String(r.frame).padEnd(10)} jd=${r.jd}  法向量差 ${formatNumber(r.normal, 3)}°  相位差 ${formatNumber(r.phase, 3)}°  ` +
      `距離比 ${formatNumber(r.ratio, 4)}  ${r.ok ? "✓" : "✗"}`,
  );
}
const ok = printGateReport(gate, { fatal });
process.exitCode = ok ? 0 : 1;
