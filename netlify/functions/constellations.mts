// 提供最新的在軌衛星目錄（CelesTrak GROUP=active），由 refresh-constellations 排程函式
// 定期更新並存在 Netlify Blobs。網址：/.netlify/functions/constellations
//
// 還沒有任何資料時（例如剛部署、排程尚未執行），就地向 CelesTrak 取一次並存起來。
// 若 CelesTrak 回 403（此週期已下載過／尚未更新）而 Blobs 也沒有舊資料，回 502 讓前端
// fallback 到已提交的 public/data/constellations/active.json。
import { getStore } from "@netlify/blobs";
import type { ConstellationPayload } from "../lib/constellations-core.js";
import {
  CONSTELLATION_STORE_KEY,
  CONSTELLATION_STORE_NAME,
  refreshConstellations,
} from "../lib/constellation-refresh";

export default async () => {
  const store = getStore(CONSTELLATION_STORE_NAME);
  let data = (await store.get(CONSTELLATION_STORE_KEY, { type: "json" })) as ConstellationPayload | null;
  if (!data) {
    const result = await refreshConstellations(null);
    if (!result.payload) {
      console.error(result.message);
      return Response.json({ error: result.message }, { status: result.error ? 502 : 503 });
    }
    data = result.payload;
    await store.setJSON(CONSTELLATION_STORE_KEY, data);
    console.log(result.message);
  }
  return Response.json(data, {
    headers: {
      // 目錄由 4 小時排程更新；瀏覽器快取 10 分鐘、CDN 快取 30 分鐘，可在背景重新驗證。
      "cache-control": "public, max-age=600",
      "netlify-cdn-cache-control": "public, s-maxage=1800, stale-while-revalidate=86400",
    },
  });
};
