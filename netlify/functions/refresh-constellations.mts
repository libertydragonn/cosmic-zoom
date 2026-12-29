// 排程：向 CelesTrak GP 下載 GROUP=active 在軌衛星目錄，存到 Netlify Blobs。
//
// CelesTrak 的 GP 資料一天只更新 2–3 次，且每個更新週期只允許下載一次（重複要求會回 403）。
// 因此每 4 小時（UTC 的 :17）才嘗試一次：若遇到 403 表示這個週期沒有新資料，保留 Blobs 內
// 上一份成功目錄即可；不重試、不覆蓋。網路／5xx／格式錯誤時也保留上一份，並讓排程失敗以便
// 在 Netlify Functions 記錄中看到。CelesTrak 的更新時間並非固定，實際資料時間以
// constellations.json 的 fetchedAt 為準。
//
// 網站由 netlify/functions/constellations.mts（/.netlify/functions/constellations）讀取這份資料。
import { getStore } from "@netlify/blobs";
import type { Config } from "@netlify/functions";
import type { ConstellationPayload } from "../lib/constellations-core.js";
import {
  CONSTELLATION_STORE_KEY,
  CONSTELLATION_STORE_NAME,
  refreshConstellations,
} from "../lib/constellation-refresh";

export default async (req: Request) => {
  const { next_run } = (await req.json().catch(() => ({}))) as { next_run?: string };
  const store = getStore(CONSTELLATION_STORE_NAME);
  const prev = (await store.get(CONSTELLATION_STORE_KEY, { type: "json" })) as ConstellationPayload | null;
  const result = await refreshConstellations(prev);
  if (result.error) {
    console.error(result.message);
    throw new Error(result.message);
  }
  if (result.updated && result.payload) await store.setJSON(CONSTELLATION_STORE_KEY, result.payload);
  console.log(result.message + (next_run ? `；下次排程 ${next_run}` : ""));
  return Response.json({ ok: true, updated: result.updated, count: result.payload?.meta.count ?? 0, message: result.message });
};

export const config: Config = {
  // 每 4 小時的 :17（UTC）。CelesTrak GP 一天更新 2–3 次；4 小時間隔可降低 403 機率，
  // 並確保有新資料時最慢在約 4 小時內抓到（通常更快）。若該週期尚未更新，403 會被視為
  // 「還沒有新資料」而非失敗。
  schedule: "17 */4 * * *",
};
