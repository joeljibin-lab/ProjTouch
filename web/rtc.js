const DEFAULT_ICE = [{ urls: "stun:stun.l.google.com:19302" }];

export class ProjTouchRTC {
  constructor({ role, onMessage, onStateChange }) {
    this.role = role; // "sender" | "tablet"
    this.onMessage = onMessage;
    this.onStateChange = onStateChange;

    this.pc = null;
    this.channel = null;
    this.sendSignal = null;
    this.pendingIce = [];
    this.makingOffer = false;
  }

  attachSignaling(sendSignalFn) {
    this.sendSignal = sendSignalFn;
  }

  ensurePeerConnection() {
    if (this.pc) return this.pc;

    const pc = new RTCPeerConnection({ iceServers: DEFAULT_ICE });
    this.pc = pc;

    pc.onicecandidate = (ev) => {
      if (ev.candidate && this.sendSignal) {
        this.sendSignal({ type: "ice", candidate: ev.candidate });
      }
    };

    pc.onconnectionstatechange = () => {
      this.onStateChange?.(`rtc:${pc.connectionState}`);
    };

    if (this.role === "sender") {
      const ch = pc.createDataChannel("projtouch", {
        ordered: false,
        maxRetransmits: 0,
      });
      this.bindChannel(ch);
    } else {
      pc.ondatachannel = (ev) => this.bindChannel(ev.channel);
    }

    return pc;
  }

  bindChannel(ch) {
    this.channel = ch;
    ch.onopen = () => this.onStateChange?.("datachannel:open");
    ch.onclose = () => this.onStateChange?.("datachannel:closed");
    ch.onmessage = (ev) => {
      try {
        this.onMessage?.(JSON.parse(ev.data));
      } catch {
        // ignore malformed frame
      }
    };
  }

  async startOffer() {
    const pc = this.ensurePeerConnection();
    this.makingOffer = true;
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.sendSignal?.({ type: "sdp", sdp: pc.localDescription });
    } finally {
      this.makingOffer = false;
    }
  }

  async handleSignal(msg) {
    if (!msg || typeof msg !== "object") return;
    const pc = this.ensurePeerConnection();

    if (msg.type === "peer-joined" && this.role === "sender") {
      await this.startOffer();
      return;
    }

    if (msg.type === "sdp" && msg.sdp) {
      const desc = msg.sdp;
      const offerCollision =
        desc.type === "offer" &&
        (this.makingOffer || pc.signalingState !== "stable");

      if (offerCollision) {
        if (this.role === "tablet") return; // sender wins tie-break
        await pc.setLocalDescription({ type: "rollback" });
      }

      await pc.setRemoteDescription(desc);
      if (desc.type === "offer") {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.sendSignal?.({ type: "sdp", sdp: pc.localDescription });
      }
      await this.flushIce();
      return;
    }

    if (msg.type === "ice" && msg.candidate) {
      if (pc.remoteDescription) {
        await pc.addIceCandidate(msg.candidate);
      } else {
        this.pendingIce.push(msg.candidate);
      }
    }
  }

  async flushIce() {
    if (!this.pc?.remoteDescription) return;
    while (this.pendingIce.length) {
      const c = this.pendingIce.shift();
      await this.pc.addIceCandidate(c);
    }
  }

  sendPointer(payload) {
    if (this.channel?.readyState === "open") {
      this.channel.send(JSON.stringify(payload));
    }
  }

  close() {
    this.channel?.close();
    this.pc?.close();
    this.channel = null;
    this.pc = null;
    this.pendingIce = [];
  }
}