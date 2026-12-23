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

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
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
    dist2D(indexTip, wrist) > dist2D(indexPip, wrist) * 1.03 &&
    dist2D(indexTip, indexMcp) > dist2D(indexPip, indexMcp) * 1.01 &&
    dist2D(indexTip, indexMcp) > dist2D(wrist, indexMcp) * 0.36;

  const middleCurled = dist2D(middleTip, wrist) < dist2D(middlePip, wrist) * 1.24;
  const ringCurled = dist2D(ringTip, wrist) < dist2D(ringPip, wrist) * 1.24;
  const pinkyCurled = dist2D(pinkyTip, wrist) < dist2D(pinkyPip, wrist) * 1.26;

  const thumbTip = lm[4];
  const handScale = Math.max(dist2D(wrist, middleMcp), 1e-4);
  const thumbTucked = dist2D(thumbTip, middleMcp) / handScale < 1.5;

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
        minHandDetectionConfidence: 0.55,
        minHandPresenceConfidence: 0.55,
        minTrackingConfidence: 0.55,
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

  let baseRelZ = null;
  let baseLoom = null;

  const hist = [];
  const MAX_HIST = 12;

  let pokeActive = false;
  let pokeStartMs = 0;
  let pokePeakMs = 0;
  let pokeAnchor = null;
  let pokeMinZ = 0;
  let pokeMaxLoom = 0;
  let pokeMaxDrift = 0;
  let pokeMaxSpeedXY = 0;
  let pokeSawApproach = false;
  let pokeMissFrames = 0;

  let armed = true;
  let lastClickMs = -9999;
  let lastCancelReason = "none";

  const ENTER_DZ = -0.022;
  const ENTER_LOOM = 0.09;
  const EXIT_NEUTRAL_DZ = -0.008;
  const EXIT_NEUTRAL_LOOM = 0.045;

  const APPROACH_VZ_PER_S = -0.07;
  const RETRACT_VZ_PER_S = 0.06;
  const APPROACH_VLOOM_PER_S = 0.22;
  const RETRACT_VLOOM_PER_S = -0.18;

  const MAX_SWEEP_SPEED_PER_S = 1.9;
  const MAX_POKE_DRIFT = 0.3;
  const MIN_POKE_MS = 55;
  const MAX_POKE_MS = 1050;
  const CLICK_COOLDOWN_MS = 420;
  const MAX_MISS_FRAMES = 3;

  const resetEpisode = (reason, rearmFromNeutral, currentRelZ, currentLoom) => {
    pokeActive = false;
    pokeAnchor = null;
    pokeMinZ = 0;
    pokeMaxLoom = 0;
    pokeMaxDrift = 0;
    pokeMaxSpeedXY = 0;
    pokeSawApproach = false;
    pokeMissFrames = 0;
    lastCancelReason = reason;
    armed = Boolean(rearmFromNeutral);

    // Re-anchor baselines toward current hand pose after an episode ends so loom/dZ don't freeze
    if (currentRelZ !== null && Number.isFinite(currentRelZ)) {
      baseRelZ = baseRelZ === null ? currentRelZ : baseRelZ * 0.5 + currentRelZ * 0.5;
    }
    if (currentLoom !== null && Number.isFinite(currentLoom)) {
      baseLoom = baseLoom === null ? currentLoom : baseLoom * 0.5 + currentLoom * 0.5;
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
        const indexMcp = lm[5];
        const middleMcp = lm[9];
        const indexTip = lm[8];

        const handScale = Math.max(dist2D(wrist, middleMcp), 1e-4);
        const loom = dist2D(indexMcp, indexTip) / handScale;
        const relZ = clamp(
          ((indexTip.z ?? 0) - (wrist.z ?? 0)) / Math.max(handScale * 4, 0.25),
          -1,
          1
        );
        const pointing = isIndexPointing(lm);

        hist.push({ t: now, x: indexTip.x, y: indexTip.y, relZ, loom, pointing });
        if (hist.length > MAX_HIST) hist.shift();

        let speedXY = 0;
        let vZ = 0;
        let vLoom = 0;
        if (hist.length >= 2) {
          const prev = hist[hist.length - 2];
          const dt = Math.max((now - prev.t) / 1000, 1e-3);
          speedXY = dist2D(prev, indexTip) / dt;
          vZ = (relZ - prev.relZ) / dt;
          vLoom = (loom - prev.loom) / dt;
        }
        if (hist.length >= 4) {
          const older = hist[hist.length - 4];
          const dt4 = Math.max((now - older.t) / 1000, 1e-3);
          const vZ4 = (relZ - older.relZ) / dt4;
          const vLoom4 = (loom - older.loom) / dt4;
          if (Math.abs(vZ4) > Math.abs(vZ)) vZ = vZ4;
          if (Math.abs(vLoom4) > Math.abs(vLoom)) vLoom = vLoom4;
        }

        const zJump = hist.length >= 2 ? Math.abs(relZ - hist[hist.length - 2].relZ) : 0;
        const badFrame = zJump > 0.35;

        if (baseRelZ === null && !badFrame) baseRelZ = relZ;
        if (baseLoom === null && !badFrame) baseLoom = loom;

        const dZ = baseRelZ === null ? 0 : relZ - baseRelZ;
        const dLoom = baseLoom === null ? 0 : (loom - baseLoom) / Math.max(baseLoom, 1e-4);

        const nearNeutral =
          !badFrame &&
          dZ > EXIT_NEUTRAL_DZ &&
          dLoom < EXIT_NEUTRAL_LOOM &&
          speedXY < MAX_SWEEP_SPEED_PER_S * 0.85;

        const cooldownOk = now - lastClickMs >= CLICK_COOLDOWN_MS;

        if (!pokeActive) {
          if (!badFrame && speedXY < MAX_SWEEP_SPEED_PER_S * 0.75) {
            baseRelZ = baseRelZ * 0.9 + relZ * 0.1;
            baseLoom = baseLoom * 0.9 + loom * 0.1;
          }
          if (nearNeutral && cooldownOk && pointing) {
            armed = true;
          }
        }

        let clickEvent = false;
        let gesture = pointing ? "hover" : "idle";

        const approaching = vZ < APPROACH_VZ_PER_S || vLoom > APPROACH_VLOOM_PER_S;
        const retracting = vZ > RETRACT_VZ_PER_S || vLoom < RETRACT_VLOOM_PER_S;
        const enteringDepth = !badFrame && (dZ < ENTER_DZ || dLoom > ENTER_LOOM);

        if (!pokeActive) {
          if (armed && cooldownOk && pointing && enteringDepth) {
            pokeActive = true;
            armed = false;
            pokeStartMs = now;
            pokePeakMs = now;
            pokeAnchor = { x: indexTip.x, y: indexTip.y };
            pokeMinZ = dZ;
            pokeMaxLoom = dLoom;
            pokeMaxDrift = 0;
            pokeMaxSpeedXY = speedXY;
            pokeSawApproach = approaching || dZ < ENTER_DZ * 1.2 || dLoom > ENTER_LOOM * 1.2;
            pokeMissFrames = 0;
            lastCancelReason = "none";
            gesture = "poke";
          }
        } else {
          const drift = pokeAnchor ? dist2D(pokeAnchor, indexTip) : 0;
          pokeMaxDrift = Math.max(pokeMaxDrift, drift);
          pokeMaxSpeedXY = Math.max(pokeMaxSpeedXY, speedXY);

          if (dZ < pokeMinZ) {
            pokeMinZ = dZ;
            pokePeakMs = now;
          }
          if (dLoom > pokeMaxLoom) {
            pokeMaxLoom = dLoom;
            pokePeakMs = now;
          }
          if (approaching) pokeSawApproach = true;

          if (!pointing || badFrame) {
            pokeMissFrames += 1;
          } else {
            pokeMissFrames = 0;
          }

          const duration = now - pokeStartMs;
          const isSweepCancel =
            pokeMaxDrift > MAX_POKE_DRIFT && pokeMaxSpeedXY > MAX_SWEEP_SPEED_PER_S;

          if (isSweepCancel) {
            resetEpisode("sweep", false, relZ, loom);
          } else if (duration > MAX_POKE_MS) {
            resetEpisode("timeout", false, relZ, loom);
          } else if (pokeMissFrames >= MAX_MISS_FRAMES) {
            resetEpisode("lost_hand", false, relZ, loom);
          } else {
            const returned =
              nearNeutral || (pokeSawApproach && retracting && now - pokePeakMs >= 30);
            if (returned) {
              const peakExcursionOk =
                pokeMinZ <= ENTER_DZ || pokeMaxLoom >= ENTER_LOOM;
              const waveformOk = pokeSawApproach && duration >= MIN_POKE_MS;

              if (peakExcursionOk && waveformOk && cooldownOk) {
                clickEvent = true;
                lastClickMs = now;
                lastCancelReason = "none";
                gesture = "click";
              } else {
                lastCancelReason = !waveformOk ? "no_pattern" : "shallow";
              }
              resetEpisode(lastCancelReason, nearNeutral, relZ, loom);
            } else {
              gesture = "poke";
            }
          }
        }

        const dwellMs = pokeActive ? Math.round(now - pokeStartMs) : 0;

        if (ctx && canvasEl) {
          ctx.fillStyle =
            gesture === "click"
              ? "#facc15"
              : pokeActive
                ? "#22c55e"
                : pointing
                  ? "#38bdf8"
                  : "#94a3b8";
          for (const pt of lm) {
            ctx.beginPath();
            ctx.arc(pt.x * canvasEl.width, pt.y * canvasEl.height, 4, 0, Math.PI * 2);
            ctx.fill();
          }
        }

        onFrame?.({
          detected: true,
          pointing,
          pinch: pokeActive,
          gesture,
          clickEvent,
          cancelReason: lastCancelReason,
          delegate: activeDelegate,
          x: indexTip.x,
          y: indexTip.y,
          deltaZ: dZ,
          minDeltaZ: pokeActive ? pokeMinZ : dZ,
          loomRatio: dLoom,
          peakLoom: pokeActive ? pokeMaxLoom : dLoom,
          maxDrift: pokeActive ? pokeMaxDrift : 0,
          peakSpeed: pokeActive ? pokeMaxSpeedXY : speedXY,
          dwellMs,
        });
      } else {
        hist.length = 0;
        if (pokeActive) {
          pokeMissFrames += 1;
          if (pokeMissFrames >= MAX_MISS_FRAMES) {
            resetEpisode("lost_hand", false, null, null);
          }
        }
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
          minDeltaZ: 0,
          loomRatio: 0,
          peakLoom: 0,
          maxDrift: 0,
          peakSpeed: 0,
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