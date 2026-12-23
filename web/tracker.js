import {
  FilesetResolver,
  HandLandmarker,
} from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision/vision_bundle.mjs";

const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task";

let landmarker = null;
let rafId = null;
let lastVideoTime = -1;

function dist2D(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function isIndexPointing(lm) {
  const wrist = lm[0];
  const indexMcp = lm[5];
  const indexPip = lm[6];
  const indexTip = lm[8];

  const middleMcp = lm[9];
  const middlePip = lm[10];
  const middleTip = lm[12];

  const ringPip = lm[14];
  const ringTip = lm[16];

  const pinkyPip = lm[18];
  const pinkyTip = lm[20];

  const indexExtended =
    dist2D(indexTip, wrist) > dist2D(indexPip, wrist) * 1.12 &&
    dist2D(indexTip, indexMcp) > dist2D(indexPip, indexMcp) * 1.08;

  const middleCurled = dist2D(middleTip, wrist) < dist2D(middlePip, wrist) * 1.05;
  const ringCurled = dist2D(ringTip, wrist) < dist2D(ringPip, wrist) * 1.05;
  const pinkyCurled = dist2D(pinkyTip, wrist) < dist2D(pinkyPip, wrist) * 1.05;

  // Also guard against thumb sticking straight out like a gun/L-shape
  const thumbTip = lm[4];
  const thumbToIndexMcp = dist2D(thumbTip, middleMcp);
  const handScale = Math.max(dist2D(wrist, middleMcp), 1e-4);
  const thumbTucked = thumbToIndexMcp / handScale < 0.95;

  return indexExtended && middleCurled && ringCurled && pinkyCurled && thumbTucked;
}

export async function initHandTracker() {
  if (landmarker) return landmarker;

  const vision = await FilesetResolver.forVisionTasks(
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision/wasm"
  );

  landmarker = await HandLandmarker.createFromOptions(vision, {
    baseOptions: {
      modelAssetPath: MODEL_URL,
      delegate: "GPU",
    },
    runningMode: "VIDEO",
    numHands: 1,
    minHandDetectionConfidence: 0.6,
    minHandPresenceConfidence: 0.6,
    minTrackingConfidence: 0.6,
  });

  return landmarker;
}

export async function startHandTracking(videoEl, canvasEl, onFrame) {
  stopHandTracking();
  const detector = await initHandTracker();
  const ctx = canvasEl ? canvasEl.getContext("2d") : null;

  let baselineRelZ = null;
  let pokeActive = false;
  let pokeStartMs = 0;
  let pokeAnchor = null;
  let maxDrift = 0;
  let lastClickMs = -9999;

  // Tune these if your camera angle differs
  const POKE_ENTER_DELTA_Z = -0.055; // more negative = closer to camera
  const POKE_EXIT_DELTA_Z = -0.025;
  const MAX_POKE_DRIFT = 0.06;
  const MIN_POKE_MS = 70;
  const MAX_POKE_MS = 700;
  const CLICK_COOLDOWN_MS = 260;

  const loop = (now) => {
    if (videoEl.readyState >= 2 && videoEl.currentTime !== lastVideoTime) {
      lastVideoTime = videoEl.currentTime;

      if (
        canvasEl &&
        (canvasEl.width !== videoEl.videoWidth || canvasEl.height !== videoEl.videoHeight)
      ) {
        canvasEl.width = videoEl.videoWidth || 640;
        canvasEl.height = videoEl.videoHeight || 480;
      }

      const result = detector.detectForVideo(videoEl, now);
      const lm = result.landmarks?.[0];

      if (ctx && canvasEl) {
        ctx.clearRect(0, 0, canvasEl.width, canvasEl.height);
        ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height);
      }

      if (lm && lm.length >= 21) {
        const wrist = lm[0];
        const middleMcp = lm[9];
        const indexTip = lm[8];

        const handScale = Math.max(dist2D(wrist, middleMcp), 1e-4);
        const pointing = isIndexPointing(lm);

        // Normalize depth roughly by hand scale so distance changes hurt less
        const relZ = ((indexTip.z ?? 0) - (wrist.z ?? 0)) / Math.max(handScale * 4, 0.25);

        if (!pokeActive) {
          baselineRelZ = baselineRelZ === null ? relZ : baselineRelZ * 0.92 + relZ * 0.08;
        }

        const deltaZ = relZ - (baselineRelZ ?? relZ);
        let clickEvent = false;
        let gesture = pointing ? "hover" : "idle";

        if (pointing && !pokeActive && deltaZ < POKE_ENTER_DELTA_Z) {
          pokeActive = true;
          pokeStartMs = now;
          pokeAnchor = { x: indexTip.x, y: indexTip.y };
          maxDrift = 0;
          gesture = "poke";
        } else if (pokeActive) {
          const drift = pokeAnchor ? dist2D(pokeAnchor, indexTip) : 0;
          if (drift > maxDrift) maxDrift = drift;
          gesture = "poke";

          const duration = now - pokeStartMs;
          const released = !pointing || deltaZ > POKE_EXIT_DELTA_Z || duration > MAX_POKE_MS;

          if (released) {
            if (
              duration >= MIN_POKE_MS &&
              duration <= MAX_POKE_MS &&
              maxDrift <= MAX_POKE_DRIFT &&
              now - lastClickMs > CLICK_COOLDOWN_MS
            ) {
              clickEvent = true;
              gesture = "click";
              lastClickMs = now;
            }
            pokeActive = false;
            pokeAnchor = null;
            baselineRelZ = relZ;
          }
        }

        const dwellMs = pokeActive ? Math.round(now - pokeStartMs) : 0;

        if (ctx && canvasEl) {
          ctx.fillStyle = pokeActive ? "#22c55e" : pointing ? "#38bdf8" : "#94a3b8";
          for (const pt of lm) {
            ctx.beginPath();
            ctx.arc(pt.x * canvasEl.width, pt.y * canvasEl.height, 4, 0, Math.PI * 2);
            ctx.fill();
          }
        }

        onFrame?.({
          detected: true,
          pointing,
          pinch: pokeActive, // keeps compatibility with existing readout
          gesture,
          clickEvent,
          x: indexTip.x,
          y: indexTip.y,
          deltaZ,
          dwellMs,
        });
      } else {
        pokeActive = false;
        pokeAnchor = null;
        baselineRelZ = null;
        onFrame?.({
          detected: false,
          pointing: false,
          pinch: false,
          gesture: "none",
          clickEvent: false,
          x: null,
          y: null,
          deltaZ: 0,
          dwellMs: 0,
        });
      }
    }

    rafId = requestAnimationFrame(loop);
  };

  rafId = requestAnimationFrame(loop);
}

export function stopHandTracking() {
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  lastVideoTime = -1;
}