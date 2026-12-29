// UI 狀態（zustand）。每幀變動的數值在 engine 裡，這裡只放會觸發 React 重繪的狀態。
import { create } from "zustand";
import { getEntity } from "./bodies";
import { CONSTELLATION_GROUP_IDS, type ConstellationCatalog, loadConstellations } from "./constellations";
import { engine, jdFromDate } from "./engine";
import { loadMoonSystem, moonNameIndex } from "./moons";
import { type CraftGroup, craftLoaded, getCraft, loadSpacecraft, updateSpacecraft } from "./spacecraft";

const SHOW_CRAFT_KEY = "astro.showSpacecraft";
const HIDDEN_CRAFT_KEY = "astro.hiddenCraft";
const TRAIL_MODE_KEY = "astro.craftTrails";
const SHOW_CONSTELLATIONS_KEY = "astro.showConstellations";
const HIDDEN_CONSTELLATIONS_KEY = "astro.hiddenConstellationGroups";
const CONSTELLATION_GROUP_ID_SET = new Set<string>(CONSTELLATION_GROUP_IDS);

/** 讀取偏好設定；無法存取（私密模式等）時回傳 null。 */
function readPref(key: string): string | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writePref(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // 無法儲存偏好時忽略
  }
}
function initialShowSpacecraft(): boolean {
  const v = readPref(SHOW_CRAFT_KEY);
  return v == null ? true : v === "1";
}
function initialHiddenCraft(): string[] {
  try {
    const v = JSON.parse(readPref(HIDDEN_CRAFT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}
function initialShowConstellations(): boolean {
  const v = readPref(SHOW_CONSTELLATIONS_KEY);
  return v == null ? true : v === "1";
}
function initialHiddenConstellationGroups(): string[] {
  try {
    const v = JSON.parse(readPref(HIDDEN_CONSTELLATIONS_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && CONSTELLATION_GROUP_ID_SET.has(x)) : [];
  } catch {
    return [];
  }
}

/** 探測器軌跡：全部畫出，或只畫被選取／飛往的那一個。 */
export type TrailMode = "all" | "selected";

export const SPEEDS = [
  { label: "即時", rate: 1 },
  { label: "1 分鐘/秒", rate: 60 },
  { label: "1 小時/秒", rate: 3600 },
  { label: "1 日/秒", rate: 86400 },
  { label: "1 週/秒", rate: 604800 },
  { label: "1 個月/秒", rate: 2629800 },
  { label: "1 年/秒", rate: 31557600 },
  { label: "10 年/秒", rate: 315576000 },
] as const;

export type LoadState = "loading" | "ready" | "error";

interface UIState {
  selectedId: string | null;
  targetId: string;
  enlarged: boolean;
  paused: boolean;
  speedIndex: number;
  reverse: boolean;
  sidebarOpen: boolean;
  /** 各行星的衛星資料載入狀態。 */
  moonSystems: Record<string, LoadState>;
  /** 其他按需載入資料（恆星、小天體）的狀態。 */
  datasets: Record<string, LoadState>;
  /** 是否顯示人造探測器。 */
  showSpacecraft: boolean;
  /** 使用者取消勾選、不顯示的探測器。 */
  hiddenCraft: string[];
  trailMode: TrailMode;
  /** 正在以 NASA Eyes 檢視的探測器 id。 */
  eyesCraftId: string | null;
  /** 在軌衛星星表（執行期資料，不持久化；約 1.7 萬顆，不進 crafts／Entity 清單）。 */
  constellationCatalog: ConstellationCatalog | null;
  /** 是否顯示在軌衛星點雲。 */
  showConstellations: boolean;
  /** 使用者取消勾選、不顯示的在軌衛星分組 id（starlink、oneweb…）。 */
  hiddenConstellationGroups: string[];

  select: (id: string | null) => void;
  flyTo: (id: string, logDist?: number) => void;
  setEnlarged: (v: boolean) => void;
  togglePause: () => void;
  setSpeedIndex: (i: number) => void;
  toggleReverse: () => void;
  resetTime: () => void;
  setSidebarOpen: (v: boolean) => void;
  setMoonSystem: (planetId: string, s: LoadState) => void;
  setDataset: (name: string, s: LoadState) => void;
  setShowSpacecraft: (v: boolean) => void;
  setCraftVisible: (id: string, visible: boolean) => void;
  setHiddenCraft: (ids: string[]) => void;
  setTrailMode: (m: TrailMode) => void;
  openEyes: (id: string | null) => void;
  setShowConstellations: (v: boolean) => void;
  setConstellationGroupVisible: (id: string, visible: boolean) => void;
  setHiddenConstellationGroups: (ids: string[]) => void;
}

/** 下載探測器資料：deep 記在 datasets.spacecraft、earth（地球衛星）記在 datasets.satellites。 */
export function ensureSpacecraft(group: CraftGroup = "deep"): Promise<void> {
  return loadSpacecraft(group, (s) => useUI.getState().setDataset(group === "deep" ? "spacecraft" : "satellites", s));
}

/** 同時寫入星表與 datasets.constellations，避免出現「已就緒但沒有資料」的中間狀態。 */
function setConstellationState(state: LoadState, catalog: ConstellationCatalog | null): void {
  useUI.setState((prev) => ({ constellationCatalog: catalog, datasets: { ...prev.datasets, constellations: state } }));
}

/**
 * 下載在軌衛星星表（約 2–3 MB、17,018 顆）。第一次成功後星表留在記憶體，之後直接回傳；
 * 失敗時清空星表與載入快取，下次呼叫（HUD 重試、再次靠近地球）可重新下載。
 * 狀態記在 datasets.constellations，不影響既有探測器／恆星狀態，也不列入全局載入中提示。
 */
export function ensureConstellations(): Promise<ConstellationCatalog> {
  const existing = useUI.getState().constellationCatalog;
  if (existing) {
    if (useUI.getState().datasets.constellations !== "ready") setConstellationState("ready", existing);
    return Promise.resolve(existing);
  }
  return loadConstellations((state) => {
    // ready 與星表一起寫入（見下方 then），這裡只處理 loading／error
    if (state !== "ready") setConstellationState(state, null);
  }).then(
    (catalog) => {
      setConstellationState("ready", catalog);
      return catalog;
    },
    (err: unknown) => {
      setConstellationState("error", null);
      throw err;
    },
  );
}

function applyRate(speedIndex: number, reverse: boolean) {
  engine.rate = SPEEDS[speedIndex].rate * (reverse ? -1 : 1);
}

export const useUI = create<UIState>((set, get) => ({
  selectedId: null,
  targetId: engine.targetId,
  enlarged: engine.enlarged,
  paused: engine.paused,
  speedIndex: 0,
  reverse: false,
  sidebarOpen: false,
  moonSystems: {},
  datasets: {},
  showSpacecraft: initialShowSpacecraft(),
  hiddenCraft: initialHiddenCraft(),
  trailMode: readPref(TRAIL_MODE_KEY) === "all" ? "all" : "selected",
  eyesCraftId: null,
  constellationCatalog: null,
  showConstellations: initialShowConstellations(),
  hiddenConstellationGroups: initialHiddenConstellationGroups(),

  select: (id) => set({ selectedId: id }),
  flyTo: (id, logDist) => {
    if (!getEntity(id)) {
      // 尚未載入的衛星：先下載該行星的衛星資料再飛過去
      const moon = moonNameIndex.find((m) => m.id === id);
      if (!moon) return;
      void loadMoonSystem(moon.planet, (s) => get().setMoonSystem(moon.planet, s)).then(() => {
        if (getEntity(id)) get().flyTo(id, logDist);
      });
      return;
    }
    const craft = getCraft(id);
    if (craft && !craftLoaded(craft)) {
      // 尚未下載軌跡的探測器：先開啟顯示並下載，再飛過去
      get().setShowSpacecraft(true);
      void ensureSpacecraft(craft.rec.group).then(() => {
        updateSpacecraft(engine.jd);
        get().flyTo(id, logDist);
      });
      return;
    }
    if (craft) {
      get().setShowSpacecraft(true);
      get().setCraftVisible(id, true); // 從搜尋或導覽飛往被隱藏的探測器時重新顯示
    }
    engine.flyTo(id, logDist);
    set({ selectedId: id });
  },
  setEnlarged: (v) => {
    engine.enlarged = v;
    set({ enlarged: v });
  },
  togglePause: () => {
    engine.paused = !engine.paused;
    set({ paused: engine.paused });
  },
  setSpeedIndex: (i) => {
    const speedIndex = Math.min(SPEEDS.length - 1, Math.max(0, i));
    applyRate(speedIndex, get().reverse);
    set({ speedIndex });
  },
  toggleReverse: () => {
    const reverse = !get().reverse;
    applyRate(get().speedIndex, reverse);
    set({ reverse });
  },
  resetTime: () => {
    engine.jd = jdFromDate(new Date());
    engine.paused = false;
    applyRate(0, false);
    set({ speedIndex: 0, reverse: false, paused: false });
  },
  setSidebarOpen: (v) => set({ sidebarOpen: v }),
  setMoonSystem: (planetId, s) => set((st) => ({ moonSystems: { ...st.moonSystems, [planetId]: s } })),
  setDataset: (name, s) => set((st) => ({ datasets: { ...st.datasets, [name]: s } })),
  setShowSpacecraft: (v) => {
    writePref(SHOW_CRAFT_KEY, v ? "1" : "0");
    if (v) void ensureSpacecraft().catch(() => {});
    set({ showSpacecraft: v });
  },
  setCraftVisible: (id, visible) => {
    const hidden = get().hiddenCraft.filter((x) => x !== id);
    if (!visible) hidden.push(id);
    get().setHiddenCraft(hidden);
  },
  setHiddenCraft: (ids) => {
    if (ids.length === get().hiddenCraft.length && ids.every((x) => get().hiddenCraft.includes(x))) return;
    writePref(HIDDEN_CRAFT_KEY, JSON.stringify(ids));
    set({ hiddenCraft: ids });
  },
  setTrailMode: (m) => {
    writePref(TRAIL_MODE_KEY, m);
    set({ trailMode: m });
  },
  openEyes: (id) => set({ eyesCraftId: id }),
  setShowConstellations: (v) => {
    writePref(SHOW_CONSTELLATIONS_KEY, v ? "1" : "0");
    set({ showConstellations: v });
  },
  setConstellationGroupVisible: (id, visible) => {
    if (!CONSTELLATION_GROUP_ID_SET.has(id)) return;
    const hidden = get().hiddenConstellationGroups;
    if (visible) {
      if (!hidden.includes(id)) return;
      get().setHiddenConstellationGroups(hidden.filter((x) => x !== id));
    } else {
      if (hidden.includes(id)) return;
      get().setHiddenConstellationGroups([...hidden, id]);
    }
  },
  setHiddenConstellationGroups: (ids) => {
    // 只接受已知分組、去重；內容相同時不重繪
    const hidden = [...new Set(ids.filter((id) => CONSTELLATION_GROUP_ID_SET.has(id)))];
    const cur = get().hiddenConstellationGroups;
    if (hidden.length === cur.length && hidden.every((x) => cur.includes(x))) return;
    writePref(HIDDEN_CONSTELLATIONS_KEY, JSON.stringify(hidden));
    set({ hiddenConstellationGroups: hidden });
  },
}));

// 預設顯示時，頁面載入後就下載軌跡
if (typeof window !== "undefined" && useUI.getState().showSpacecraft) void ensureSpacecraft().catch(() => {});

engine.onTargetChange = (id) => useUI.setState({ targetId: id });
