import {
  FilesetResolver,
  HandLandmarker,
} from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision/vision_bundle.mjs";

const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task";

let landmarker = null;
let activeDelegate = null;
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
    dist2D(indexTip, wrist) > dist2D(indexPip, wrist) * 1.05 &&
    dist2D(indexTip, indexMcp) > dist2D(indexPip, indexMcp) * 1.03 &&
    dist2D(indexTip, indexMcp) > dist2D(wrist, indexMcp) * 0.42;

  const middleCurled = dist2D(middleTip, wrist) < dist2D(middlePip, wrist) * 1.15;
  const ringCurled = dist2D(ringTip, wrist) < dist2D(ringPip, wrist) * 1.15;
  const pinkyCurled = dist2D(pinkyTip, wrist) < dist2D(pinkyPip, wrist) * 1.16;

  const thumbTip = lm[4];
  const handScale = Math.max(dist2D(wrist, middleMcp), 1e-4);
  const thumbTucked = dist2D(thumbTip, middleMcp) / handScale < 1.22;

  return indexExtended && middleCurled && ringCurled && pinkyCurled && thumbTucked;
}

export async function initHandTracker() {
  if (landmarker) return landmarker;

  const vision = await FilesetResolver.forVisionTasks(
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision/wasm"
  );

  for (const delegate of ["GPU", "CPU"]) {
    try {
      landmarker = await HandLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: MODEL_URL,
          delegate,
        },
        runningMode: "VIDEO",
        numHands: 1,
        minHandDetectionConfidence: 0.6,
        minHandPresenceConfidence: 0.6,
        minTrackingConfidence: 0.6,
      });
      activeDelegate = delegate;
      return landmarker;
    } catch {
      if (delegate === "CPU") throw new Error("Failed to initialize HandLandmarker");
    }
  }
}

export function getTrackerDelegate() {
  return activeDelegate;
}

export async function startHandTracking(videoEl, canvasEl, onFrame) {
  stopHandTracking();
  const detector = await initHandTracker();
  const ctx = canvasEl ? canvasEl.getContext("2d") : null;

  let baselineRelZ = null;
  let prevRelZ = null;
  let pokeActive = false;
  let clickFiredInPoke = false;
  let pokeStartMs = 0;
  let pokeAnchor = null;
  let maxDrift = 0;
  let lastClickMs = -9999;
  let hoverSinceMs = 0;
  let armedForNextClick = true;
  let lastCancelReason = "none";

  const POKE_ENTER_DELTA_Z = -0.024;
  const POKE_EXIT_DELTA_Z = -0.004;
  const MAX_INSTANT_Z_JUMP = 0.35;
  const MAX_POKE_DRIFT = 0.18;
  const MIN_POKE_MS = 30;
  const MAX_POKE_MS = 1000;
  const CLICK_COOLDOWN_MS = 280;
  const REARM_HOVER_MS = 50;

  const resetPoke = (relZ, rearm = false, reason = "none") => {
    pokeActive = false;
    clickFiredInPoke = false;
    pokeAnchor = null;
    maxDrift = 0;
    lastCancelReason = reason;
    // Keep baseline slightly behind the poked depth so pulling back re-arms cleanly
    if (relZ !== null && Number.isFinite(relZ)) {
      baselineRelZ =
        baselineRelZ === null ? relZ : Math.max(baselineRelZ, relZ + 0.015);
    }
    if (rearm) {
      armedForNextClick = false;
      hoverSinceMs = 0;
    }
  };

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

      let result = null;
      try {
        result = detector.detectForVideo(videoEl, now);
      } catch {
        result = null;
      }
      const lm = result?.landmarks?.[0];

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

        const relZ =
          ((indexTip.z ?? 0) - (wrist.z ?? 0)) / Math.max(handScale * 4, 0.25);
        const zStep = prevRelZ === null ? 0 : Math.abs(relZ - prevRelZ);
        prevRelZ = relZ;

        const likelyOcclusionFlip = zStep > MAX_INSTANT_Z_JUMP;

        if (baselineRelZ === null && !likelyOcclusionFlip) {
          baselineRelZ = relZ;
        }

        const deltaZ = relZ - (baselineRelZ ?? relZ);
        const cooldownReady = now - lastClickMs >= CLICK_COOLDOWN_MS;
        const depthRecovered = deltaZ > POKE_EXIT_DELTA_Z;

        if (!pokeActive) {
          if (!likelyOcclusionFlip && deltaZ > 0.002) {
            baselineRelZ = baselineRelZ * 0.94 + relZ * 0.06;
          }
          // Allow brief 1-frame pointing flickers without wiping re-arm progress
          if (!likelyOcclusionFlip && cooldownReady && (pointing || hoverSinceMs > 0)) {
            if (hoverSinceMs === 0) hoverSinceMs = now;
            if (now - hoverSinceMs >= REARM_HOVER_MS && depthRecovered) {
              armedForNextClick = true;
            }
          } else {
            hoverSinceMs = 0;
            armedForNextClick = false;
          }
        }

        let clickEvent = false;
        let gesture = pointing ? "hover" : "idle";

        if (
          armedForNextClick &&
          cooldownReady &&
          pointing &&
          !likelyOcclusionFlip &&
          !pokeActive &&
          deltaZ < POKE_ENTER_DELTA_Z
        ) {
          pokeActive = true;
          clickFiredInPoke = false;
          armedForNextClick = false;
          pokeStartMs = now;
          pokeAnchor = { x: indexTip.x, y: indexTip.y };
          maxDrift = 0;
          lastCancelReason = "none";
          gesture = "poke";
        } else if (pokeActive) {
          const drift = pokeAnchor ? dist2D(pokeAnchor, indexTip) : 0;
          if (drift > maxDrift) maxDrift = drift;

          const duration = now - pokeStartMs;
          const slidAway = drift > MAX_POKE_DRIFT;
          const timedOut = duration > MAX_POKE_MS;
          const recovered = deltaZ > POKE_EXIT_DELTA_Z;

          if (slidAway) {
            resetPoke(relZ, true, "drift");
            gesture = pointing ? "hover" : "idle";
          } else if (!pointing || recovered || likelyOcclusionFlip || timedOut) {
            const validDwell = duration >= MIN_POKE_MS && duration <= MAX_POKE_MS + 150;
            if (
              !clickFiredInPoke &&
              validDwell &&
              now - lastClickMs >= CLICK_COOLDOWN_MS
            ) {
              clickEvent = true;
              clickFiredInPoke = true;
              lastClickMs = now;
              lastCancelReason = "none";
              gesture = "click";
            } else {
              lastCancelReason = timedOut ? "timeout" : "too_short";
            }
            resetPoke(relZ, true, lastCancelReason);
          } else {
            gesture = clickFiredInPoke ? "hover" : "poke";
          }
        }

        const dwellMs = pokeActive ? Math.round(now - pokeStartMs) : 0;
        const showGreen = pokeActive && !clickFiredInPoke;

        if (ctx && canvasEl) {
          ctx.fillStyle = showGreen ? "#22c55e" : pointing ? "#38bdf8" : "#94a3b8";
          for (const pt of lm) {
            ctx.beginPath();
            ctx.arc(pt.x * canvasEl.width, pt.y * canvasEl.height, 4, 0, Math.PI * 2);
            ctx.fill();
          }
        }

        onFrame?.({
          detected: true,
          pointing,
          pinch: showGreen,
          gesture,
          clickEvent,
          cancelReason: lastCancelReason,
          delegate: activeDelegate,
          x: indexTip.x,
          y: indexTip.y,
          deltaZ,
          dwellMs,
        });
      } else {
        if (pokeActive) {
          resetPoke(null, false, "lost_hand");
        }
        prevRelZ = null;
        onFrame?.({
          detected: false,
          pointing: false,
          pinch: false,
          gesture: "none",
          clickEvent: false,
          cancelReason: lastCancelReason,
          delegate: activeDelegate,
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