// 驗證：把專案實際使用的軌道計算程式（app/lib）與 JPL Horizons 的向量星曆比對。
// 用法：node scripts/validate-orbits.mjs [--moons]
//
// 離線可重現：只讀 data/validation/horizons/ 的已提交快照（預設 51 檔；加 --moons 共 95 檔），
// 不呼叫 fetchCached、不連網、不改寫 data/raw 或 data/sources.json；缺少快照即列為失敗。
// 門檻見 scripts/lib/validation.mjs 的 ORBIT_LIMITS；任何非有限值（NaN/Infinity）或超標
// 都會列出天體、日期、實測值與容許值，最後以 exit code 1 結束；全部通過則 exit 0。
import { createServer } from "vite";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { PUBLIC_DATA, ROOT } from "./lib/common.mjs";
import {
  Gate,
  ORBIT_LIMITS,
  SnapshotError,
  SnapshotFormatError,
  assertSnapshotDir,
  formatNumber,
  printGateReport,
  readSnapshot,
} from "./lib/validation.mjs";

const DATES = [
  ["1900-01-01", 2415020.5],
  ["2000-01-01", 2451544.5],
  ["2026-11-14", 2461358.5],
];
const WITH_MOONS = process.argv.includes("--moons");
const SAMPLE_MOONS = new Set([
  "Moon", "Phobos", "Deimos", "Io", "Europa", "Ganymede", "Callisto", "Himalia", "Carme", "Mimas", "Titan",
  "Iapetus", "Phoebe", "Miranda", "Titania", "Oberon", "Sycorax", "Triton", "Nereid", "Proteus", "Charon", "Hydra",
]);
const PLANET_CENTERS = { earth: 399, mars: 499, jupiter: 599, saturn: 699, uranus: 799, neptune: 899, pluto: 999 };
const KIND_LABEL = { planet: "行星", dwarf: "矮行星", moon: "衛星" };

// 與原 data/raw/validate 相同的快照檔名（已提交到 data/validation/horizons/<檔名>）。
function horizonsName(command, center, date) {
  return `${command.replace(/\W/g, "")}-${center.replace("@", "_")}-${date}.txt`;
}

function horizonsVector(command, center, date) {
  const name = horizonsName(command, center, date);
  const text = readSnapshot(name);
  const body = text.split("$$SOE")[1]?.split("$$EOE")[0];
  if (body === undefined) throw new SnapshotFormatError(name, "找不到 $$SOE/$$EOE 區塊");
  const line = body.trim().split("\n")[0]?.trim();
  if (!line) throw new SnapshotFormatError(name, "$$SOE 與 $$EOE 之間沒有資料列");
  const cols = line.split(",");
  return [Number(cols[2]), Number(cols[3]), Number(cols[4])];
}

function compare(mine, ref) {
  const invalid = [];
  if (mine.length !== 3 || !mine.every((x) => typeof x === "number" && Number.isFinite(x))) {
    invalid.push(`本專案位置含非有限值或長度錯誤：[${mine.join(", ")}]`);
  }
  if (ref.length !== 3 || !ref.every((x) => typeof x === "number" && Number.isFinite(x))) {
    invalid.push(`Horizons 參考向量含非有限值或長度錯誤：[${ref.join(", ")}]`);
  }
  if (invalid.length > 0) return { angDeg: NaN, distErrPct: NaN, invalid };
  const lm = Math.hypot(...mine);
  const lr = Math.hypot(...ref);
  if (!(lm > 0) || !(lr > 0)) {
    return { angDeg: NaN, distErrPct: NaN, invalid: [`位置向量長度必須為正（本專案 ${lm} km、Horizons ${lr} km）`] };
  }
  const dot = mine[0] * ref[0] + mine[1] * ref[1] + mine[2] * ref[2];
  const angDeg = (Math.acos(Math.min(1, Math.max(-1, dot / (lm * lr)))) * 180) / Math.PI;
  const distErrPct = ((lm - lr) / lr) * 100;
  if (!Number.isFinite(angDeg) || !Number.isFinite(distErrPct)) {
    invalid.push(`比對結果非有限（方向誤差 ${angDeg}°、距離誤差 ${distErrPct}%）`);
  }
  return { angDeg, distErrPct, invalid };
}

const gate = new Gate("validate-orbits");
const rows = [];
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

  // ── 太陽系行星與矮行星（日心黃道向量）──
  const helio = lib.bodies.filter((b) => b.kind === "planet" || b.kind === "dwarf");
  for (const b of helio) {
    // 地球的根數是地月系質心，所以與 Horizons 的質心 (3) 比對
    const command = b.id === "earth" ? "3" : b.kind === "planet" ? String(b.data.naifId) : `DES=${b.data.spkId};`;
    for (const [date, jd] of DATES) {
      const limit = b.kind === "planet" ? ORBIT_LIMITS.planet : ORBIT_LIMITS.dwarf[date];
      if (!limit) throw new Error(`ORBIT_LIMITS 缺少 ${b.kind} 在 ${date} 的門檻設定`);
      const row = { body: b.en, kind: b.kind, date, angDeg: NaN, distErrPct: NaN, limit, ok: false };
      rows.push(row);
      try {
        lib.updateBodies(jd);
        const ref = horizonsVector(command, "500@10", date);
        const cmp = compare(Array.from(b.pos), ref);
        Object.assign(row, { angDeg: cmp.angDeg, distErrPct: cmp.distErrPct });
        row.ok = gate.check({ target: b.en, date, group: b.kind, invalid: cmp.invalid }, [
          { label: "方向誤差", value: cmp.angDeg, limit: limit.angDeg, unit: "°", digits: 3 },
          { label: "距離誤差", value: cmp.distErrPct, limit: limit.distPct, unit: "%", digits: 3 },
        ]);
      } catch (err) {
        if (!(err instanceof SnapshotError)) throw err;
        gate.fail({ target: b.en, date, group: b.kind }, [err.message]);
      }
    }
  }

  // ── 抽樣衛星（相對母行星的向量；僅 2000 與 2026 兩個日期）──
  if (WITH_MOONS) {
    const moonsModule = await server.ssrLoadModule("/app/lib/moons.ts");
    for (const [planetId, center] of Object.entries(PLANET_CENTERS)) {
      const file = join(PUBLIC_DATA, "moons", `${planetId}.json`);
      if (!existsSync(file)) continue;
      moonsModule.addMoonSystem(planetId, JSON.parse(readFileSync(file, "utf8")));
      const planet = lib.getBody(planetId);
      if (!planet) continue;
      for (const m of planet.children) {
        if (!SAMPLE_MOONS.has(m.en)) continue;
        for (const [date, jd] of DATES.slice(1)) {
          const target = `${planet.en}/${m.en}`;
          const limit = ORBIT_LIMITS.moon[date];
          if (!limit) throw new Error(`ORBIT_LIMITS 缺少 moon 在 ${date} 的門檻設定`);
          const row = { body: target, kind: "moon", date, angDeg: NaN, distErrPct: NaN, limit, ok: false };
          rows.push(row);
          try {
            lib.updateBodies(jd);
            const ref = horizonsVector(String(m.data.naifId), `500@${center}`, date);
            const rel = [m.pos[0] - planet.pos[0], m.pos[1] - planet.pos[1], m.pos[2] - planet.pos[2]];
            const cmp = compare(rel, ref);
            Object.assign(row, { angDeg: cmp.angDeg, distErrPct: cmp.distErrPct });
            row.ok = gate.check({ target, date, group: "moon", invalid: cmp.invalid }, [
              { label: "方向誤差", value: cmp.angDeg, limit: limit.angDeg, unit: "°", digits: 3 },
              { label: "距離誤差", value: cmp.distErrPct, limit: limit.distPct, unit: "%", digits: 3 },
            ]);
          } catch (err) {
            if (!(err instanceof SnapshotError)) throw err;
            gate.fail({ target, date, group: "moon" }, [err.message]);
          }
        }
      }
    }
  }

  // 覆蓋率：避免資料缺檔（例如衛星 JSON 少了抽樣衛星）造成「少驗就過」。
  const expected = helio.length * DATES.length + (WITH_MOONS ? SAMPLE_MOONS.size * (DATES.length - 1) : 0);
  if (gate.total !== expected) {
    gate.fail({ target: "覆蓋率", date: "validate-orbits" }, [
      `預期比對 ${expected} 筆（行星/矮行星 ${helio.length} 天體 × ${DATES.length} 日期` +
        `${WITH_MOONS ? ` + 抽樣衛星 ${SAMPLE_MOONS.size} 顆 × ${DATES.length - 1} 日期` : ""}），實際只執行 ${gate.total} 筆；` +
        `可能有天體或衛星資料缺漏，請檢查 app/data/solar-system.json、public/data/moons/*.json 與 SAMPLE_MOONS。`,
    ]);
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

// 無論成敗都印出已完成的表格與閘門摘要。
console.log(
  `validate-orbits：唯讀 ${"data/validation/horizons/"} 快照（${WITH_MOONS ? "含 --moons 抽樣衛星" : "行星/矮行星"}；不連網、不改寫 data/raw、data/sources.json）\n`,
);
if (rows.length > 0) {
  console.table(
    rows.map((r) => ({
      類別: KIND_LABEL[r.kind] ?? r.kind,
      天體: r.body,
      日期: r.date,
      "方向誤差(°)": formatNumber(r.angDeg, 3),
      "容許(°)": String(r.limit.angDeg),
      "距離誤差(%)": formatNumber(r.distErrPct, 3),
      "容許(%)": String(r.limit.distPct),
      結果: r.ok ? "✓" : "✗",
    })),
  );
}
const ok = printGateReport(gate, { fatal });
process.exitCode = ok ? 0 : 1;
