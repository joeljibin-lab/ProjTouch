import {
  FilesetResolver,
  HandLandmarker,
} from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision/vision_bundle.mjs";
import {
  applyHomography,
  clamp01,
  detectBlueScreenQuad,
  isPointInQuad,
  quadToHomography,
  smoothQuad,
} from "./screenQuad.js";

const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task";

let landmarker = null;
let activeDelegate = null;
let rafId = null;
let lastVideoTime = -1;

let lockedQuad = null;
let lockedHomography = null;

function dist2D(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function getFingerExtensionRatios(lm) {
  const wrist = lm[0];
  const middleMcp = lm[9];
  const palmScale = Math.max(dist2D(wrist, middleMcp), 1e-4);

  const fingers = [
    [5, 6, 8],    // index
    [9, 10, 12],  // middle
    [13, 14, 16], // ring
    [17, 18, 20], // pinky
  ];

  const extensions = fingers.map(([, pip, tip]) => {
    const tipDist = dist2D(lm[tip], wrist) / palmScale;
    const pipDist = dist2D(lm[pip], wrist) / palmScale;
    return tipDist - pipDist;
  });

  const thumbExtension = dist2D(lm[4], lm[5]) / palmScale;
  return { extensions, thumbExtension };
}

function isOpenPalm(lm) {
  const { extensions, thumbExtension } = getFingerExtensionRatios(lm);
  const extendedCount = extensions.filter((d) => d > 0.22).length;
  return extendedCount >= 3 && thumbExtension > 0.22;
}

function isClosedFist(lm) {
  const { extensions, thumbExtension } = getFingerExtensionRatios(lm);
  const curledCount = extensions.filter((d) => d < 0.09).length;
  return curledCount >= 3 && thumbExtension < 0.58;
}

function getPalmCursor(lm) {
  const pts = [lm[0], lm[5], lm[9], lm[13], lm[17]];
  let x = 0;
  let y = 0;
  for (const p of pts) {
    x += p.x;
    y += p.y;
  }
  return { x: x / pts.length, y: y / pts.length };
}

export function setLockedScreenQuad(quad) {
  if (quad && quad.length === 4) {
    lockedQuad = quad.map((p) => ({ ...p }));
    lockedHomography = quadToHomography(lockedQuad);
  } else {
    lockedQuad = null;
    lockedHomography = null;
  }
}

export function getLockedScreenQuad() {
  return lockedQuad ? lockedQuad.map((p) => ({ ...p })) : null;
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

export async function startHandTracking(videoEl, canvasEl, onFrame, options = {}) {
  stopHandTracking();
  const detector = await initHandTracker();
  const ctx = canvasEl ? canvasEl.getContext("2d") : null;

  const autoCalibrateQuad = options.autoCalibrateQuad ?? true;
  const FIST_CONFIRM_MS = options.fistConfirmMs ?? 140;
  const CLICK_COOLDOWN_MS = options.cooldownMs ?? 350;
  const OPEN_REARM_FRAMES = options.openRearmFrames ?? 3;
  const MISSING_RESET_FRAMES = options.missingResetFrames ?? 5;

  if (options.quad) {
    setLockedScreenQuad(options.quad);
  }

  let candidateQuad = null;
  let quadLockSamples = 0;

  let smoothCamCursor = null;
  let latchedTabletPt = null;

  let armed = true;
  let firedThisCycle = false;
  let fistCandidateSinceMs = 0;
  let lastClickMs = -9999;

  let openStreak = 0;
  let closedStreak = 0;
  let missingStreak = 0;

  const drawQuad = (quad, color, dashed = false) => {
    if (!ctx || !canvasEl || !quad || quad.length !== 4) return;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    if (dashed) ctx.setLineDash([8, 6]);
    ctx.beginPath();
    ctx.moveTo(quad[0].x * canvasEl.width, quad[0].y * canvasEl.height);
    for (let i = 1; i < 4; i++) {
      ctx.lineTo(quad[i].x * canvasEl.width, quad[i].y * canvasEl.height);
    }
    ctx.closePath();
    ctx.stroke();
    ctx.restore();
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

      // Auto-detect blue screen quad while calibrating (before hand occludes it)
      if (!lockedQuad && autoCalibrateQuad && !lm) {
        const detected = detectBlueScreenQuad(videoEl);
        if (detected) {
          candidateQuad = smoothQuad(candidateQuad, detected, 0.35);
          quadLockSamples += 1;
          if (quadLockSamples >= 12) {
            setLockedScreenQuad(candidateQuad);
          }
        }
      }

      if (lm && lm.length >= 21) {
        missingStreak = 0;

        const rawCursor = getPalmCursor(lm);
        smoothCamCursor = smoothCamCursor
          ? {
              x: smoothCamCursor.x * 0.65 + rawCursor.x * 0.35,
              y: smoothCamCursor.y * 0.65 + rawCursor.y * 0.35,
            }
          : rawCursor;

        const insideScreen = lockedQuad ? isPointInQuad(smoothCamCursor, lockedQuad) : true;
        const mapped = lockedHomography
          ? applyHomography(lockedHomography, smoothCamCursor)
          : smoothCamCursor;

        const tabletPt = mapped
          ? { x: clamp01(mapped.x), y: clamp01(mapped.y) }
          : { x: clamp01(smoothCamCursor.x), y: clamp01(smoothCamCursor.y) };

        const openPalm = isOpenPalm(lm);
        const closedFist = isClosedFist(lm);

        if (openPalm) {
          openStreak += 1;
          closedStreak = 0;
          fistCandidateSinceMs = 0;

          if (openStreak >= OPEN_REARM_FRAMES) {
            armed = true;
            firedThisCycle = false;
            latchedTabletPt = null;
          }
        } else if (closedFist) {
          closedStreak += 1;
          openStreak = 0;
          if (fistCandidateSinceMs === 0) fistCandidateSinceMs = now;
        } else {
          openStreak = 0;
          closedStreak = 0;
          fistCandidateSinceMs = 0;
        }

        let clickEvent = false;
        let gesture = !insideScreen
          ? "outside"
          : openPalm
            ? "hover"
            : closedFist
              ? "fist"
              : "idle";

        if (
          insideScreen &&
          closedFist &&
          armed &&
          !firedThisCycle &&
          now - lastClickMs >= CLICK_COOLDOWN_MS &&
          now - fistCandidateSinceMs >= FIST_CONFIRM_MS
        ) {
          latchedTabletPt = { ...tabletPt };
          clickEvent = true;
          firedThisCycle = true;
          armed = false;
          lastClickMs = now;
          gesture = "click";
        } else if (firedThisCycle && closedFist) {
          gesture = "latched";
        }

        const out = firedThisCycle && latchedTabletPt ? latchedTabletPt : tabletPt;

        if (ctx && canvasEl) {
          if (lockedQuad) drawQuad(lockedQuad, "#22c55e", false);
          else if (candidateQuad) drawQuad(candidateQuad, "#38bdf8", true);

          ctx.fillStyle =
            gesture === "click"
              ? "#facc15"
              : firedThisCycle
                ? "#22c55e"
                : openPalm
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
          calibrated: Boolean(lockedQuad),
          insideScreen,
          armed,
          pointing: openPalm,
          pinch: closedFist,
          gesture,
          clickEvent,
          space: lockedHomography ? "tablet" : "camera",
          delegate: activeDelegate,
          x: out.x,
          y: out.y,
          camX: smoothCamCursor.x,
          camY: smoothCamCursor.y,
        });
      } else {
        missingStreak += 1;
        openStreak = 0;
        closedStreak = 0;
        fistCandidateSinceMs = 0;

        if (missingStreak >= MISSING_RESET_FRAMES) {
          armed = true;
          firedThisCycle = false;
          latchedTabletPt = null;
          smoothCamCursor = null;
        }

        if (ctx && canvasEl) {
          if (lockedQuad) drawQuad(lockedQuad, "#22c55e", false);
          else if (candidateQuad) drawQuad(candidateQuad, "#38bdf8", true);
        }

        onFrame?.({
          detected: false,
          calibrated: Boolean(lockedQuad),
          insideScreen: false,
          armed,
          pointing: false,
          pinch: false,
          gesture: "none",
          clickEvent: false,
          space: lockedHomography ? "tablet" : "camera",
          delegate: activeDelegate,
          x: null,
          y: null,
          camX: null,
          camY: null,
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