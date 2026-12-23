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
    dist2D(indexTip, wrist) > dist2D(indexPip, wrist) * 1.03 &&
    dist2D(indexTip, indexMcp) > dist2D(indexPip, indexMcp) * 1.01 &&
    dist2D(indexTip, indexMcp) > dist2D(wrist, indexMcp) * 0.38;

  const middleCurled = dist2D(middleTip, wrist) < dist2D(middlePip, wrist) * 1.22;
  const ringCurled = dist2D(ringTip, wrist) < dist2D(ringPip, wrist) * 1.22;
  const pinkyCurled = dist2D(pinkyTip, wrist) < dist2D(pinkyPip, wrist) * 1.24;

  const thumbTip = lm[4];
  const handScale = Math.max(dist2D(wrist, middleMcp), 1e-4);
  const thumbTucked = dist2D(thumbTip, middleMcp) / handScale < 1.45;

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

  // Dual-EMA depth + loom state
  let slowRelZ = null;
  let fastRelZ = null;
  let slowLoom = null;
  let fastLoom = null;
  let prevRelZ = null;
  let prevTip = null;

  // Poke state machine
  let pokeActive = false;
  let clickFiredInPoke = false;
  let pokeStartMs = 0;
  let pokeAnchor = null;
  let maxDrift = 0;
  let minDeltaZ = 0;
  let peakLoom = 0;
  let peakSpeed = 0;
  let graceFramesLeft = 0;

  // Arming & cooldown
  let lastClickMs = -9999;
  let hoverSinceMs = 0;
  let armedForNextClick = true;
  let lastCancelReason = "none";

  // Tuned poke + loom + grace parameters
  const POKE_ENTER_DELTA_Z = -0.022;
  const POKE_EXIT_DELTA_Z = -0.006;
  const FAST_STEP_DELTA_Z = -0.012;
  const LOOM_ENTER_RATIO = 0.08;
  const MIN_CLICK_DEPTH_OR_LOOM_Z = -0.015;
  const MIN_CLICK_LOOM_RATIO = 0.06;
  const MAX_INSTANT_Z_JUMP = 0.35;
  const MAX_POKE_DRIFT = 0.28;
  const SWEEP_SPEED_PER_MS = 0.0032;
  const MIN_POKE_MS = 25;
  const MAX_POKE_MS = 1200;
  const CLICK_COOLDOWN_MS = 260;
  const REARM_HOVER_MS = 45;
  const GRACE_FRAMES = 3;

  const commitOrAbortPoke = (relZ, now, reasonHint) => {
    const duration = now - pokeStartMs;
    const depthQualifies = minDeltaZ <= MIN_CLICK_DEPTH_OR_LOOM_Z;
    const loomQualifies = peakLoom >= MIN_CLICK_LOOM_RATIO;
    const dwellQualifies = duration >= MIN_POKE_MS && duration <= MAX_POKE_MS + 250;
    const cooldownReady = now - lastClickMs >= CLICK_COOLDOWN_MS;

    let clickEvent = false;
    if (!clickFiredInPoke && cooldownReady && dwellQualifies && (depthQualifies || loomQualifies)) {
      clickEvent = true;
      clickFiredInPoke = true;
      lastClickMs = now;
      lastCancelReason = "none";
    } else {
      lastCancelReason =
        reasonHint ||
        (!dwellQualifies ? (duration < MIN_POKE_MS ? "too_short" : "timeout") : "shallow");
    }

    pokeActive = false;
    pokeAnchor = null;
    graceFramesLeft = 0;
    armedForNextClick = false;
    hoverSinceMs = 0;

    // Pull slow baseline slightly back from poked depth so re-arming isn't starved
    if (relZ !== null && Number.isFinite(relZ)) {
      slowRelZ = slowRelZ === null ? relZ : Math.max(slowRelZ, relZ + 0.014);
      fastRelZ = relZ;
    }

    return clickEvent;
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
        const fingerLen = dist2D(indexMcp, indexTip);
        const loomMetric = fingerLen / handScale;
        const pointing = isIndexPointing(lm);

        const tipSpeed =
          prevTip && now > prevTip.t
            ? dist2D(prevTip, indexTip) / (now - prevTip.t)
            : 0;
        prevTip = { x: indexTip.x, y: indexTip.y, t: now };
        if (pokeActive && tipSpeed > peakSpeed) peakSpeed = tipSpeed;

        const relZ =
          ((indexTip.z ?? 0) - (wrist.z ?? 0)) / Math.max(handScale * 4, 0.25);
        const zStep = prevRelZ === null ? 0 : Math.abs(relZ - prevRelZ);
        prevRelZ = relZ;

        const likelyOcclusionFlip = zStep > MAX_INSTANT_Z_JUMP;

        if (slowRelZ === null && !likelyOcclusionFlip) {
          slowRelZ = relZ;
          fastRelZ = relZ;
        } else if (!likelyOcclusionFlip) {
          fastRelZ = fastRelZ === null ? relZ : fastRelZ * 0.55 + relZ * 0.45;
        }

        if (slowLoom === null) {
          slowLoom = loomMetric;
          fastLoom = loomMetric;
        } else {
          fastLoom = fastLoom * 0.55 + loomMetric * 0.45;
        }

        const deltaZ = relZ - (slowRelZ ?? relZ);
        const fastStepZ = (fastRelZ ?? relZ) - (slowRelZ ?? relZ);
        const loomRatio = slowLoom > 1e-4 ? (loomMetric - slowLoom) / slowLoom : 0;

        const cooldownReady = now - lastClickMs >= CLICK_COOLDOWN_MS;
        const depthRecovered = deltaZ > POKE_EXIT_DELTA_Z;

        if (!pokeActive) {
          // Update slow baselines only during calm/neutral frames so pokes don't get absorbed
          if (!likelyOcclusionFlip && tipSpeed < SWEEP_SPEED_PER_MS * 0.75) {
            if (deltaZ > -0.004) {
              slowRelZ = slowRelZ * 0.95 + relZ * 0.05;
            }
            if (loomRatio < 0.03) {
              slowLoom = slowLoom * 0.95 + loomMetric * 0.05;
            }
          }

          if (!likelyOcclusionFlip && cooldownReady && (pointing || hoverSinceMs > 0)) {
            if (hoverSinceMs === 0) hoverSinceMs = now;
            if (now - hoverSinceMs >= REARM_HOVER_MS && depthRecovered) {
              armedForNextClick = true;
            }
          } else {
            hoverSinceMs = 0;
            if (!pointing) armedForNextClick = false;
          }
        }

        let clickEvent = false;
        let gesture = pointing ? "hover" : "idle";

        const depthEntry =
          !likelyOcclusionFlip &&
          (deltaZ < POKE_ENTER_DELTA_Z ||
            (fastStepZ < FAST_STEP_DELTA_Z && loomRatio > LOOM_ENTER_RATIO * 0.6));
        const loomEntry = !likelyOcclusionFlip && loomRatio > LOOM_ENTER_RATIO;

        if (
          !pokeActive &&
          armedForNextClick &&
          cooldownReady &&
          (pointing || loomEntry) &&
          (depthEntry || loomEntry)
        ) {
          pokeActive = true;
          clickFiredInPoke = false;
          armedForNextClick = false;
          pokeStartMs = now;
          pokeAnchor = { x: indexTip.x, y: indexTip.y };
          maxDrift = 0;
          minDeltaZ = deltaZ;
          peakLoom = loomRatio;
          peakSpeed = tipSpeed;
          graceFramesLeft = GRACE_FRAMES;
          lastCancelReason = "none";
          gesture = "poke";
        } else if (pokeActive) {
          const drift = pokeAnchor ? dist2D(pokeAnchor, indexTip) : 0;
          if (drift > maxDrift) maxDrift = drift;
          if (deltaZ < minDeltaZ) minDeltaZ = deltaZ;
          if (loomRatio > peakLoom) peakLoom = loomRatio;

          const duration = now - pokeStartMs;
          const severeSweepAbort = drift > MAX_POKE_DRIFT && tipSpeed > SWEEP_SPEED_PER_MS;
          const timedOut = duration > MAX_POKE_MS;
          const recovered = depthRecovered && loomRatio < LOOM_ENTER_RATIO * 0.5;

          const frameLooksHealthy =
            !likelyOcclusionFlip && !severeSweepAbort && !timedOut && (pointing || loomEntry);

          if (frameLooksHealthy) {
            graceFramesLeft = GRACE_FRAMES;
          } else {
            graceFramesLeft -= 1;
          }

          if (severeSweepAbort) {
            pokeActive = false;
            pokeAnchor = null;
            clickFiredInPoke = false;
            armedForNextClick = false;
            hoverSinceMs = 0;
            lastCancelReason = "sweep_drift";
            gesture = pointing ? "hover" : "idle";
          } else if (recovered || timedOut || graceFramesLeft <= 0) {
            const reasonHint = timedOut
              ? "timeout"
              : graceFramesLeft <= 0 && !pointing
                ? "flicker_exit"
                : null;
            clickEvent = commitOrAbortPoke(relZ, now, reasonHint);
            gesture = clickEvent ? "click" : pointing ? "hover" : "idle";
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
          minDeltaZ,
          loomRatio,
          peakLoom,
          maxDrift,
          peakSpeed,
          dwellMs,
        });
      } else {
        if (pokeActive && graceFramesLeft > 0) {
          graceFramesLeft -= 1;
          if (graceFramesLeft === 0) {
            const duration = now - pokeStartMs;
            if (duration >= 90 && !clickFiredInPoke && now - lastClickMs >= CLICK_COOLDOWN_MS) {
              lastClickMs = now;
              clickFiredInPoke = true;
              lastCancelReason = "none";
              onFrame?.({
                detected: false,
                pointing: false,
                pinch: false,
                gesture: "click",
                clickEvent: true,
                cancelReason: "none",
                delegate: activeDelegate,
                x: pokeAnchor?.x ?? null,
                y: pokeAnchor?.y ?? null,
                deltaZ: minDeltaZ,
                minDeltaZ,
                loomRatio: peakLoom,
                peakLoom,
                maxDrift,
                peakSpeed,
                dwellMs: Math.round(duration),
              });
              pokeActive = false;
              pokeAnchor = null;
              graceFramesLeft = 0;
              armedForNextClick = false;
              hoverSinceMs = 0;
            } else {
              commitOrAbortPoke(null, now, "lost_hand");
            }
          }
        } else if (pokeActive) {
          pokeActive = false;
          pokeAnchor = null;
          clickFiredInPoke = false;
          lastCancelReason = "lost_hand";
        }
        prevRelZ = null;
        prevTip = null;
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