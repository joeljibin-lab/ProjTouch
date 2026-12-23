<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>ProjTouch</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 16px; }
    .card { max-width: 780px; margin: 0 auto 16px; background: #1e293b; border-radius: 12px; padding: 16px; }
    .row { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
    input, select, button { padding: 10px 12px; border-radius: 8px; border: 1px solid #334155; background: #0f172a; color: #f8fafc; }
    button { background: #2563eb; border: none; font-weight: 600; cursor: pointer; }
    button.secondary { background: #334155; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; color: #cbd5e1; }
    .stage { position: relative; width: 100%; max-width: 640px; aspect-ratio: 4 / 3; background: #020617; border-radius: 8px; overflow: hidden; margin-top: 8px; }
    .stage video, .stage canvas { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
    .stage video { opacity: 0.35; }
    #cursorDot { position: fixed; width: 18px; height: 18px; border-radius: 999px; background: rgba(56, 189, 248, 0.85); border: 2px solid #fff; transform: translate(-50%, -50%); pointer-events: none; display: none; z-index: 9999; }
  </style>
</head>
<body>
  <div id="cursorDot"></div>

  <div class="card">
    <h1>ProjTouch</h1>
    <div class="row">
      <select id="role">
        <option value="tablet">Tablet (Display + Receiver)</option>
        <option value="sender">Phone (Camera Sender)</option>
      </select>
      <input id="code" value="HH1234" maxlength="6" />
      <input id="signalUrl" value="wss://projtouch.onrender.com" style="flex:1;min-width:220px;" />
      <button id="connectBtn" type="button">Connect</button>
    </div>
    <div id="status">Status: disconnected</div>
    <div id="diag" class="mono">Diag: j=0 pj=0 sdp=0 ice=0 ptr=0 clk=0 | idle</div>
  </div>

  <div class="card" id="senderPanel">
    <h2>Sender Camera &amp; Calibration</h2>
    <div class="row">
      <button id="camBtn" type="button">Start Rear Camera</button>
      <button id="stopCamBtn" class="secondary" type="button">Stop Camera</button>
      <button id="testClickBtn" class="secondary" type="button">Send Test Click (0.5, 0.5)</button>
    </div>
    <div id="trackerStatus" class="mono">Tracker: idle</div>
    <div class="stage">
      <video id="video" playsinline muted></video>
      <canvas id="trackerCanvas"></canvas>
    </div>
  </div>

  <div class="card" id="receiverPanel">
    <h2>Tablet Calibration &amp; Bridge</h2>
    <div class="row">
      <input id="bridgeToken" placeholder="Local companion token" />
      <input id="bridgeUrl" value="http://127.0.0.1:8765/tap" style="flex:1;min-width:220px;" />
    </div>
    <div id="receiverReadout" class="mono">Receiver: waiting for pointer stream</div>
  </div>

  <script type="module">
    import { ProjTouchRTC } from "./rtc.js?v=5";
    import { startHandTracking, stopHandTracking } from "./tracker.js?v=5";

    const roleEl = document.getElementById("role");
    const codeEl = document.getElementById("code");
    const signalUrlEl = document.getElementById("signalUrl");
    const connectBtn = document.getElementById("connectBtn");
    const statusEl = document.getElementById("status");
    const diagEl = document.getElementById("diag");
    const camBtn = document.getElementById("camBtn");
    const stopCamBtn = document.getElementById("stopCamBtn");
    const testClickBtn = document.getElementById("testClickBtn");
    const trackerStatusEl = document.getElementById("trackerStatus");
    const videoEl = document.getElementById("video");
    const canvasEl = document.getElementById("trackerCanvas");
    const receiverReadout = document.getElementById("receiverReadout");
    const bridgeTokenEl = document.getElementById("bridgeToken");
    const bridgeUrlEl = document.getElementById("bridgeUrl");
    const cursorDot = document.getElementById("cursorDot");

    let ws = null;
    let rtc = null;
    let roomCode = "";
    let lastNote = "idle";
    let lastTapAt = 0;
    let cameraStream = null;
    let trackingStarting = false;
    let localClicks = 0;

    const counts = { j: 0, pj: 0, sdp: 0, ice: 0, ptr: 0, clk: 0 };

    function renderDiag() {
      diagEl.textContent =
        `Diag: j=${counts.j} pj=${counts.pj} sdp=${counts.sdp} ice=${counts.ice} ptr=${counts.ptr} clk=${counts.clk} | ${lastNote}`;
    }

    function setStatus(text) {
      statusEl.textContent = `Status: ${text}`;
    }

    function syncRolePanels() {
      const isSender = roleEl.value === "sender";
      document.getElementById("senderPanel").style.display = isSender ? "block" : "none";
      document.getElementById("receiverPanel").style.display = isSender ? "none" : "block";
    }

    async function forwardTapToBridge(x, y) {
      const now = Date.now();
      if (now - lastTapAt < 350) return;
      lastTapAt = now;

      const url = bridgeUrlEl.value.trim();
      if (!url) return;
      try {
        await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-ProjTouch-Token": bridgeTokenEl.value.trim(),
          },
          body: JSON.stringify({ x, y, code: roomCode }),
        });
      } catch {
        lastNote = "bridge-unreachable";
        renderDiag();
      }
    }

    function handlePointerFrame(msg) {
      if (roleEl.value !== "tablet") return;
      counts.ptr += 1;
      if (msg.clickEvent) counts.clk += 1;

      const x = typeof msg.x === "number" ? msg.x : null;
      const y = typeof msg.y === "number" ? msg.y : null;

      if (x !== null && y !== null) {
        cursorDot.style.display = "block";
        cursorDot.style.left = `${x * window.innerWidth}px`;
        cursorDot.style.top = `${y * window.innerHeight}px`;
        receiverReadout.textContent =
          `Receiver: (${x.toFixed(3)}, ${y.toFixed(3)}) gesture=${msg.gesture || "idle"} click=${Boolean(msg.clickEvent)}`;
        if (msg.clickEvent) {
          forwardTapToBridge(x, y);
        }
      }
      renderDiag();
    }

    function sendPointer(payload) {
      if (!roomCode) return;
      const frame = {
        type: "pointer",
        code: roomCode,
        role: roleEl.value,
        ts: Date.now(),
        ...payload,
      };

      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(frame));
        return;
      }
      rtc?.sendPointer(frame);
    }

    function connect() {
      roomCode = codeEl.value.trim().toUpperCase();
      if (!roomCode) return;

      ws?.close();
      rtc?.close();

      Object.keys(counts).forEach((k) => (counts[k] = 0));
      const role = roleEl.value;

      rtc = new ProjTouchRTC({
        role,
        onMessage: handlePointerFrame,
        onStateChange: (state) => setStatus(`Room ${roomCode} | ${state}`),
        onLog: (note) => {
          lastNote = note;
          renderDiag();
        },
      });

      ws = new WebSocket(signalUrlEl.value.trim());
      rtc.attachSignaling((signalMsg) => {
        if (signalMsg.type === "sdp") counts.sdp += 1;
        if (signalMsg.type === "ice") counts.ice += 1;
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ code: roomCode, role, ...signalMsg }));
        }
        renderDiag();
      });

      ws.onopen = () => {
        setStatus(`Room ${roomCode} | ws:open`);
        ws.send(JSON.stringify({ type: "join", code: roomCode, role }));
      };

      ws.onmessage = async (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }

        if (msg.type === "joined") {
          counts.j += 1;
          lastNote = `rx:joined(${msg.peerCount ?? 1})`;
          renderDiag();
          return;
        }

        if (msg.type === "peer-ready" || msg.type === "peer-joined") {
          counts.pj += 1;
          lastNote = `rx:${msg.type}`;
          renderDiag();
          if (role === "sender") await rtc.startOffer();
          return;
        }

        if (msg.type === "pointer") {
          handlePointerFrame(msg);
          return;
        }

        if (msg.type === "error") {
          lastNote = `err:${msg.message || "server"}`;
          renderDiag();
          return;
        }

        if (msg.type === "sdp") counts.sdp += 1;
        if (msg.type === "ice") counts.ice += 1;
        await rtc.handleSignal(msg);
        renderDiag();
      };

      ws.onclose = () => {
        lastNote = "ws:closed";
        renderDiag();
      };
    }

    async function startCameraAndTracker() {
      if (trackingStarting) return;
      trackingStarting = true;
      try {
        stopCameraAndTracker(false);
        cameraStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "environment" },
          audio: false,
        });
        videoEl.srcObject = cameraStream;
        await videoEl.play();

        trackerStatusEl.textContent = "Tracker: loading MediaPipe...";
        lastNote = "cam:live";
        renderDiag();

        await startHandTracking(videoEl, canvasEl, (frame) => {
          if (!frame.detected || frame.x == null || frame.y == null) {
            trackerStatusEl.textContent = `Tracker: no hand | localClicks=${localClicks}`;
            return;
          }

          if (frame.clickEvent) {
            localClicks += 1;
            lastNote = `tx:click(${frame.x.toFixed(2)},${frame.y.toFixed(2)})`;
            renderDiag();
          }

          trackerStatusEl.textContent =
            `Tracker: (${frame.x.toFixed(2)}, ${frame.y.toFixed(2)}) ${frame.gesture} dZ=${Number(frame.deltaZ || 0).toFixed(3)} localClicks=${localClicks}`;

          sendPointer({
            x: frame.x,
            y: frame.y,
            clickEvent: Boolean(frame.clickEvent),
            gesture: frame.gesture,
          });
        });
      } catch (err) {
        trackerStatusEl.textContent = `Tracker: cam-err(${err.message || err})`;
      } finally {
        trackingStarting = false;
      }
    }

    function stopCameraAndTracker(updateLabel = true) {
      stopHandTracking();
      if (cameraStream) {
        for (const track of cameraStream.getTracks()) track.stop();
        cameraStream = null;
      }
      videoEl.srcObject = null;
      const ctx = canvasEl.getContext("2d");
      ctx?.clearRect(0, 0, canvasEl.width, canvasEl.height);
      if (updateLabel) {
        trackerStatusEl.textContent = `Tracker: stopped | localClicks=${localClicks}`;
      }
    }

    camBtn.addEventListener("click", startCameraAndTracker);
    stopCamBtn.addEventListener("click", () => stopCameraAndTracker(true));

    testClickBtn.addEventListener("click", () => {
      localClicks += 1;
      sendPointer({ x: 0.5, y: 0.5, clickEvent: true, gesture: "click" });
      lastNote = "tx:test-click";
      trackerStatusEl.textContent = `Tracker: test-click | localClicks=${localClicks}`;
      renderDiag();
    });

    roleEl.addEventListener("change", syncRolePanels);
    connectBtn.addEventListener("click", connect);
    syncRolePanels();
  </script>
</body>
</html>