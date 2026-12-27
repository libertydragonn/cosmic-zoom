// 驗證：把專案的自轉模型（app/lib/rotation.ts）算出的「地心看到的星下點」經緯度，
// 與 JPL Horizons 的 ObsSub-LON / ObsSub-LAT 比對。
// 用法：node scripts/validate-rotation.mjs
//
// 離線可重現：只讀 data/validation/horizons/rot-*.txt 的已提交快照（13 天體 × 3 日期＝39 檔），
// 不呼叫 fetchCached、不連網、不改寫 data/raw 或 data/sources.json；缺少快照即列為失敗。
// 閘門：經度差（×cos 緯度）與緯度差各自不得超過 0.1°（見 scripts/lib/validation.mjs 的
// ROTATION_LIMIT_DEG）；任何非有限值（NaN/Infinity）一律失敗，最後以 exit code 1 結束。
import { createServer } from "vite";
import { join } from "node:path";
import { ROOT, readJson } from "./lib/common.mjs";
import {
  Gate,
  ROTATION_LIMIT_DEG,
  SnapshotError,
  SnapshotFormatError,
  assertSnapshotDir,
  formatNumber,
  printGateReport,
  readSnapshot,
} from "./lib/validation.mjs";

const TARGETS = [
  ["mercury", "199"],
  ["earth-moon", "301"],
  ["mars", "499"],
  ["jupiter", "599"],
  ["jupiter-io", "501"],
  ["jupiter-callisto", "504"],
  ["saturn", "699"],
  ["saturn-iapetus", "608"],
  ["uranus", "799"],
  ["neptune", "899"],
  ["neptune-triton", "801"],
  ["pluto", "999"],
  ["pluto-charon", "901"],
];
const DATES = ["2000-01-01", "2026-11-14", "2045-06-01"];

// 快照檔名：rot-<Horizons COMMAND>-<日期>.txt（已提交到 data/validation/horizons/）。
function horizons(cmd, date) {
  const name = `rot-${cmd}-${date}.txt`;
  const text = readSnapshot(name);
  const [header, rest] = text.split("$$SOE");
  if (header === undefined || rest === undefined || !rest.includes("$$EOE")) {
    throw new SnapshotFormatError(name, "找不到 $$SOE/$$EOE 區塊");
  }
  const headerLine = header
    .trim()
    .split("\n")
    .filter((l) => l.includes("R.A."))
    .pop();
  if (!headerLine) throw new SnapshotFormatError(name, "標頭缺少 R.A. 欄位");
  const cols = headerLine.split(",").map((s) => s.trim());
  const line = rest.split("$$EOE")[0].trim().split("\n")[0]?.trim();
  if (!line) throw new SnapshotFormatError(name, "$$SOE 與 $$EOE 之間沒有資料列");
  const row = line.split(",").map((s) => s.trim());
  // 欄位缺漏時回傳 NaN，交由有限值閘門判定失敗（不補值）。
  const get = (columnName) => {
    const idx = cols.findIndex((c) => c.startsWith(columnName));
    return idx < 0 ? NaN : Number(row[idx]);
  };
  const jdTT = 2451545 + (Date.parse(date + "T00:00:00Z") - Date.parse("2000-01-01T12:00:00Z")) / 86400000;
  return { ra: get("R.A."), dec: get("DEC"), lon: get("ObsSub-LON"), lat: get("ObsSub-LAT"), ltMin: get("1-way_down_LT"), jdTT, header };
}

const DEG = Math.PI / 180;
const gate = new Gate("validate-rotation");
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
  const rot = await server.ssrLoadModule("/app/lib/rotation.ts");
  const { OBLIQUITY } = await server.ssrLoadModule("/app/lib/constants.ts");
  const solar = await readJson(join(ROOT, "app/data/solar-system.json"));
  // Horizons 的緯度是橢球上的行星面緯度，比較前需用三軸半徑換算
  const moonRadii = {};
  for (const sys of ["earth", "jupiter", "saturn", "neptune", "pluto"]) {
    for (const m of (await readJson(join(ROOT, `public/data/moons/${sys}.json`))).moons) {
      if (m.radiiKm?.length === 3) moonRadii[m.id] = [(m.radiiKm[0] + m.radiiKm[1]) / 2, 0, m.radiiKm[2]];
    }
  }

  const frame = new Float64Array(9);
  let printedConvention = false;
  for (const [id, cmd] of TARGETS) {
    const model = rot.rotationModel(id);
    if (!model) throw new Error(`rotation.json 沒有 ${id}（app/data/rotation.json 與 TARGETS 不一致）`);
    const radii = solar.planets.find((p) => p.id === id)?.radiiKm ?? moonRadii[id];
    for (const date of DATES) {
      const row = {
        id,
        date,
        lon: NaN,
        lat: NaN,
        hLon: NaN,
        hLat: NaN,
        conv: "?",
        dLon: NaN,
        dLat: NaN,
        lonErr: NaN,
        latErr: NaN,
        ok: false,
      };
      rows.push(row);
      try {
        const h = horizons(cmd, date);
        if (!printedConvention) {
          const note = /ObsSub-LON & ObsSub-LAT[\s\S]*?(?=\n\s*\n)/.exec(h.header)?.[0];
          if (note) console.log(note.replace(/\s+/g, " ").slice(0, 600) + "\n");
          printedConvention = true;
        }
        // 目標 → 觀測者方向（黃道座標）：天球赤道方向取反再轉到黃道
        const ra = h.ra * DEG,
          de = h.dec * DEG;
        const ex = -Math.cos(de) * Math.cos(ra),
          ey = -Math.cos(de) * Math.sin(ra),
          ez = -Math.sin(de);
        const v = [ex, ey * Math.cos(OBLIQUITY) + ez * Math.sin(OBLIQUITY), -ey * Math.sin(OBLIQUITY) + ez * Math.cos(OBLIQUITY)];
        // 光行時：用光離開目標時的自轉角
        rot.bodyFrame(model, h.jdTT - h.ltMin / 1440, frame);
        const sp = rot.subPoint(frame, v);
        let lat = sp.lat;
        if (radii) lat = Math.atan(Math.tan(lat * DEG) * (radii[0] / radii[2]) ** 2) / DEG; // 換成行星面（planetodetic）緯度
        // Horizons 的經度：依標頭說明，正向自轉天體用西經；比較時兩種都換成東經
        const dE = ((sp.lonE - h.lon + 540) % 360) - 180;
        const dW = ((sp.lonE + h.lon + 540) % 360) - 180;
        const dLon = Math.abs(dE) < Math.abs(dW) ? dE : dW;
        const conv = Math.abs(dE) < Math.abs(dW) ? "E" : "W";
        const dLat = lat - h.lat;
        const lonErr = Math.abs(dLon) * Math.cos(h.lat * DEG); // 換算成大圓角度（經度差乘 cos 緯度）
        const latErr = Math.abs(dLat);
        Object.assign(row, { lon: sp.lonE, lat, hLon: h.lon, hLat: h.lat, conv, dLon, dLat, lonErr, latErr });

        const invalid = [];
        const badHorizons = [
          ["R.A.", h.ra],
          ["DEC", h.dec],
          ["ObsSub-LON", h.lon],
          ["ObsSub-LAT", h.lat],
          ["1-way_down_LT", h.ltMin],
          ["jdTT", h.jdTT],
        ].filter(([, value]) => typeof value !== "number" || !Number.isFinite(value));
        if (badHorizons.length > 0) {
          invalid.push(`Horizons 欄位含非有限值：${badHorizons.map(([k, value]) => `${k}=${value}`).join("、")}`);
        }
        const badModel = [
          ["本專案經度", sp.lonE],
          ["本專案緯度(行星面)", lat],
          ["經度差", dLon],
          ["緯度差", dLat],
        ].filter(([, value]) => typeof value !== "number" || !Number.isFinite(value));
        if (badModel.length > 0) {
          invalid.push(`自轉模型輸出含非有限值：${badModel.map(([k, value]) => `${k}=${value}`).join("、")}`);
        }
        row.ok = gate.check({ target: id, date, invalid }, [
          { label: "經度差（×cos 緯度）", value: lonErr, limit: ROTATION_LIMIT_DEG, unit: "°", digits: 3 },
          { label: "緯度差", value: latErr, limit: ROTATION_LIMIT_DEG, unit: "°", digits: 3 },
        ]);
      } catch (err) {
        if (!(err instanceof SnapshotError)) throw err;
        gate.fail({ target: id, date }, [err.message]);
      }
    }
  }

  const expected = TARGETS.length * DATES.length;
  if (gate.total !== expected) {
    gate.fail({ target: "覆蓋率", date: "validate-rotation" }, [
      `預期比對 ${expected} 筆（${TARGETS.length} 天體 × ${DATES.length} 日期），實際只執行 ${gate.total} 筆；請檢查 TARGETS 與旋轉模型。`,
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

// 無論成敗都印出已完成的逐列結果與閘門摘要。
console.log(
  `validate-rotation：唯讀 ${"data/validation/horizons/"} 的 rot-*.txt 快照（不連網、不改寫 data/raw、data/sources.json）\n`,
);
for (const r of rows) {
  console.log(
    `${r.id.padEnd(17)} ${r.date}  本專案 經${formatNumber(r.lon, 2).padStart(7)}° 緯${formatNumber(r.lat, 2).padStart(7)}°  ` +
      `Horizons 經${formatNumber(r.hLon, 2).padStart(7)}°(${r.conv}) 緯${formatNumber(r.hLat, 2).padStart(7)}°  ` +
      `差 ${formatNumber(r.dLon, 3)}° / ${formatNumber(r.dLat, 3)}°  ${r.ok ? "✓" : "✗"}`,
  );
}
if (rows.length > 0) {
  const worst = rows.reduce((m, r) => Math.max(m, r.lonErr, r.latErr), 0);
  console.log(
    `\n最大差異（換算成大圓角度）：${formatNumber(worst, 3)}°（容許 ${formatNumber(ROTATION_LIMIT_DEG, 3)}°）`,
  );
}
const ok = printGateReport(gate, { fatal });
process.exitCode = ok ? 0 : 1;
