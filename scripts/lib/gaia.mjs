// Gaia DR3 25–50 pc 近鄰星補充層的共用設定（擷取腳本、完整性檢查、DATA_GAPS 共用）。
//
// 設計目的：HYG 已提供亮星、具名星與 25 pc 內的恆星；這個補充層只收 25–50 pc、
// G ≥ 8 的暗星，因此不依賴名稱交叉比對，也不與 HYG 的「V ≤ 6.5 或 d ≤ 25 pc」選集重疊。
// 這是原型，只處理「位置 + G 波段絕對星等 + BP−RP 顏色」，尚未加入自行運動動畫、
// Bailer-Jones 距離或消光修正；所有近似都明列在 gaia.json 與 README。

export const GAIA_RAW_KEY = "gaia/gaia-dr3-near25-50pc.csv";
export const GAIA_RAW_REL = `data/raw/${GAIA_RAW_KEY}`;
export const GAIA_TABLE = "gaiadr3.gaia_source_lite";
export const GAIA_TAP_URL = "https://gea.esac.esa.int/tap-server/tap/sync";
export const GAIA_SOURCE_URL = "https://www.cosmos.esa.int/web/gaia/dr3";
export const GAIA_SOURCE = `ESA Gaia Data Release 3（Gaia DR3）, ${GAIA_TABLE} — ${GAIA_SOURCE_URL}`;
export const GAIA_CREDIT = "ESA/Gaia/DPAC";
export const GAIA_LICENSE = "CC BY-SA 3.0 IGO";

// 目前 Gaia DR3 在下列選取下回傳的固定筆數（DR3 已凍結；若未來改查詢請同步更新設定與文件）。
export const GAIA_EXPECTED_COUNT = 25649;

export const GAIA_EPOCH_JYEAR = 2016.0;
export const GAIA_TARGET_EPOCH_JYEAR = 2000.0;
/** Gaia DR3 全域視差零點近似值（mas）；只加在距離換算，不改變原始視差與選取條件。 */
export const GAIA_PARALLAX_ZERO_POINT_MAS = 0.017;
/** IAU 2015 B2 秒差距換算光年（與 app/lib/constants.ts 相同定義）。 */
export const GAIA_LY_PER_PC = 3.2615637771674337;
/** 套用零點修正後，原始視差 20–40 mas 對應的距離範圍（pc）；留一點數值餘裕。 */
export const GAIA_DISTANCE_PC_RANGE = [24.98, 50.0];

export const GAIA_COLUMNS = [
  "source_id",
  "ra",
  "dec",
  "parallax",
  "parallax_over_error",
  "phot_g_mean_mag",
  "bp_rp",
  "pmra",
  "pmdec",
  "ruwe",
];

export const GAIA_QUERY =
  `SELECT ${GAIA_COLUMNS.join(", ")} FROM ${GAIA_TABLE} WHERE ` +
  "parallax > 20 AND parallax <= 40 AND parallax_over_error > 20 AND ruwe < 1.4 " +
  "AND phot_g_mean_mag >= 8 AND phot_g_mean_mag IS NOT NULL AND bp_rp IS NOT NULL " +
  "AND pmra IS NOT NULL AND pmdec IS NOT NULL";

export const GAIA_SELECTION_ZH =
  "原始視差 20–40 mas（約 25–50 pc）、G ≥ 8、parallax_over_error > 20、ruwe < 1.4；BP−RP、pmra、pmdec 均非空";

export const GAIA_LAYOUT = ["x (ly)", "y (ly)", "z (ly)", "absG (mag)", "bp_rp (mag)"];

export const GAIA_DISTANCE_METHOD = `d_pc = 1000 / (parallax + ${GAIA_PARALLAX_ZERO_POINT_MAS} mas)；未使用 Bailer-Jones 或 GSP-Phot 距離`;
export const GAIA_EPOCH_METHOD =
  `Gaia DR3 參考曆元 J${GAIA_EPOCH_JYEAR.toFixed(1)} 的 ra/dec，以 pmra/pmdec 線性傳播 ` +
  `${(GAIA_TARGET_EPOCH_JYEAR - GAIA_EPOCH_JYEAR).toFixed(0)} 年至 J${GAIA_TARGET_EPOCH_JYEAR.toFixed(1)}；忽略透視加速度與逕向速度`;
export const GAIA_MAGNITUDE_METHOD =
  "absG = phot_g_mean_mag − 5 log10(d_pc / 10)；G 波段絕對星等，未修正消光；與 HYG 的 V 波段不可視為同一波段";
export const GAIA_COLOR_METHOD =
  "bp_rp = Gaia BP−RP 色指數（不是 B−V）；前端以獨立的近似色表轉成顯示顏色，作美術近似，不是光度學的校正";
export const GAIA_FRAME = "J2000 黃道座標，原點為太陽，單位光年";

/** 同步 TAP GET URL（CSV）；scripts/fetch-gaia-stars.mjs 沿用這份查詢。 */
export function gaiaTapUrl(format = "csv") {
  return (
    `${GAIA_TAP_URL}?` +
    new URLSearchParams({
      REQUEST: "doQuery",
      LANG: "ADQL",
      FORMAT: format,
      QUERY: GAIA_QUERY,
    }).toString()
  );
}
