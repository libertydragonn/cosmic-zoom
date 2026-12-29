// Gaia DR3 25–50 pc 近鄰星補充層（原型）。資料在背景下載，只作為恆星點雲的補充：
// 不登錄 Entity，也不提供名稱、搜尋或標籤；側欄與標籤仍只使用 HYG 星表。
// 每顆星 5 個 float32：x, y, z（光年，日心 J2000 黃道）、G 波段絕對星等、Gaia BP−RP 色指數。

/** gaia.json 的 ranges（由 scripts/fetch-gaia-stars.mjs 產生）。 */
export interface GaiaRanges {
  /** 換算後的距離範圍（秒差距）。 */
  distancePc: [number, number];
  /** G 波段絕對星等範圍。 */
  absG: [number, number];
  /** BP−RP 色指數範圍。 */
  bpRp: [number, number];
}

/** gaia.json 的 metadata（由 scripts/fetch-gaia-stars.mjs 產生；欄位與 scripts/lib/gaia.mjs 對齊）。 */
export interface GaiaMeta {
  generatedBy: string;
  source: string;
  credit: string;
  license: string;
  retrievedAt: string;
  rawSourceKey: string;
  query: string;
  selection: string;
  count: number;
  expectedCount: number;
  layout: string[];
  frame: string;
  sort: string;
  referenceEpoch: string;
  gaiaEpoch: string;
  epochMethod: string;
  distanceMethod: string;
  magnitudeMethod: string;
  colorMethod: string;
  extinctionCorrected: boolean;
  bailerJonesUsed: boolean;
  completenessNote: string;
  ranges: GaiaRanges;
}

export interface GaiaData {
  /** 每顆 5 個值：x, y, z（光年，J2000 黃道，日心）、G 波段絕對星等、BP−RP。 */
  buffer: Float32Array;
  count: number;
  meta: GaiaMeta;
}

let promise: Promise<GaiaData> | null = null;

/** 載入 Gaia 補充恆星；與 HYG 分開快取，失敗時清除快取，下次呼叫可重試。 */
export function loadGaiaStars(): Promise<GaiaData> {
  promise ??= (async () => {
    // BASE_URL 前綴與 HYG 的 loadStars() 一致
    const base = `${import.meta.env.BASE_URL}data/stars/`;
    const [binRes, jsonRes] = await Promise.all([fetch(base + "gaia.bin"), fetch(base + "gaia.json")]);
    if (!binRes.ok || !jsonRes.ok) throw new Error(`HTTP ${binRes.status}/${jsonRes.status}`);
    const buffer = new Float32Array(await binRes.arrayBuffer());
    const json = (await jsonRes.json()) as Partial<GaiaMeta> | null;
    const count = json?.count;
    // 筆數以 gaia.json 為準；二進位檔長度必須剛好是 count × 5 個 float32，否則視為損毀
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
      throw new Error("gaia.json 缺少有效的 count");
    }
    if (buffer.length !== count * 5) {
      throw new Error(`gaia.bin 長度不符：有 ${buffer.length} 個值，預期 count × 5 = ${count * 5}`);
    }
    return { buffer, count, meta: json as GaiaMeta };
  })();
  promise.catch(() => {
    promise = null;
  });
  return promise;
}
