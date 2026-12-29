// HUD 的在軌衛星控制：總開關、六個分組的顯示與計數、資料時間、重試。
// 星表約 1.7 萬顆，只作為地球旁的可視化點雲，不列入左側階層清單或搜尋。
import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from "react";
import { CONSTELLATION_GROUPS, constellationStats } from "~/lib/constellations";
import { ensureConstellations, useUI } from "~/lib/store";

/** 千分位計數（固定 en-US，伺服器與瀏覽器輸出一致）。 */
function formatCount(n: number): string {
  return n.toLocaleString("en-US");
}

/** ISO 時間 → 「YYYY-MM-DD HH:mm UTC」；無法解析時原樣顯示。 */
function formatUtcMinute(iso: string | null | undefined): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
}

interface StatsSample {
  ready: boolean;
  /** 目前有效且所屬分組未被隱藏的顆數（HUD 的分子）。 */
  visible: number;
  /** 目前有效的總顆數。 */
  valid: number;
}

const EMPTY_STATS: StatsSample = { ready: false, visible: 0, valid: 0 };

/** Popover 寬度（px）；極窄螢幕時縮到視窗寬減兩側各 12px。 */
const PANEL_WIDTH = 256;
const VIEWPORT_MARGIN = 12;

/**
 * 輪詢模組層級的 SGP4 統計（由 ConstellationLayer 約 10 Hz 寫入）。
 * 不用 zustand 存有效數，避免每 100 ms 讓整個 UI 重繪。
 */
function useConstellationStats(): StatsSample {
  const [stats, setStats] = useState<StatsSample>(EMPTY_STATS);
  useEffect(() => {
    const sample = () => {
      const st = useUI.getState();
      const cat = st.constellationCatalog;
      if (!cat || !constellationStats.ready) {
        setStats((p) => (p.ready || p.visible || p.valid ? EMPTY_STATS : p));
        return;
      }
      let visible = 0;
      for (let g = 0; g < CONSTELLATION_GROUPS.length; g++) {
        if (!st.hiddenConstellationGroups.includes(CONSTELLATION_GROUPS[g].id)) visible += constellationStats.validByGroup[g] ?? 0;
      }
      const next: StatsSample = { ready: true, visible, valid: constellationStats.valid };
      setStats((p) => (p.ready === next.ready && p.visible === next.visible && p.valid === next.valid ? p : next));
    };
    sample();
    const id = window.setInterval(sample, 200);
    return () => window.clearInterval(id);
  }, []);
  return stats;
}

export function ConstellationPicker() {
  const show = useUI((s) => s.showConstellations);
  const hidden = useUI((s) => s.hiddenConstellationGroups);
  const catalog = useUI((s) => s.constellationCatalog);
  const loadState = useUI((s) => s.datasets.constellations);
  const { setShowConstellations, setConstellationGroupVisible, setHiddenConstellationGroups } = useUI.getState();
  const stats = useConstellationStats();
  const [open, setOpen] = useState(false);
  const [panelPos, setPanelPos] = useState<{ left: number; bottom: number; width: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const loaded = catalog != null;
  const loading = loadState === "loading";
  const failed = loadState === "error" && !loaded;
  const meta = catalog?.meta ?? null;

  // 開啟 popover 時確保星表已在載入（已載入則立即完成；上次失敗則順便重試）
  useEffect(() => {
    if (open) void ensureConstellations().catch(() => {});
  }, [open]);

  // 以視窗座標計算、再換成相對 root 的 absolute 位移：popover 錨在觸發按鈕上方，
  // 但左右會被夾在視窗內，這樣 320px 這種很窄的螢幕（HUD 按鈕被擠到左側時）也不會超出畫面。
  // （不用 fixed：祖先 `.panel` 的 backdrop-filter 會成為 fixed 的包含區塊，反而對不到視窗。）
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const root = rootRef.current;
      if (!root) return;
      const r = root.getBoundingClientRect();
      const vw = window.innerWidth;
      const width = Math.min(PANEL_WIDTH, vw - VIEWPORT_MARGIN * 2);
      const viewportLeft = Math.max(VIEWPORT_MARGIN, Math.min(r.right - width, vw - VIEWPORT_MARGIN - width));
      const left = viewportLeft - r.left;
      const bottom = r.height + 8;
      setPanelPos((p) => (p && p.left === left && p.bottom === bottom && p.width === width ? p : { left, bottom, width }));
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("orientationchange", place);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("orientationchange", place);
    };
  }, [open]);

  // 點外面或按 Esc 關閉；與 CraftPicker 的開合各自獨立，只關自己
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // 按鈕上的狀態：載入失敗、總開關關閉（隱藏）、載入前／載入中、visible/total
  let status: string;
  let active = false;
  if (failed) {
    status = "載入失敗";
  } else if (!show) {
    status = "隱藏";
  } else if (!loaded) {
    status = loading ? "載入中" : "未載入";
  } else if (!stats.ready) {
    status = "載入中";
  } else {
    status = `${formatCount(stats.visible)}/${formatCount(catalog.total)}`;
    active = stats.visible > 0;
  }

  const toggleShow = () => {
    const next = !show;
    setShowConstellations(next);
    if (next) void ensureConstellations().catch(() => {}); // 切換開啟時確保有資料
  };
  const retry = () => {
    void ensureConstellations().catch(() => {});
  };
  const panelStyle: CSSProperties = panelPos
    ? { position: "absolute", left: panelPos.left, bottom: panelPos.bottom, width: panelPos.width }
    : { position: "absolute", left: 0, bottom: 0, width: PANEL_WIDTH, visibility: "hidden" };

  return (
    <div ref={rootRef} className="relative">
      <button
        className={`btn flex w-full items-center justify-center gap-1 ${show && active ? "btn-on" : ""}`}
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls="constellation-picker-panel"
        title="在軌衛星（CelesTrak active；SGP4 推算）"
      >
        在軌衛星
        <span className="tabular-nums text-[11px] opacity-80">{status}</span>
        <span aria-hidden className="text-[9px] opacity-70">
          {open ? "▼" : "▲"}
        </span>
      </button>
      {/* 背景比共用 .panel 再不透一點：疊在右側資訊面板或手機底部資訊卡上時，底下的文字才不會透上來干擾閱讀 */}
      {open && (
        <div
          id="constellation-picker-panel"
          className="panel flex max-h-[min(64dvh,34rem)] flex-col gap-2 bg-slate-950/95 p-2.5 text-xs"
          style={panelStyle}
          role="dialog"
          aria-label="選擇要顯示的在軌衛星"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-medium text-slate-100">在軌衛星</span>
            <button className={`btn ${show ? "btn-on" : ""}`} onClick={toggleShow} aria-pressed={show}>
              {show ? "顯示中" : "已隱藏"}
            </button>
          </div>

          {failed ? (
            <div
              className="flex flex-col gap-2 rounded-lg border border-amber-300/25 bg-amber-400/10 px-2.5 py-2 text-[11px] leading-snug text-amber-200"
              role="alert"
            >
              <span>在軌衛星資料載入失敗（函式與靜態檔都無法取得）。請檢查網路連線後重試。</span>
              <button className="btn btn-primary self-start" onClick={retry}>
                重試
              </button>
            </div>
          ) : !catalog ? (
            <div className="flex flex-col gap-1.5 py-0.5 text-[11px] leading-snug text-slate-300" aria-live="polite">
              <div className="flex items-center gap-2">
                <span className="inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-sky-300/30 border-t-sky-300" aria-hidden />
                <span>{loading ? "正在載入在軌衛星資料…" : "準備載入在軌衛星資料…"}</span>
              </div>
              <p className="text-slate-500">約 1.7 萬顆衛星，首次需下載約 2–3 MB。</p>
            </div>
          ) : (
            meta && (
              <div className="flex flex-col gap-0.5 text-[11px] leading-snug text-slate-400">
                <div>
                  資料時間：<span className="tabular-nums text-slate-300">{formatUtcMinute(meta.upstreamFetchedAt ?? meta.fetchedAt) || "未知"}</span>
                </div>
                {meta.snapshot && <div className="text-amber-300/90">本機離線快照（非即時函式）</div>}
                <div className="text-slate-500">
                  共 <span className="tabular-nums text-slate-300">{formatCount(catalog.total)}</span> 顆・目前有效{" "}
                  <span className="tabular-nums text-slate-300">{stats.ready ? formatCount(stats.valid) : "—"}</span> 顆
                </div>
              </div>
            )
          )}

          {!failed && (
            <div className={`flex flex-col gap-1.5 ${show && catalog ? "" : "pointer-events-none opacity-40"}`}>
              <div className="flex items-center gap-1">
                <button
                  className="btn flex-1"
                  onClick={() => setHiddenConstellationGroups([])}
                  disabled={!catalog || hidden.length === 0}
                >
                  全部顯示
                </button>
                <button
                  className="btn flex-1"
                  onClick={() => setHiddenConstellationGroups(CONSTELLATION_GROUPS.map((g) => g.id))}
                  disabled={!catalog || hidden.length === CONSTELLATION_GROUPS.length}
                >
                  全部隱藏
                </button>
              </div>
              <ul className="thin-scroll -mr-1 flex max-h-[34dvh] flex-col gap-0.5 overflow-y-auto pr-1" aria-label="在軌衛星分組">
                {CONSTELLATION_GROUPS.map((g, i) => {
                  const count = catalog ? formatCount(catalog.groupCounts[i] ?? 0) : "—";
                  const checked = !hidden.includes(g.id);
                  const [r, gg, b] = g.color.map((v) => Math.round(v * 255));
                  return (
                    <li key={g.id}>
                      <label className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 hover:bg-white/5">
                        <input
                          type="checkbox"
                          className="accent-sky-400"
                          checked={checked}
                          disabled={!catalog}
                          onChange={(e) => setConstellationGroupVisible(g.id, e.target.checked)}
                        />
                        <span
                          className="h-2 w-2 shrink-0 rounded-full"
                          style={{ background: `rgb(${r},${gg},${b})`, boxShadow: `0 0 6px rgba(${r},${gg},${b},0.75)` }}
                        />
                        <span className="min-w-0 flex-1 truncate text-slate-100">{g.zh}</span>
                        {g.en !== g.zh && <span className="max-w-20 shrink truncate text-[10px] text-slate-500">{g.en}</span>}
                        <span className="shrink-0 tabular-nums text-[11px] text-slate-400">{count}</span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          <p className="text-[11px] leading-snug text-slate-500">
            位置由 SGP4 依 TLE 即時推算，只顯示距各自曆元 ±14 日內的衛星；僅供視覺化參考，不是即時觀測。資料來源：CelesTrak（group active）。
          </p>
        </div>
      )}
    </div>
  );
}
