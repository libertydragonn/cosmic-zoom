// 產生本機／離線用的在軌衛星靜態快照：public/data/constellations/active.json（精簡格式）。
//
// 生產環境由 Netlify 排程函式（netlify/functions/refresh-constellations.mts）直接向 CelesTrak
// GROUP=active 下載最新 GP 並存入 Netlify Blobs；這個靜態檔只作為沒有 Netlify Function 的
// 本機 dev／preview（或函式暫時失敗時）的 fallback，前端會優先嘗試 /.netlify/functions/constellations。
//
// 為了不增加 CelesTrak 的負擔，這個腳本不直接抓 CelesTrak，而是讀取公開鏡像
// LatidudeMaps/satellite-data-processor 的每日彙整（其中 CONSTELLATION_ID="active" 的資料
// 即 CelesTrak 的 active 群組），並在 metadata 標明 snapshot 來源。--force 可重新下載鏡像。
// 用法：node scripts/fetch-constellations-snapshot.mjs [--force]
import { join } from "node:path";
import { PUBLIC_DATA, fetchCached, readJson, sourceInfo, writeJson } from "./lib/common.mjs";
import {
  CONSTELLATION_SNAPSHOT_KEY,
  CONSTELLATION_SNAPSHOT_MAX_AGE_DAYS,
  CONSTELLATION_SNAPSHOT_URL,
  CONSTELLATION_SNAPSHOT_VIA,
  buildConstellationPayload,
  validateConstellationPayload,
} from "../netlify/lib/constellations-core.js";

const gz = await fetchCached(CONSTELLATION_SNAPSHOT_KEY, CONSTELLATION_SNAPSHOT_URL, { binary: true });
const aggregate = JSON.parse(gz.toString("utf8"));
const upstreamFetchedAt = aggregate?.metadata?.fetchDate;
if (typeof upstreamFetchedAt !== "string" || Number.isNaN(Date.parse(upstreamFetchedAt))) {
  throw new Error("鏡像檔缺少合法的 metadata.fetchDate");
}
const ageDays = (Date.now() - Date.parse(upstreamFetchedAt)) / 86400000;
if (ageDays > CONSTELLATION_SNAPSHOT_MAX_AGE_DAYS) {
  throw new Error(`鏡像快照已 ${ageDays.toFixed(1)} 天未更新（上限 ${CONSTELLATION_SNAPSHOT_MAX_AGE_DAYS} 天）；請稍後再試或改用 Netlify 函式`);
}
if (!Array.isArray(aggregate?.satellites)) throw new Error("鏡像檔缺少 satellites 陣列");
const activeRows = aggregate.satellites.filter((r) => r && r.CONSTELLATION_ID === "active");
if (activeRows.length === 0) throw new Error("鏡像檔中找不到 CONSTELLATION_ID=active 的資料");

const info = await sourceInfo(CONSTELLATION_SNAPSHOT_KEY);
const payload = buildConstellationPayload(activeRows, {
  fetchedAt: new Date().toISOString(),
  upstreamFetchedAt,
  snapshot: {
    via: CONSTELLATION_SNAPSHOT_VIA,
    url: CONSTELLATION_SNAPSHOT_URL,
    sha256: info?.sha256 ?? "",
  },
});
const errors = validateConstellationPayload(payload);
if (errors.length > 0) throw new Error(`快照驗證失敗：\n${errors.slice(0, 8).join("\n")}`);

await writeJson(join(PUBLIC_DATA, "constellations/active.json"), payload, { pretty: false });
console.log(
  `在軌衛星快照：${payload.meta.count} 顆（${payload.meta.categories.map((c) => `${c.id} ${c.count}`).join("、")}）；` +
    `鏡像資料時間 ${upstreamFetchedAt}；寫入 public/data/constellations/active.json`,
);
