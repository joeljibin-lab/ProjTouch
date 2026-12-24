import {
  FilesetResolver,
  HandLandmarker,
} from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/+esm";

const WASM_URL =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm";
const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

const MIN_PALM_SCALE = 0.085;
const PERSIST_FRAMES = 3;
const SCROLL_DIR_HOLD_FRAMES = 4;

// Tune 0.52–0.65 to make clicking earlier or later
const EARLY_CURL_THRESHOLD = 0.56;
const MIN_CURLED_FINGERS_FOR_FIST = 3;

let landmarker = null;
let rafId = null;
let running = false;
let paused = false;

function dist2D(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function fingerCurl(wrist, mcp, tip) {
  const mcpDist = Math.max(dist2D(wrist, mcp), 1e-5);
  const tipDist = dist2D(wrist, tip);
  const ratio = tipDist / mcpDist;
  return Math.max(0, Math.min(1, (2.0 - ratio) / 1.05));
}

function analyzeHand(lm, lockedScrollDir) {
  const wrist = lm[0];
  const indexMcp = lm[5];
  const indexPip = lm[6];
  const indexTip = lm[8];
  const middleMcp = lm[9];
  const middleTip = lm[12];
  const ringMcp = lm[13];
  const ringTip = lm[16];
  const pinkyMcp = lm[17];
  const pinkyTip = lm[20];

  const palmScale = Math.max(
    dist2D(wrist, middleMcp),
    dist2D(indexMcp, pinkyMcp) * 0.85,
    1e-5
  );

  const indexCurl = fingerCurl(wrist, indexMcp, indexTip);
  const middleCurl = fingerCurl(wrist, middleMcp, middleTip);
  const ringCurl = fingerCurl(wrist, ringMcp, ringTip);
  const pinkyCurl = fingerCurl(wrist, pinkyMcp, pinkyTip);

  const curls = [indexCurl, middleCurl, ringCurl, pinkyCurl];
  const curledCount = curls.filter((c) => c >= EARLY_CURL_THRESHOLD).length;
  const avgCurl = curls.reduce((a, b) => a + b, 0) / curls.length;

  const indexExtended = indexCurl < 0.42;
  const othersCurled =
    middleCurl >= EARLY_CURL_THRESHOLD - 0.04 &&
    ringCurl >= EARLY_CURL_THRESHOLD - 0.04 &&
    pinkyCurl >= EARLY_CURL_THRESHOLD - 0.04;

  // Normalize vertical offset by palmScale so distance from camera doesn't skew it
  const tipVsMcpY = (indexTip.y - indexMcp.y) / palmScale;
  const tipVsPipY = (indexTip.y - indexPip.y) / palmScale;
  const tipVsWristY = (indexTip.y - wrist.y) / palmScale;
  const combinedPitch = tipVsMcpY * 0.5 + tipVsPipY * 0.3 + tipVsWristY * 0.2;

  // Hysteresis: require a stronger swing to flip an already-active scroll direction
  const upThreshold = lockedScrollDir === -1 ? -0.18 : -0.34;
  const downThreshold = lockedScrollDir === 1 ? 0.18 : 0.34;

  let gesture = "open";
  let rawScrollDir = 0;

  if (indexExtended && othersCurled) {
    if (combinedPitch <= upThreshold) {
      gesture = "point_up";
      rawScrollDir = -1;
    } else if (combinedPitch >= downThreshold) {
      gesture = "point_down";
      rawScrollDir = 1;
    } else {
      gesture = "point";
      rawScrollDir = 0;
    }
  } else if (
    curledCount >= MIN_CURLED_FINGERS_FOR_FIST ||
    avgCurl >= EARLY_CURL_THRESHOLD + 0.06
  ) {
    gesture = "fist";
  }

  const cx = (wrist.x + indexMcp.x + middleMcp.x + pinkyMcp.x) / 4;
  const cy = (wrist.y + indexMcp.y + middleMcp.y + pinkyMcp.y) / 4;

  return {
    palmScale,
    avgCurl,
    curledCount,
    gesture,
    rawScrollDir,
    combinedPitch,
    x: cx,
    y: cy,
  };
}

function drawPreview(canvas, video, lm, stateText) {
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const w = video.videoWidth || 640;
  const h = video.videoHeight || 360;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }

  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(video, 0, 0, w, h);

  if (lm) {
    ctx.fillStyle = "#38bdf8";
    for (const pt of lm) {
      ctx.beginPath();
      ctx.arc(pt.x * w, pt.y * h, 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  if (stateText) {
    ctx.fillStyle = "rgba(15, 18, 23, 0.78)";
    ctx.fillRect(10, 10, 320, 28);
    ctx.fillStyle = "#f3f5f8";
    ctx.font = "13px system-ui, sans-serif";
    ctx.fillText(stateText, 18, 29);
  }
}

export async function startHandTracking(videoEl, previewCanvas, onFrame) {
  stopHandTracking();

  if (!landmarker) {
    const vision = await FilesetResolver.forVisionTasks(WASM_URL);
    landmarker = await HandLandmarker.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath: MODEL_URL,
        delegate: "GPU",
      },
      runningMode: "VIDEO",
      numHands: 1,
      minHandDetectionConfidence: 0.5,
      minHandPresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
    });
  }

  running = true;
  paused = false;

  let seenFrames = 0;
  let smoothX = null;
  let smoothY = null;
  let prevGesture = "open";
  let armed = true;
  let lastVideoTime = -1;

  let lockedScrollDir = 0;
  let candidateDir = 0;
  let candidateCount = 0;

  const tick = () => {
    if (!running) return;

    if (paused) {
      rafId = requestAnimationFrame(tick);
      return;
    }

    if (videoEl.readyState >= 2 && videoEl.currentTime !== lastVideoTime) {
      lastVideoTime = videoEl.currentTime;
      const nowMs = performance.now();
      const res = landmarker.detectForVideo(videoEl, nowMs);
      const lm = res?.landmarks?.[0] || null;

      if (!lm) {
        seenFrames = 0;
        smoothX = null;
        smoothY = null;
        prevGesture = "open";
        lockedScrollDir = 0;
        candidateDir = 0;
        candidateCount = 0;
        drawPreview(previewCanvas, videoEl, null, "No hand");
        onFrame({
          detected: false,
          armed,
          gesture: "none",
          scrollDir: 0,
          x: null,
          y: null,
          clickEvent: false,
          scrollDeltaY: 0,
        });
      } else {
        const m = analyzeHand(lm, lockedScrollDir);

        if (m.palmScale < MIN_PALM_SCALE) {
          seenFrames = 0;
          lockedScrollDir = 0;
          candidateDir = 0;
          candidateCount = 0;
          drawPreview(previewCanvas, videoEl, lm, "Background hand ignored");
          onFrame({
            detected: false,
            armed,
            gesture: "none",
            scrollDir: 0,
            x: null,
            y: null,
            clickEvent: false,
            scrollDeltaY: 0,
          });
        } else {
          seenFrames += 1;
          if (seenFrames >= PERSIST_FRAMES) {
            const rawX = 1 - Math.max(0, Math.min(1, m.x));
            const rawY = Math.max(0, Math.min(1, m.y));

            smoothX = smoothX === null ? rawX : smoothX * 0.65 + rawX * 0.35;
            smoothY = smoothY === null ? rawY : smoothY * 0.65 + rawY * 0.35;

            if (m.gesture === "open") {
              armed = true;
            }

            // Debounce pointing direction so it doesn't randomly flip up/down
            if (m.rawScrollDir === candidateDir) {
              candidateCount += 1;
            } else {
              candidateDir = m.rawScrollDir;
              candidateCount = 1;
            }

            if (m.gesture !== "point_up" && m.gesture !== "point_down") {
              lockedScrollDir = 0;
            } else if (candidateCount >= SCROLL_DIR_HOLD_FRAMES) {
              lockedScrollDir = candidateDir;
            }

            const effectiveGesture =
              lockedScrollDir === -1
                ? "point_up"
                : lockedScrollDir === 1
                  ? "point_down"
                  : m.gesture;

            const clickEvent =
              m.gesture === "fist" && prevGesture !== "fist" && armed;
            if (clickEvent) {
              armed = false;
            }

            prevGesture = m.gesture;

            drawPreview(
              previewCanvas,
              videoEl,
              lm,
              `${effectiveGesture} pitch=${m.combinedPitch.toFixed(2)}`
            );

            onFrame({
              detected: true,
              armed,
              gesture: effectiveGesture,
              scrollDir: lockedScrollDir,
              x: smoothX,
              y: smoothY,
              curlScore: m.avgCurl,
              clickEvent,
              scrollDeltaY: 0,
            });
          }
        }
      }
    }

    rafId = requestAnimationFrame(tick);
  };

  rafId = requestAnimationFrame(tick);

  return {
    setPaused(v) {
      paused = Boolean(v);
    },
  };
}

export function stopHandTracking() {
  running = false;
  paused = false;
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
}