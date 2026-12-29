// constellations-core.js 的型別宣告（Netlify 函式與 TS 專案使用）。
export const CONSTELLATION_PAYLOAD_VERSION: 1;
export const CONSTELLATION_SOURCE_URL: string;
export const CONSTELLATION_SOURCE: string;
export const CONSTELLATION_MIN_COUNT: number;
export const CONSTELLATION_SNAPSHOT_KEY: string;
export const CONSTELLATION_SNAPSHOT_URL: string;
export const CONSTELLATION_SNAPSHOT_VIA: string;
export const CONSTELLATION_SNAPSHOT_MAX_AGE_DAYS: number;

export type ConstellationCategoryId = "starlink" | "oneweb" | "kuiper" | "qianfan" | "guowang" | "other";

export interface ConstellationGroup {
  id: ConstellationCategoryId;
  match: RegExp | null;
}

export const CONSTELLATION_GROUPS: ConstellationGroup[];
export const CONSTELLATION_CATEGORY_IDS: ConstellationCategoryId[];

export function constellationCategoryIndex(name: string): number;

export interface ConstellationSnapshot {
  via: string;
  url: string;
  sha256: string;
}

export interface ConstellationCategoryMeta {
  id: ConstellationCategoryId;
  count: number;
}

export interface ConstellationMeta {
  source: string;
  sourceUrl: string;
  fetchedAt: string;
  upstreamFetchedAt: string | null;
  count: number;
  categories: ConstellationCategoryMeta[];
  epochRange: { start: string; end: string };
  snapshot?: ConstellationSnapshot;
  skipped?: { invalid: number; duplicate: number };
}

/** [name, noradId, epochIsoZ, meanMotion, eccentricity, inclinationDeg, raanDeg, argPeriDeg, meanAnomalyDeg, bstar, meanMotionDot, meanMotionDdot, categoryIndex] */
export type ConstellationSatelliteRow = [
  string,
  number,
  string,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

export interface ConstellationPayload {
  version: 1;
  meta: ConstellationMeta;
  satellites: ConstellationSatelliteRow[];
}

export interface RawActiveRow {
  OBJECT_NAME?: unknown;
  EPOCH?: unknown;
  MEAN_MOTION?: unknown;
  ECCENTRICITY?: unknown;
  INCLINATION?: unknown;
  RA_OF_ASC_NODE?: unknown;
  ARG_OF_PERICENTER?: unknown;
  MEAN_ANOMALY?: unknown;
  BSTAR?: unknown;
  MEAN_MOTION_DOT?: unknown;
  MEAN_MOTION_DDOT?: unknown;
  NORAD_CAT_ID?: unknown;
  [key: string]: unknown;
}

export function buildConstellationPayload(
  rows: RawActiveRow[],
  options?: {
    fetchedAt?: string;
    upstreamFetchedAt?: string | null;
    snapshot?: ConstellationSnapshot | null;
  },
): ConstellationPayload;

export function validateConstellationPayload(payload: unknown): string[];
