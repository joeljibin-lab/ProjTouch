import {
  FilesetResolver,
  HandLandmarker,
} from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision/vision_bundle.mjs";

const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task";

let landmarker = null;
let rafId = null;
let lastVideoTime = -1;

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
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

  let pinchActive = false;
  let pinchStartMs = 0;

  const loop = (now) => {
    if (videoEl.readyState >= 2 && videoEl.currentTime !== lastVideoTime) {
      lastVideoTime = videoEl.currentTime;

      if (canvasEl && (canvasEl.width !== videoEl.videoWidth || canvasEl.height !== videoEl.videoHeight)) {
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
        const thumbTip = lm[4];
        const middleMcp = lm[9];
        const indexTip = lm[8];

        const handScale = Math.max(dist(wrist, middleMcp), 1e-4);
        const pinchRatio = dist(thumbTip, indexTip) / handScale;

        // Hysteresis prevents rapid flicker around the threshold
        if (!pinchActive && pinchRatio < 0.35) {
          pinchActive = true;
          pinchStartMs = now;
        } else if (pinchActive && pinchRatio > 0.48) {
          pinchActive = false;
          pinchStartMs = 0;
        }

        const dwellMs = pinchActive ? Math.round(now - pinchStartMs) : 0;

        if (ctx && canvasEl) {
          ctx.fillStyle = pinchActive ? "#22c55e" : "#38bdf8";
          for (const pt of lm) {
            ctx.beginPath();
            ctx.arc(pt.x * canvasEl.width, pt.y * canvasEl.height, 4, 0, Math.PI * 2);
            ctx.fill();
          }
        }

        onFrame?.({
          detected: true,
          x: indexTip.x,
          y: indexTip.y,
          pinch: pinchActive,
          dwellMs,
          pinchRatio,
        });
      } else {
        pinchActive = false;
        pinchStartMs = 0;
        onFrame?.({ detected: false, x: null, y: null, pinch: false, dwellMs: 0 });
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