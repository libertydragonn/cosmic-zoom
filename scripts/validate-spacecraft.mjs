// 驗證：用專案實際使用的內插程式（app/lib/spacecraft.ts 的 evalSegment）讀精簡後的軌跡檔，
// 在「不是取樣點」的時刻計算位置，與 JPL Horizons 重新查詢的結果比對。
// 用法：node scripts/validate-spacecraft.mjs
//
// 離線可重現：只讀 data/validation/horizons/sc-*.txt 的已提交快照（24 探測器 × 6 時刻＝144 檔），
// 不呼叫 fetchCached、不連網、不改寫 data/raw 或 data/sources.json；缺少快照即列為失敗。
// 閘門（見 scripts/lib/validation.mjs 的 SPACECRAFT_LIMITS）：
//   地球衛星：位置誤差 ≤ 500 km；深空：相對中心距離誤差 ≤ 0.03%。
// 任何非有限值（NaN/Infinity）或超標都會列出探測器、時刻、實測值與容許值，最後以 exit code 1 結束。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "vite";
import { APP_DATA, PUBLIC_DATA, ROOT, readJson } from "./lib/common.mjs";
import {
  Gate,
  SPACECRAFT_LIMITS,
  SnapshotError,
  SnapshotFormatError,
  assertSnapshotDir,
  formatNumber,
  printGateReport,
  readSnapshot,
} from "./lib/validation.mjs";

// 每個探測器取 6 個時刻：涵蓋期間內的固定比例，刻意避開取樣點
const FRACTIONS = [0.0137, 0.211, 0.4033, 0.6071, 0.8123, 0.9871];

// 快照檔名：sc-<Horizons ID>-<中心>-<JD>.txt（已提交到 data/validation/horizons/）。
function horizons(cmd, center, jd) {
  const name = `sc-${cmd}-${center.replace("@", "_")}-${jd.toFixed(4)}.txt`;
  const text = readSnapshot(name);
  const body = text.split("$$SOE")[1]?.split("$$EOE")[0];
  if (body === undefined) throw new SnapshotFormatError(name, "找不到 $$SOE/$$EOE 區塊");
  const line = body.trim().split("\n")[0]?.trim();
  if (!line) throw new SnapshotFormatError(name, "$$SOE 與 $$EOE 之間沒有資料列");
  const row = line.split(",").map((s) => s.trim());
  // 欄位缺漏時 Number(undefined)＝NaN，交由有限值閘門判定失敗（不補值）。
  return [Number(row[2]), Number(row[3]), Number(row[4])];
}

// 位置誤差（km）與相對中心距離的誤差（%）；任一輸入非有限值都回傳 NaN 並附上原因。
function vectorError(mine, ref) {
  const invalid = [];
  if (mine.length !== 3 || !mine.every((x) => typeof x === "number" && Number.isFinite(x))) {
    invalid.push(`本專案位置含非有限值或長度錯誤：[${mine.join(", ")}]`);
  }
  if (ref.length !== 3 || !ref.every((x) => typeof x === "number" && Number.isFinite(x))) {
    invalid.push(`Horizons 參考向量含非有限值或長度錯誤：[${ref.join(", ")}]`);
  }
  if (invalid.length > 0) return { errKm: NaN, relPct: NaN, invalid };
  const errKm = Math.hypot(mine[0] - ref[0], mine[1] - ref[1], mine[2] - ref[2]);
  const refLen = Math.hypot(...ref);
  if (!(refLen > 0)) return { errKm, relPct: NaN, invalid: ["Horizons 參考向量長度為零，無法計算相對誤差"] };
  const relPct = (errKm / refLen) * 100;
  if (!Number.isFinite(errKm) || !Number.isFinite(relPct)) {
    invalid.push(`比對結果非有限（位置誤差 ${errKm} km、相對誤差 ${relPct}%）`);
  }
  return { errKm, relPct, invalid };
}

const gate = new Gate("validate-spacecraft");
const outLines = [];
let worstKm = 0;
let worstRel = 0;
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
  const lib = await server.ssrLoadModule("/app/lib/spacecraft.ts");
  const index = await readJson(join(APP_DATA, "spacecraft.json"));
  const solar = await readJson(join(APP_DATA, "solar-system.json"));
  const naif = Object.fromEntries(solar.planets.map((p) => [p.id, p.naifId]));

  // ── 地球衛星：用 computeOrbiter（軌道根數內插）與 Horizons 地心向量比對（km）──
  const earthCraft = index.craft.filter((x) => x.elements);
  for (const c of earthCraft) {
    const buf = (await readFile(join(PUBLIC_DATA, "spacecraft", `${c.id}.bin`))).buffer;
    const fake = { rec: c, orb: new Float32Array(buf, 0, c.elements.n * 6), osc: null };
    const parts = [];
    for (const f of FRACTIONS) {
      const jd = c.coverage.start + (c.coverage.end - c.coverage.start) * f + 0.3721;
      if (jd > c.coverage.end) continue; // 超過涵蓋範圍的時刻不驗；少驗會被覆蓋率檢查擋下
      const p = [0, 0, 0];
      const label = `f=${f}、JD ${jd.toFixed(4)}`;
      try {
        lib.computeOrbiter(fake, jd, p, [0, 0, 0]);
        const ref = horizons(c.horizonsId, "500@399", jd); // 黃道座標
        const cmp = vectorError(p, ref);
        worstKm = Math.max(worstKm, cmp.errKm);
        const ok = gate.check({ target: c.id, date: label, invalid: cmp.invalid }, [
          { label: "位置誤差", value: cmp.errKm, limit: SPACECRAFT_LIMITS.earthOrbitKm, unit: " km", digits: 1 },
        ]);
        parts.push(`${formatNumber(cmp.errKm, 1)} km${ok ? "" : " ✗"}`);
      } catch (err) {
        if (!(err instanceof SnapshotError)) throw err;
        gate.fail({ target: c.id, date: label }, [err.message]);
        parts.push("缺快照 ✗");
      }
    }
    outLines.push(`${c.id.padEnd(20)} ${parts.join("  ")}`);
  }
  outLines.push(`地球衛星最大誤差：${formatNumber(worstKm, 1)} km（容許 ${formatNumber(SPACECRAFT_LIMITS.earthOrbitKm, 1)} km）\n`);

  // ── 深空：用 evalSegment（位置/速度內插）與 Horizons 以母天體為中心的向量比對（%）──
  const deepCraft = index.craft.filter((x) => !x.elements);
  for (const c of deepCraft) {
    const buf = (await readFile(join(PUBLIC_DATA, "spacecraft", `${c.id}.bin`))).buffer;
    const segs = c.segments.map((s) => ({
      center: s.center,
      t: new Float64Array(buf, s.tOff, s.n),
      pv: new Float32Array(buf, s.pvOff, s.n * 6),
      t0: s.t0,
      t1: s.t1,
    }));
    const parts = [];
    for (const f of FRACTIONS) {
      const jd = c.coverage.start + (c.coverage.end - c.coverage.start) * f;
      const seg = segs.find((s) => jd >= s.t0 && jd <= s.t1) ?? segs[segs.length - 1];
      const out = [0, 0, 0, 0, 0, 0];
      const label = `f=${f}、JD ${jd.toFixed(4)}、中心 ${seg.center}`;
      try {
        lib.evalSegment(seg, jd, out);
        const center = seg.center === "sun" ? "500@10" : `500@${naif[seg.center]}`;
        const ref = horizons(c.horizonsId, center, jd);
        const cmp = vectorError([out[0], out[1], out[2]], ref);
        worstRel = Math.max(worstRel, cmp.relPct);
        const ok = gate.check({ target: c.id, date: label, invalid: cmp.invalid }, [
          { label: "相對誤差", value: cmp.relPct, limit: SPACECRAFT_LIMITS.deepSpacePct, unit: "%", digits: 4 },
        ]);
        parts.push(`${seg.center === "sun" ? "日心" : seg.center} ${formatNumber(cmp.relPct, 4)}%${ok ? "" : " ✗"}`);
      } catch (err) {
        if (!(err instanceof SnapshotError)) throw err;
        gate.fail({ target: c.id, date: label }, [err.message]);
        parts.push("缺快照 ✗");
      }
    }
    outLines.push(`${c.id.padEnd(20)} ${parts.join("  ")}`);
  }
  outLines.push(`\n深空最大誤差：到中心距離的 ${formatNumber(worstRel, 4)}%（容許 ${formatNumber(SPACECRAFT_LIMITS.deepSpacePct, 4)}%）`);

  const expected = (earthCraft.length + deepCraft.length) * FRACTIONS.length;
  if (gate.total !== expected) {
    gate.fail({ target: "覆蓋率", date: "validate-spacecraft" }, [
      `預期比對 ${expected} 筆（${index.craft.length} 個探測器 × ${FRACTIONS.length} 個時刻），實際只執行 ${gate.total} 筆；` +
        `可能有探測器的軌跡資料缺漏，或 JD 超出 coverage 而被略過。`,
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

// 無論成敗都印出已完成的逐探測器結果與閘門摘要。
console.log(
  `validate-spacecraft：唯讀 ${"data/validation/horizons/"} 的 sc-*.txt 快照（不連網、不改寫 data/raw、data/sources.json）\n`,
);
for (const line of outLines) console.log(line);
const ok = printGateReport(gate, { fatal });
process.exitCode = ok ? 0 : 1;
