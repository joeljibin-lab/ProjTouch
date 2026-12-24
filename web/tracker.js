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

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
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
  return { x: clamp01(x / pts.length), y: clamp01(y / pts.length) };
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

  const CLICK_SETTLE_MS = options.clickSettleMs ?? 140;
  const SCROLL_DEADBAND_Y = options.scrollDeadbandY ?? 0.035;
  const CLICK_COOLDOWN_MS = options.cooldownMs ?? 350;
  const OPEN_REARM_FRAMES = options.openRearmFrames ?? 3;
  const MISSING_RESET_FRAMES = options.missingResetFrames ?? 5;

  let smoothCursor = null;
  let fistAnchor = null;
  let lastScrollY = null;
  let fistStartMs = 0;
  let lastClickMs = -9999;

  let armed = true;
  let mode = "hover"; // "hover" | "fist_pending" | "scroll" | "clicked"
  let openStreak = 0;
  let missingStreak = 0;

  const resetCycle = () => {
    armed = true;
    mode = "hover";
    fistAnchor = null;
    lastScrollY = null;
    fistStartMs = 0;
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
        missingStreak = 0;

        const rawCursor = getPalmCursor(lm);
        smoothCursor = smoothCursor
          ? {
              x: clamp01(smoothCursor.x * 0.65 + rawCursor.x * 0.35),
              y: clamp01(smoothCursor.y * 0.65 + rawCursor.y * 0.35),
            }
          : rawCursor;

        const openPalm = isOpenPalm(lm);
        const closedFist = isClosedFist(lm);

        let clickEvent = false;
        let scrollDeltaY = 0;
        let outX = smoothCursor.x;
        let outY = smoothCursor.y;

        if (openPalm) {
          openStreak += 1;
          if (openStreak >= OPEN_REARM_FRAMES) {
            resetCycle();
          }
          mode = armed ? "hover" : "idle";
        } else {
          openStreak = 0;

          if (closedFist) {
            if (!fistAnchor) {
              fistAnchor = { ...smoothCursor };
              lastScrollY = smoothCursor.y;
              fistStartMs = now;
              if (armed) mode = "fist_pending";
            } else {
              const movedY = Math.abs(smoothCursor.y - fistAnchor.y);

              if (mode === "scroll" || movedY >= SCROLL_DEADBAND_Y) {
                mode = "scroll";
                scrollDeltaY = smoothCursor.y - lastScrollY;
                lastScrollY = smoothCursor.y;
                outX = fistAnchor.x;
                outY = smoothCursor.y;
              } else if (
                armed &&
                mode === "fist_pending" &&
                now - fistStartMs >= CLICK_SETTLE_MS &&
                now - lastClickMs >= CLICK_COOLDOWN_MS
              ) {
                clickEvent = true;
                lastClickMs = now;
                armed = false;
                mode = "clicked";
                outX = fistAnchor.x;
                outY = fistAnchor.y;
              } else if (!armed && mode !== "scroll") {
                mode = "clicked";
                outX = fistAnchor.x;
                outY = fistAnchor.y;
              }
            }
          } else {
            fistAnchor = null;
            lastScrollY = null;
            fistStartMs = 0;
            mode = armed ? "hover" : "idle";
          }
        }

        if (ctx && canvasEl) {
          ctx.fillStyle =
            clickEvent
              ? "#facc15"
              : mode === "scroll"
                ? "#a855f7"
                : mode === "clicked"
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
          armed,
          pointing: openPalm,
          pinch: closedFist,
          gesture: clickEvent ? "click" : mode,
          clickEvent,
          scrollDeltaY,
          space: "touchpad",
          delegate: activeDelegate,
          x: outX,
          y: outY,
        });
      } else {
        missingStreak += 1;
        if (missingStreak >= MISSING_RESET_FRAMES) {
          resetCycle();
        }
        onFrame?.({
          detected: false,
          armed,
          pointing: false,
          pinch: false,
          gesture: "none",
          clickEvent: false,
          scrollDeltaY: 0,
          space: "touchpad",
          delegate: activeDelegate,
          x: null,
          y: null,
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