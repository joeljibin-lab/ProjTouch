# ProjTouch — Remote Pointer & Control System for Android Tablets and PC

ProjTouch is an open-source remote input passion project I created to explore a practical question:

**Could a phone browser act as a privacy-first, low-friction remote controller for an Android tablet or Windows PC—combining client-side hand tracking, an analog joystick, and Bluetooth gamepad input?**

The result is an experimental multi-client prototype pairing a web controller (`web/index.html`) with a WebSocket signaling relay, WebRTC data-channel support, an Android `AccessibilityService` companion app, and a Windows/Python companion option.

> Project context: I created the concept, requirements, feature direction, testing process, and iterative design of this project. I used AI coding assistants extensively to help implement, refactor, and debug the web and Android/Kotlin code. I do not represent the entire codebase as being handwritten by me. This project represents my experience using engineering problem-solving, experimentation, testing, and AI-assisted development to turn an idea into a working prototype.

---

## What It Does

ProjTouch lets a phone send pointer coordinates, clicks, and scroll steps to a tablet or desktop companion, supporting:

- **Rear Camera Mode:** Local browser-based hand tracking for aiming, clicking, and scrolling without uploading video.
- **Joystick Mode:** On-screen analog stick with a **▲ / ▼** scroll stack and a single-tap **CLICK** circle.
- **Bluetooth Gamepad Support:** Web Gamepad API polling for generic Bluetooth controllers (press a button once after pairing to activate).
- **Optional Settings:** Toggleable **Haptic pulse** (checked by default) and **Precision speed** (unchecked by default).
- **Companion Pairing:** Room-code pairing over a signaling relay (`wss://projtouch.onrender.com` by default, with self-hosting support).
- **Android Companion Flow:** Deep-link pairing (`projtouch://pair?code=...`), home-screen redirect, AccessibilityService input injection, and a manual **Reconnect** button.
- **On-Demand Wake:** Sends a `wake` signal when connecting from the browser rather than running constant background keep-alive pings.

---

## Current Testing Environment

The current prototype was developed and tested primarily with mobile browsers on Android as the sender and an Android tablet as the target.

For more consistent input during testing:

- Serve or open `web/index.html` over HTTPS (or `localhost`) so rear-camera permissions work reliably.
- Use a 6-character room code and select **Phone (Sender)** on the controller device and **Tablet (Display)** on the receiving device.
- Pair generic Bluetooth controllers in OS settings first, then tap any button once in the browser so `navigator.getGamepads()` registers it.

This version should be treated as an **experimental prototype**, not a finished commercial remote-desktop suite.

---

## How It Works

At a high level, control messages move through this pipeline:

```text
Phone Browser (Camera Tracker / Joystick / Bluetooth Gamepad)
        ↓  JSON pointer state (x, y, gesture, clickEvent, scrollDeltaY)
Signaling Relay (default: wss://projtouch.onrender.com)  [WebRTC data channel when open]
        ↓
Android Tablet Companion (MainActivity + AccessibilityService) / Windows Script
