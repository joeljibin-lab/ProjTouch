const DEFAULT_ICE = [
  { urls: "stun:stun.l.google.com:19302" },
  // Optional TURN entry for cross-NAT P2P:
  // {
  //   urls: ["turn:YOUR_TURN_HOST:3478", "turns:YOUR_TURN_HOST:5349"],
  //   username: "YOUR_USERNAME",
  //   credential: "YOUR_PASSWORD",
  // },
];

export class ProjTouchRTC {
  constructor({ role, onMessage, onStateChange, onLog, iceServers = DEFAULT_ICE }) {
    this.role = role; // "sender" | "tablet"
    this.onMessage = onMessage;
    this.onStateChange = onStateChange;
    this.onLog = onLog ?? (() => {});
    this.iceServers = iceServers;

    this.pc = null;
    this.channel = null;
    this.sendSignal = null;
    this.pendingIce = [];
    this.makingOffer = false;
    this.offerSent = false;
  }

  attachSignaling(sendSignalFn) {
    this.sendSignal = sendSignalFn;
  }

  isChannelOpen() {
    return this.channel?.readyState === "open";
  }

  ensurePeerConnection() {
    if (this.pc) return this.pc;

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    this.pc = pc;

    pc.onicecandidate = (ev) => {
      if (ev.candidate && this.sendSignal) {
        this.sendSignal({ type: "ice", candidate: ev.candidate });
      }
    };

    pc.onconnectionstatechange = () => {
      this.onLog(`pc:${pc.connectionState}`);
      this.onStateChange?.(`rtc:${pc.connectionState}`);
    };

    if (this.role === "sender") {
      const ch = pc.createDataChannel("projtouch", {
        ordered: false,
        maxRetransmits: 0,
      });
      this.bindChannel(ch);
    } else {
      pc.ondatachannel = (ev) => {
        this.bindChannel(ev.channel);
      };
    }

    return pc;
  }

  bindChannel(ch) {
    this.channel = ch;
    ch.onopen = () => {
      this.onLog("dc:open");
      this.onStateChange?.("datachannel:open");
    };
    ch.onclose = () => {
      this.onLog("dc:closed");
      this.onStateChange?.("datachannel:closed");
    };
    ch.onerror = () => {
      this.onLog("dc:error");
    };
    ch.onmessage = (ev) => {
      try {
        this.onMessage?.(JSON.parse(ev.data));
      } catch {
        // Ignore malformed payloads
      }
    };
  }

  async startOffer() {
    if (this.role !== "sender" || this.makingOffer || this.offerSent) return;
    const pc = this.ensurePeerConnection();
    if (pc.signalingState !== "stable") return;

    this.makingOffer = true;
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.offerSent = true;
      this.onLog("tx:offer");
      this.sendSignal?.({ type: "sdp", sdp: pc.localDescription });
    } catch (err) {
      this.onLog(`offer-err:${err.message}`);
    } finally {
      this.makingOffer = false;
    }
  }

  async handleSignal(msg) {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "peer-ready" || msg.type === "peer-joined") {
      if (this.role === "sender") {
        await this.startOffer();
      }
      return;
    }

    const pc = this.ensurePeerConnection();

    if (msg.type === "sdp" && msg.sdp) {
      const desc = msg.sdp;
      const collision =
        desc.type === "offer" &&
        (this.makingOffer || pc.signalingState !== "stable");

      if (collision) {
        if (this.role === "tablet") return;
        await pc.setLocalDescription({ type: "rollback" });
      }

      try {
        await pc.setRemoteDescription(desc);
        if (desc.type === "offer") {
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          this.onLog("tx:answer");
          this.sendSignal?.({ type: "sdp", sdp: pc.localDescription });
        }
        await this.flushIce();
      } catch (err) {
        this.onLog(`sdp-err:${err.message}`);
      }
      return;
    }

    if (msg.type === "ice" && msg.candidate) {
      try {
        if (pc.remoteDescription) {
          await pc.addIceCandidate(msg.candidate);
        } else {
          this.pendingIce.push(msg.candidate);
        }
      } catch (err) {
        this.onLog(`ice-err:${err.message}`);
      }
    }
  }

  async flushIce() {
    if (!this.pc?.remoteDescription) return;
    while (this.pendingIce.length) {
      const cand = this.pendingIce.shift();
      await this.pc.addIceCandidate(cand);
    }
  }

  sendPointer(payload) {
    if (!this.isChannelOpen()) return false;
    this.channel.send(JSON.stringify(payload));
    return true;
  }

  close() {
    this.channel?.close();
    this.pc?.close();
    this.channel = null;
    this.pc = null;
    this.pendingIce = [];
    this.makingOffer = false;
    this.offerSent = false;
  }
}