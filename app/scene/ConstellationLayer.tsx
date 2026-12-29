// 在軌衛星點雲圖層（單位：km，放在行星系場景）。
// 約 1.7 萬顆由 CelesTrak active 星表與 SGP4 即時推算，只是地球旁的可視化點雲：
// 不登錄 Entity、不進搜尋／標籤／InfoPanel，也不影響既有的 24 個人造探測器。
//
// 座標：SGP4 給的是 TEME 地心赤道座標（km）；propagateConstellations() 轉成黃道座標的
// 「相對地球」向量。每幀再以 float64 的地球位置 + 相對向量 − 相機位置寫入 Float32 屬性，
// 這樣地球與衛星永遠對齊（行星系場景的原點是相機，不是太陽）。
//
// 效能：SGP4 約每 90 ms 掃一輪（約 10 Hz），但一輪會拆成數幀、每幀只花約 3.5 ms，
// 寫進「背景」緩衝；整輪完成才與顯示中的緩衝交換，避免 1.7 萬顆一次算完造成掉幀，
// 也避免同一幀裡一半衛星是新時刻、一半是舊時刻。暫停或遠離地球時不重算。
import { useFrame, useThree } from "@react-three/fiber";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { getBody } from "~/lib/bodies";
import {
  CONSTELLATION_GROUPS,
  type ConstellationCatalog,
  constellationStats,
  propagateConstellations,
  resetConstellationStats,
} from "~/lib/constellations";
import { engine } from "~/lib/engine";
import { ensureConstellations, useUI } from "~/lib/store";

/** 地球衛星在畫面上夠大時才自動下載，沿用 SpacecraftLayer 的判斷。 */
const EARTH_EXTENT_KM = 400000;
/** SGP4 更新間隔（毫秒）：約 10 Hz。 */
const UPDATE_INTERVAL_MS = 90;
/** 每幀最多花在 SGP4 的毫秒數；其餘時間留給繪製。 */
const SLICE_BUDGET_MS = 3.5;
/** 每批傳播的顆數（用來檢查時間預算的粒度）。 */
const SWEEP_BATCH = 512;
/** 自動下載失敗後的重試間隔（毫秒）；HUD 的「重試」不受此限。 */
const RETRY_INTERVAL_MS = 12000;
/** 點大小（CSS px，乘上裝置像素比）與整體透明度。 */
const POINT_SIZE_PX = 2.1;
const POINT_OPACITY = 0.95;
/** 各分組的顯示透明度倍率（固定六組順序）；「其他」較雜，稍微收斂讓主力星座更清楚。 */
const GROUP_ALPHA = [0.88, 1, 1, 1, 1, 0.62];

const VERT = `
#include <common>
attribute vec3 aColor;
attribute float aAlpha;
uniform float uSize;
uniform float uDpr;
varying vec3 vColor;
varying float vAlpha;
#include <logdepthbuf_pars_vertex>
void main() {
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  gl_PointSize = uSize * uDpr;
  #include <logdepthbuf_vertex>
  vColor = aColor;
  vAlpha = aAlpha;
  if (aAlpha <= 0.0) {
    // 無效（超出曆元 ±14 日、SGP4 失敗）或所屬分組被隱藏：移到裁剪空間外，不產生片段
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 0.0;
  }
}
`;

const FRAG = `
uniform float uOpacity;
varying vec3 vColor;
varying float vAlpha;
#include <logdepthbuf_pars_fragment>
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float d2 = dot(c, c);
  if (d2 > 0.25) discard;
  // 小圓點：中心實、邊緣以 smoothstep 抗鋸齒
  float edge = smoothstep(0.25, 0.1, d2);
  float a = vAlpha * uOpacity * edge;
  if (a <= 0.004) discard;
  gl_FragColor = vec4(vColor, a);
  #include <logdepthbuf_fragment>
}
`;

interface Built {
  n: number;
  /** 雙緩衝：相對地球、黃道座標的 km（Float64，每顆 3 個值）。 */
  relA: Float64Array;
  relB: Float64Array;
  validA: Uint8Array;
  validB: Uint8Array;
  pos: Float32Array;
  col: Float32Array;
  alpha: Float32Array;
  geometry: THREE.BufferGeometry;
  posAttr: THREE.BufferAttribute;
  alphaAttr: THREE.BufferAttribute;
}

interface Sim {
  catalog: ConstellationCatalog | null;
  /** 目前顯示中的緩衝（0＝A，1＝B）。 */
  front: 0 | 1;
  cursor: number;
  sweeping: boolean;
  sweepJd: number;
  date: Date;
  doneJd: number;
  completedCatalog: ConstellationCatalog | null;
  lastComplete: number;
  lastAttempt: number;
}

function buildGeometry(catalog: ConstellationCatalog): Built | null {
  const n = catalog.count;
  if (n <= 0) return null;
  const relA = new Float64Array(n * 3);
  const relB = new Float64Array(n * 3);
  const validA = new Uint8Array(n);
  const validB = new Uint8Array(n);
  const pos = new Float32Array(n * 3);
  const col = new Float32Array(n * 3);
  const alpha = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const g = CONSTELLATION_GROUPS[catalog.categoryIndex[i]] ?? CONSTELLATION_GROUPS[CONSTELLATION_GROUPS.length - 1];
    const o = i * 3;
    col[o] = g.color[0];
    col[o + 1] = g.color[1];
    col[o + 2] = g.color[2];
  }
  const geometry = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(pos, 3);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  const colAttr = new THREE.BufferAttribute(col, 3);
  const alphaAttr = new THREE.BufferAttribute(alpha, 1);
  alphaAttr.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute("position", posAttr);
  geometry.setAttribute("aColor", colAttr);
  geometry.setAttribute("aAlpha", alphaAttr);
  geometry.setDrawRange(0, n);
  // 點雲永遠跟著地球，不依賴視錐裁切（frustumCulled=false）；包圍球只是避免 three 自行計算時出錯
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e12);
  return {
    n,
    relA,
    relB,
    validA,
    validB,
    pos,
    col,
    alpha,
    geometry,
    posAttr,
    alphaAttr,
  };
}

/** 依 hiddenConstellationGroups 與 valid 重寫每顆衛星的透明度（0＝完全不畫）。 */
function applyAlpha(built: Built, catalog: ConstellationCatalog, hidden: readonly string[], valid: Uint8Array): void {
  const n = built.n;
  let hiddenMask = 0;
  for (let g = 0; g < CONSTELLATION_GROUPS.length; g++) {
    if (hidden.includes(CONSTELLATION_GROUPS[g].id)) hiddenMask |= 1 << g;
  }
  const cat = catalog.categoryIndex;
  const alpha = built.alpha;
  for (let i = 0; i < n; i++) {
    const g = cat[i];
    alpha[i] = valid[i] !== 0 && (hiddenMask & (1 << g)) === 0 ? (GROUP_ALPHA[g] ?? 0.6) : 0;
  }
  built.alphaAttr.needsUpdate = true;
}

/** 把這輪掃描的有效數寫進模組層級統計，供 HUD 輪詢（不觸發 React 全域重繪）。 */
function publishStats(catalog: ConstellationCatalog, valid: Uint8Array): void {
  const byGroup = constellationStats.validByGroup;
  byGroup.fill(0);
  let total = 0;
  const cat = catalog.categoryIndex;
  for (let i = 0; i < catalog.count; i++) {
    if (valid[i] !== 0) {
      const g = cat[i];
      byGroup[g] = (byGroup[g] ?? 0) + 1;
      total++;
    }
  }
  constellationStats.valid = total;
  constellationStats.ready = true;
}

export function ConstellationLayer() {
  const show = useUI((s) => s.showConstellations);
  const hidden = useUI((s) => s.hiddenConstellationGroups);
  const catalog = useUI((s) => s.constellationCatalog);
  const gl = useThree((s) => s.gl);
  const pointsRef = useRef<THREE.Points>(null);

  const material = useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: VERT,
        fragmentShader: FRAG,
        uniforms: {
          uSize: { value: POINT_SIZE_PX },
          uDpr: { value: 1 },
          uOpacity: { value: POINT_OPACITY },
        },
        transparent: true,
        depthTest: true,
        depthWrite: false,
        blending: THREE.NormalBlending,
      }),
    [],
  );
  useEffect(() => () => material.dispose(), [material]);

  const built = useMemo(() => (catalog ? buildGeometry(catalog) : null), [catalog]);
  useEffect(() => () => built?.geometry.dispose(), [built]);

  const simRef = useRef<Sim>({
    catalog: null,
    front: 0,
    cursor: 0,
    sweeping: false,
    sweepJd: NaN,
    date: new Date(0),
    doneJd: NaN,
    completedCatalog: null,
    lastComplete: 0,
    lastAttempt: 0,
  });

  // 隱藏分組變動時只改 aAlpha，不重算 SGP4
  useEffect(() => {
    const sim = simRef.current;
    if (!built || !catalog || sim.completedCatalog !== catalog) return;
    applyAlpha(built, catalog, hidden, sim.front === 0 ? built.validA : built.validB);
  }, [built, catalog, hidden]);

  useFrame(() => {
    const sim = simRef.current;
    const ui = useUI.getState();
    const earth = getBody("earth")!.pos;
    const cam = engine.camPos;
    // 地球 float64 位置 − 相機 float64 位置；先以 float64 加上相對向量，再寫入 Float32 屬性
    const ox = earth[0] - cam[0];
    const oy = earth[1] - cam[1];
    const oz = earth[2] - cam[2];
    const earthDist = Math.sqrt(ox * ox + oy * oy + oz * oz);
    const near = (EARTH_EXTENT_KM / Math.max(earthDist, 1)) * engine.pxPerRad > 20;

    if (!show) {
      if (pointsRef.current) pointsRef.current.visible = false;
      sim.sweeping = false; // 下次顯示時重新掃一輪
      return;
    }

    // 1. 尚未載入：相機靠近地球（衛星軌道在畫面上夠大）時自動下載；遠看時不主動抓 2–3 MB。
    //    注意：此時 <points> 還沒 mount（要等 catalog 進來才建立幾何），所以這段必須在
    //    「檢查 pointsRef」之前，否則自動載入永遠不會觸發。
    if (!catalog || !built) {
      if (pointsRef.current) pointsRef.current.visible = false;
      const state = ui.datasets.constellations;
      if (near && state !== "loading") {
        const now = performance.now();
        // 失敗後不要每幀重試；隔一段時間自動再試，或由 HUD 的「重試」立即重抓
        if (state !== "error" || now - sim.lastAttempt > RETRY_INTERVAL_MS) {
          sim.lastAttempt = now;
          void ensureConstellations().catch(() => {});
        }
      }
      return;
    }

    const points = pointsRef.current;
    if (!points) return;

    if (sim.catalog !== catalog) {
      // 新星表：重設掃描狀態、緩衝與統計
      sim.catalog = catalog;
      sim.front = 0;
      sim.cursor = 0;
      sim.sweeping = false;
      sim.sweepJd = NaN;
      sim.doneJd = NaN;
      sim.completedCatalog = null;
      sim.lastComplete = 0;
      resetConstellationStats();
    }

    const now = performance.now();
    const everCompleted = sim.completedCatalog === catalog;

    // 2. 決定是否開始新一輪 SGP4 掃描（約 10 Hz；暫停或很遠時不重算）
    if (!sim.sweeping) {
      const due = !everCompleted || engine.jd !== sim.doneJd;
      // 第一次一定要算（已載入且 show=true 時任何距離都要能畫）；之後只在靠近地球時更新，
      // 遠看時點雲只是地球旁的一小點，沒必要每秒花 10 次 CPU。
      const allowed = near || !everCompleted;
      if (due && allowed && (!everCompleted || now - sim.lastComplete >= UPDATE_INTERVAL_MS)) {
        sim.sweeping = true;
        sim.cursor = 0;
        sim.sweepJd = engine.jd;
        sim.date.setTime((sim.sweepJd - 2440587.5) * 86400000);
      }
    }

    // 3. 掃描：每幀只算一小批，寫進「背景」緩衝；整輪完成才交換緩衝
    if (sim.sweeping) {
      const t0 = performance.now();
      const rel = sim.front === 0 ? built.relB : built.relA;
      const valid = sim.front === 0 ? built.validB : built.validA;
      const n = built.n;
      let cursor = sim.cursor;
      while (cursor < n) {
        const end = Math.min(n, cursor + SWEEP_BATCH);
        propagateConstellations(catalog, sim.sweepJd, rel, valid, cursor, end);
        cursor = end;
        if (performance.now() - t0 >= SLICE_BUDGET_MS) break;
      }
      sim.cursor = cursor;
      if (cursor >= n) {
        sim.sweeping = false;
        sim.front = sim.front === 0 ? 1 : 0;
        sim.doneJd = sim.sweepJd;
        sim.completedCatalog = catalog;
        sim.lastComplete = performance.now();
        const frontValid = sim.front === 0 ? built.validA : built.validB;
        applyAlpha(built, catalog, useUI.getState().hiddenConstellationGroups, frontValid);
        publishStats(catalog, frontValid);
      }
    }

    // 4. 每幀把「顯示中」緩衝的相對向量接到地球目前的 float64 位置，再減去相機位置
    const relFront = sim.front === 0 ? built.relA : built.relB;
    const pos = built.pos;
    const n = built.n;
    for (let i = 0, o = 0; i < n; i++, o += 3) {
      pos[o] = ox + relFront[o];
      pos[o + 1] = oy + relFront[o + 1];
      pos[o + 2] = oz + relFront[o + 2];
    }
    built.posAttr.needsUpdate = true;
    material.uniforms.uDpr.value = gl.getPixelRatio();
    // 全部衛星都超出 ±14 日（或 SGP4 全失敗）時不送 draw call；有有效衛星就畫
    points.visible = constellationStats.valid > 0;
  });

  // renderOrder=-1：在透明物件中最先畫（深度測試仍對已畫出的不透明天體生效），
  // 既有探測器的軌跡線（1）、標記點與光暈（2）之後才畫，不會被 1.7 萬顆小點蓋住。
  return (
    <>
      {built && <points ref={pointsRef} geometry={built.geometry} material={material} frustumCulled={false} renderOrder={-1} />}
    </>
  );
}
