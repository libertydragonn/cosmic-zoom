// 恆星鄰域圖層（單位：光年）。HYG 恆星與 Gaia DR3 25–50 pc 補充層合併成同一個 Points 點雲；
// 亮度依「從相機看到的視星等」計算，所以飛近一顆星時它會變亮。
// Gaia 只提供位置、G 波段絕對星等與 BP−RP，不登錄 Entity，也不產生標籤。
import { useFrame } from "@react-three/fiber";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { LY_KM, PC_KM } from "~/lib/constants";
import { engine } from "~/lib/engine";
import { loadGaiaStars } from "~/lib/gaia";
import { type StarEntity, loadStars } from "~/lib/stars";
import { useUI } from "~/lib/store";
import { addLabelProvider, nextCandidate } from "./labels";

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const LY_PER_PC = PC_KM / LY_KM;

const VERT = /* glsl */ `
attribute float aAbsMag;
attribute vec3 aColor;
attribute float aGain;  // 顯示增益：HYG = 1，Gaia 暗星 > 1（只放大透明度，不是亮度校正）
uniform vec3 uOffset;   // −相機位置（光年），由 CPU 以 float64 算好
uniform float uRefPc;   // 星等的參考距離
uniform float uDpr;
uniform float uOpacity;
uniform float uBoost;   // 星際尺度下額外調亮的星等數
varying vec4 vColor;
void main() {
  vec3 p = position + uOffset;
  float dPc = max(length(p) / ${LY_PER_PC.toFixed(6)}, 1e-7);
  // 從相機看到的星等（以 uRefPc 取代標準的 10 秒差距，讓拉遠時恆星不至於全部暗掉）
  float m = aAbsMag + 5.0 * log(dPc / uRefPc) / 2.302585 - uBoost;
  float b = pow(10.0, -0.4 * (m - 2.0));
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  gl_PointSize = clamp(2.8 * pow(b, 0.3), 1.5, 16.0) * uDpr;
  vColor = vec4(aColor, clamp(2.4 * pow(b, 0.55) * aGain, 0.1, 1.0) * uOpacity);
}`;

const FRAG = /* glsl */ `
varying vec4 vColor;
void main() {
  float d = length(gl_PointCoord - 0.5) * 2.0;
  if (d > 1.0 || vColor.a <= 0.002) discard;
  float core = smoothstep(1.0, 0.0, d);
  gl_FragColor = vec4(vColor.rgb, vColor.a * core * core);
}`;

/** B−V 色指數 → 近似的 RGB（美術用的近似，不是光度學計算）。 */
function colorFromBV(bv: number, out: Float32Array, o: number): void {
  const stops: [number, number, number, number][] = [
    [-0.35, 0.62, 0.72, 1.0],
    [0.0, 0.8, 0.86, 1.0],
    [0.3, 1.0, 0.98, 0.96],
    [0.65, 1.0, 0.94, 0.8],
    [1.0, 1.0, 0.84, 0.62],
    [1.5, 1.0, 0.7, 0.45],
    [2.0, 1.0, 0.56, 0.36],
  ];
  const x = Number.isFinite(bv) ? Math.min(2, Math.max(-0.35, bv)) : 0.6;
  let k = 0;
  while (k < stops.length - 2 && x > stops[k + 1][0]) k++;
  const a = stops[k];
  const b = stops[k + 1];
  const t = (x - a[0]) / (b[0] - a[0]);
  out[o] = a[1] + (b[1] - a[1]) * t;
  out[o + 1] = a[2] + (b[2] - a[2]) * t;
  out[o + 2] = a[3] + (b[3] - a[3]) * t;
}

/**
 * Gaia 的 BP−RP 色表（單位：mag），沿用 colorFromBV 的美術色序並往冷星端延伸。
 *
 * BP−RP 與 B−V 是不同濾光系統的色指數，數值不可互換：例如太陽的 BP−RP ≈ 0.8、B−V ≈ 0.65，
 * 冷星的 BP−RP 可到 3–4，而 B−V 色表只到 2 左右。因此這裡不把 BP−RP 丟進 colorFromBV，
 * 而是另立一組以 BP−RP 為單位的 stops，大致依色指數對應的恆星溫度排列：
 * 藍白（熾熱 O/B）→ 白（A/F）→ 暖白（G）→ 黃橘（K）→ 橘紅（M）→ 深紅（晚 M／L，延伸段）。
 * 端點涵蓋 gaia.json 的實際 BP−RP 範圍（約 −0.70 至 5.91）。這只是點雲的顯示近似，
 * 不是光度學校正，也不代表觀測到的真實顏色。
 */
const BP_RP_STOPS: [number, number, number, number][] = [
  [-0.7, 0.56, 0.67, 1.0], // 最熱端：藍白
  [-0.3, 0.7, 0.78, 1.0],
  [0.1, 0.86, 0.9, 1.0],
  [0.5, 1.0, 0.98, 0.95],
  [0.9, 1.0, 0.93, 0.78],
  [1.4, 1.0, 0.83, 0.61],
  [2.0, 1.0, 0.69, 0.44],
  [2.8, 1.0, 0.56, 0.36],
  [3.8, 0.97, 0.47, 0.3],
  [5.0, 0.93, 0.4, 0.26],
  [6.0, 0.9, 0.35, 0.24], // 最冷端（晚 M／L，延伸段）：深紅
];

/**
 * Gaia 暗星多落在 shader 的最小 alpha（0.1）與最小點徑（1.5 px）地板，直接畫會在
 * 400 ly 全景中被 HYG 亮星與銀河層蓋過。這裡只把 Gaia 點的透明度乘 2.5（HYG 維持 1×），
 * 讓 25–50 pc 殼層可辨識；不是光度校正，也不改變位置、星等或顏色。
 */
const GAIA_ALPHA_GAIN = 2.5;

/** Gaia BP−RP 色指數 → 近似的 RGB（美術用的顯示近似，不是光度學計算）。 */
function colorFromBpRp(bpRp: number, out: Float32Array, o: number): void {
  // 缺值或非有限值時用約太陽附近的 BP−RP（暖白），不讓顏色變成黑色
  const x = Number.isFinite(bpRp) ? Math.min(6.0, Math.max(-0.7, bpRp)) : 0.9;
  let k = 0;
  while (k < BP_RP_STOPS.length - 2 && x > BP_RP_STOPS[k + 1][0]) k++;
  const a = BP_RP_STOPS[k];
  const b = BP_RP_STOPS[k + 1];
  const t = (x - a[0]) / (b[0] - a[0]);
  out[o] = a[1] + (b[1] - a[1]) * t;
  out[o + 1] = a[2] + (b[2] - a[2]) * t;
  out[o + 2] = a[3] + (b[3] - a[3]) * t;
}

export function StarsLayer() {
  const [geometry, setGeometry] = useState<THREE.BufferGeometry | null>(null);
  const entities = useRef<StarEntity[]>([]);
  const material = useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: VERT,
        fragmentShader: FRAG,
        uniforms: {
          uOffset: { value: new THREE.Vector3() },
          uRefPc: { value: 10 },
          uDpr: { value: 1 },
          uOpacity: { value: 1 },
          uBoost: { value: 0 },
        },
        transparent: true,
        depthTest: false,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    [],
  );

  useEffect(() => {
    let cancelled = false;
    const setState = useUI.getState().setDataset;
    setState("stars", "loading");
    // HYG 與 Gaia 並行下載。Gaia 只是補充：失敗時記警告並回傳 null，HYG 照常顯示；
    // 只有 HYG 失敗才會讓整個圖層進入 error。
    const gaiaPromise = loadGaiaStars().catch((err) => {
      console.warn("載入 Gaia 補充恆星資料失敗，僅顯示 HYG 恆星", err);
      return null;
    });
    Promise.all([loadStars(), gaiaPromise])
      .then(([hyg, gaia]) => {
        if (cancelled) return;
        const nHyg = hyg.count;
        const nGaia = gaia?.count ?? 0;
        const n = nHyg + nGaia;
        const pos = new Float32Array(n * 3);
        const mag = new Float32Array(n);
        const col = new Float32Array(n * 3);
        const gain = new Float32Array(n);
        gain.fill(1, 0, nHyg);
        // HYG：位置、絕對星等與 colorFromBV 的輸出都與過去完全相同，頂點索引也維持不變。
        const hb = hyg.buffer;
        for (let i = 0; i < nHyg; i++) {
          pos[i * 3] = hb[i * 5];
          pos[i * 3 + 1] = hb[i * 5 + 1];
          pos[i * 3 + 2] = hb[i * 5 + 2];
          mag[i] = hb[i * 5 + 3];
          colorFromBV(hb[i * 5 + 4], col, i * 3);
        }
        // Gaia：接在 HYG 之後，放進同一個 BufferGeometry；顏色走獨立的 colorFromBpRp，
        // 亮度沿用同一套 shader（以 G 波段絕對星等代入，屬顯示近似）。沒有 entity／標籤。
        if (gaia) {
          const gb = gaia.buffer;
          gain.fill(GAIA_ALPHA_GAIN, nHyg, n);
          for (let i = 0; i < nGaia; i++) {
            const k = nHyg + i;
            pos[k * 3] = gb[i * 5];
            pos[k * 3 + 1] = gb[i * 5 + 1];
            pos[k * 3 + 2] = gb[i * 5 + 2];
            mag[k] = gb[i * 5 + 3];
            colorFromBpRp(gb[i * 5 + 4], col, k * 3);
          }
        }
        const g = new THREE.BufferGeometry();
        g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
        g.setAttribute("aAbsMag", new THREE.BufferAttribute(mag, 1));
        g.setAttribute("aColor", new THREE.BufferAttribute(col, 3));
        g.setAttribute("aGain", new THREE.BufferAttribute(gain, 1));
        entities.current = hyg.entities;
        setGeometry(g);
        setState("stars", "ready");
      })
      .catch((err) => {
        console.error("載入恆星資料失敗", err);
        if (!cancelled) setState("stars", "error");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(
    () =>
      addLabelProvider(() => {
        const L = engine.logDist;
        if (L > 16.3) return;
        const scr = [0, 0, 0];
        const refPc = Math.max(10, (engine.dist / PC_KM) * 0.3);
        const list = entities.current;
        // 在太陽系內時只標最亮的幾顆，避免蓋住行星。
        // 鄰近恆星的預設視距改為 400 光年（L≈15.58），讓 Gaia DR3 25–50 pc 補充層完整入鏡；
        // 原本 L≥15.5（約 334 光年）就只剩 m<-2.2 的標籤，這裡把只留 m<0.6 的邊界延後到
        // L<15.6（約 421 光年），讓 400 光年視距下仍有約 19 個最亮的恆星標籤；其餘尺度不變。
        // 超過數百光年後所有恆星擠在太陽附近，只留最亮的幾顆。
        const limit = L < 11 ? 0.6 : L < 12.5 ? 1.6 : L < 14.9 ? 3.4 : L < 15.6 ? 0.6 : -2.2;
        for (let k = 0; k < list.length; k++) {
          const s = list[k];
          if (!engine.project(s.pos, scr)) continue;
          if (scr[0] < 0 || scr[0] > engine.width || scr[1] < 0 || scr[1] > engine.height) continue;
          const m = s.data.absmag + 5 * Math.log10(Math.max(scr[2] / PC_KM, 1e-7) / refPc);
          const c = nextCandidate();
          c.id = s.id;
          c.zh = s.zh;
          c.en = s.en;
          c.x = scr[0];
          c.y = scr[1];
          c.r = 3;
          c.cls = "lbl-star";
          c.priority = 300 - m * 15 + (s.named ? 0 : -60);
          c.show = s.named && m < limit;
          c.pickable = m < 6.5;
        }
      }),
    [],
  );

  useFrame(({ gl }) => {
    const u = material.uniforms;
    const cam = engine.camPos;
    u.uOffset.value.set(-cam[0] / LY_KM, -cam[1] / LY_KM, -cam[2] / LY_KM);
    u.uRefPc.value = Math.max(10, (engine.dist / PC_KM) * 0.3);
    u.uDpr.value = gl.getPixelRatio();
    // 離開太陽系後，多數恆星本身很暗，調亮約 3 個星等讓鄰近恆星的分佈看得出來
    u.uBoost.value = 3 * smoothstep(12.3, 13.8, engine.logDist);
    // 到銀河系尺度時，鄰近恆星縮成太陽附近的一小團，逐漸淡出交給銀河圖層
    u.uOpacity.value = 1 - smoothstep(15.3, 16.5, engine.logDist);
  });

  if (!geometry) return null;
  return <points geometry={geometry} material={material} frustumCulled={false} />;
}
