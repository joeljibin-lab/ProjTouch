# ProjTouch — Remote Pointer & Control System for Android Tablets

ProjTouch is an open-source remote input passion project created to explore a practical question:

**Could a phone browser act as a simple, browser-based remote controller for an Android tablet, combining client-side hand tracking, an analog joystick, and Bluetooth gamepad input?**

The result is an experimental prototype pairing a web controller (`web/index.html`) with a WebSocket signaling relay, WebRTC data-channel support, and an Android `AccessibilityService` companion app. A Windows companion app has not been built yet and remains only a possible future endeavor.

> Project context: I created the concept, requirements, feature direction, testing process, and iterative design of this project. AI coding assistants were used heavily to write and debug the implementation across `web/index.html`, the Android/Kotlin companion, and the wiring/polling logic, so I do not claim the codebase is handwritten from scratch. At the same time, the core product decisions came from my own input.

---

## The Story Behind ProjTouch

The name **ProjTouch** comes from a straightforward idea: turning a projector setup into something that feels like a touchscreen, using a phone as the bridge.

- **Where it started:** The original goal was to point a phone's rear camera at a projected image so hand and finger positions could act like touch input on a big display without buying commercial interactive hardware.
- **How testing shaped it:** Early experiments leaned on local browser-based pairing, WebRTC/WebSocket transport, and an Android tablet as a practical stand-in target during development.
- **What it actually became:** Framing, lighting, and gesture edge cases pushed the project from "projected-screen touch" into a multi-mode remote input prototype, keeping local camera hand tracking alongside a deterministic joystick fallback, Bluetooth gamepad support, and an Android `AccessibilityService` companion.

---

## What It Does

ProjTouch lets a phone send pointer coordinates, clicks, and scroll steps to an Android tablet companion, supporting:

- **Rear Camera Mode (`tracker.js` + `web/index.html`):** Local browser-based hand tracking for aiming, clicking, and scrolling without uploading video.
- **Joystick Mode:** On-screen analog stick with a **▲ / ▼** scroll stack and a single-tap **CLICK** circle (no drag-lock hold mode).
- **Bluetooth Gamepad Support:** Web Gamepad API detection (`gamepadconnected` / `gamepaddisconnected`) and `navigator.getGamepads()` polling for generic Bluetooth controllers.
- **Optional Settings Panel:**
  - **Haptic pulse:** Checked by default.
  - **Precision speed:** Unchecked by default (switches between normal and slower/finer cursor movement).
- **Companion Pairing:** 6-character room codes over a WebSocket signaling relay (`wss://projtouch.onrender.com` by default), with WebRTC data-channel support via `rtc.js` and signaling fallback.
- **Android Companion Flow:** Deep-link pairing (`projtouch://pair?code=...`), home-screen redirect, `AccessibilityService` cursor/tap/scroll injection, and a manual **Reconnect** button.
- **On-Demand Wake:** Sends a `wake` signal when connecting from the browser rather than running constant background keep-alive pings.

---

### 🚀 Try the Companion App (Pre-Built APK)

Skip the setup! If you want to test the Android companion app right away without cloning the source code or building the Gradle project in Android Studio yourself, you can grab the ready-to-install build from GitHub Releases:

- 👉 **[Download the Pre-Built ProjTouch Companion APK](https://github.com/joeljibin-lab/ProjTouch/releases/tag/v1.0.0)** 
- 📦 **File Size:** 7.16 MB.
- 📱 **Quick Install:** Download the APK to your Android tablet, allow sideloading when prompted by your browser, enable **ProjTouch Accessibility Service** in Android Settings, and pair using your room code or `projtouch://` link.
  
---
## Authorship & AI Usage Breakdown

- **My Input (Direction, Constraints & Verification):** Project concept, UI/control layout choices, dropping drag lock, default toggle states (only Haptic pulse checked), generic Bluetooth controller testing expectations, on-demand wake preference, self-hosting/privacy requirements, and manual testing.
- **AI Assistance:** AI coding assistants.

---

## Current Testing Environment

The current prototype was developed and tested primarily with mobile browsers on Android as the sender and an Android tablet as the target.

For more consistent input during testing:

- Serve or open `web/index.html` over HTTPS (or `localhost`) so rear-camera permissions work reliably.
- Use a 6-character room code and select **Phone (Sender)** on the controller device and **Tablet (Display)** on the receiving device.
- Pair generic Bluetooth controllers in OS settings first, then tap any button once in the browser so `navigator.getGamepads()` registers it.
- Open **Controls & Bluetooth gamepad settings** to confirm gamepad detection, toggle haptics/precision speed, and check raw axis/button readouts.

This version should be treated as an **experimental prototype**, not a finished commercial remote-desktop suite.

---

## How It Works

At a high level, control messages move through this pipeline:

```text
Phone Browser (Camera Tracker / Joystick / Bluetooth Gamepad)
        ↓  JSON pointer state (x, y, gesture, clickEvent, scrollDeltaY)
Signaling Relay (default: wss://projtouch.onrender.com)  [WebRTC data channel when open]
        ↓
Android Tablet Companion (MainActivity + AccessibilityService)
```

Tracking runs on-device in the browser; only lightweight control payloads are sent—never camera photos or video streams.

---

## Input Modes & Gesture Reference

### Rear Camera Tracker (`tracker.js`)

The tracker reads live frames from the rear camera locally in the browser, estimates hand landmarks, and converts finger poses into normalized coordinates (`x`, `y`), scroll triggers, and click events:

- **Cursor aiming:** Follows the tracked hand position while keeping a cooldown/lock guard on clicks so the pointer does not jump mid-tap.
- **Scroll gestures:** Uses finger-count cues, such as one index finger pointed up for scroll down and two fingers pointed up for the opposite direction (up).
- **Open / all fingers extended:** Acts as a hold/neutral/reset state (releasing click locks and re-arming gesture detection).
- **Click gestures:** Both a **half-curl** and a **full curl** can register as a single-tap click event (subject to click cooldowns), keeping interaction forgiving without requiring a hold-to-drag lock.

### Joystick Mode (Why It Exists)

Not everyone wants to hold up a phone camera or rely on gesture-based "future tech" in every room, lighting setup, or posture. Joystick mode gives you a predictable fallback right in `web/index.html`:

- **Analog stick:** Drag inside the circular pad (with a deadzone and clamped radius) to steer the cursor smoothly; release to recenter.
- **CLICK circle:** Single-tap button in the center of the control cluster for clean clicks without accidental long-press drag locks.
- **▲ / ▼ buttons:** Dedicated hold-to-scroll buttons above and below the click circle so scrolling never collides with aiming.

---

## Technologies

- HTML, CSS, and ES Modules (`web/index.html`, `tracker.js`, `rtc.js`)
- WebRTC Data Channels & WebSockets
- Web Gamepad API
- Kotlin & Android SDK (`AccessibilityService`, deep links, OkHttp)
- AI-assisted software development

---

## Website Warnings & How to Use Them

The web interface includes explicit notices and collapsible settings—here is what each one means and what to do about it:

1. **Signaling Relay URL (`Connection settings`):**
   - **Warning:** `wss://projtouch.onrender.com` is a shared relay for pairing and forwarding control messages—not a personal account or production SLA. Free-tier relays can have cold starts, idle disconnects, bandwidth caps, and rate limits.
   - **What to do:** Use it only for light testing or demos. For heavier or more reliable sessions, paste your own self-hosted `wss://` relay URL into the **Connection settings** input before clicking **Connect**.
2. **Privacy Notice (`Rear Camera` section):**
   - **Warning:** Hand tracking runs locally in the browser; only `x`, `y`, gesture state, click flags, and scroll deltas are sent—never camera photos or video.
   - **What to do:** Still avoid using ProjTouch on untrusted networks or sensitive screens, since short room codes are for convenience rather than strong authentication.
3. **Gamepad Detection Notice (`Gamepad: Not detected (press a button once)`):**
   - **Warning:** Browsers often keep `navigator.getGamepads()` empty until an input arrives after pairing, and generic controllers may not match standard button indices.
   - **What to do:** Pair the controller in Bluetooth settings, press a button once on the controller, and check the readout inside **Controls & Bluetooth gamepad settings**.

---

## Engineering Challenges and Iterations

### Iteration 1: Projected-Screen Camera Clicking (Re-scoped)

The initial concept aimed to detect clicks directly on a projected display viewed through the phone's rear camera with the phone used mainly as a test target during development (since a physical touchscreen already supports direct finger input). Scaling, framing, and reliable click detection across the projected view proved far trickier than anticipated, leading to broader experimentation with hand-pose and fallback controls.

### Iteration 2: Strict Gesture & Curl Thresholds (Failed)

Early vision logic attempted to separate subtle finger-curl depths into distinct states and enforce strict "click vs. no-click" boundaries. Live testing exposed frequent false negatives (missed clicks when hands were slightly angled or fatigued) and false positives (unintended clicks during normal hand motion).

### Iteration 3: Overloaded Joystick & Drag-Lock Mechanics (Failed)

Combining pointer movement, hold-to-scroll, and long-press drag-lock gestures onto a single control surface caused cursor drift at the moment of release and frequent misfires.

### Current Baseline: Decoupled Controls & Forgiving Triggers

The prototype converged on separating concerns and keeping fallback paths explicit:

- **Gesture handling:** Treat both half-curl and full-curl states as click triggers (with cooldowns), use open/extended fingers to clear locks, and verify 1-finger vs. 2-finger scroll mapping in `tracker.js`.
- **UI ergonomics:** Keep **Joystick mode** with **▲ / ▼** and single-tap **CLICK** as a first-class option, and expose **Gamepad** diagnostics for generic controllers.
- **Connection lifecycle:** Favor on-demand `wake` signaling and manual **Reconnect** over continuous background ping loops.

### Input Collisions & Control Simplicity

Early experiments with overloaded controls—such as hold-and-drag gestures on the joystick or long-press drag locks—created accidental scrolls and drift during clicks.

The current UI separates **aiming** (joystick/camera), **scrolling** (dedicated **▲ / ▼** controls), and **clicking** (single-tap **CLICK**), keeping **Haptic pulse** checked by default and **Precision speed** unchecked by default.

### Generic Bluetooth Controller Quirks

Not all Bluetooth controllers expose standard layout indices cleanly, and browsers often withhold gamepad entries until an initial button press.

The settings panel surfaces a live connection pill and compact axis/button readout so you can verify detection before troubleshooting mappings.

---

## Known Issues & Warnings

- **Background / Idle Disconnects (Not Yet Fixed):** If the phone goes idle, switches apps, or backgrounds the browser—or if the tablet companion loses its socket while away—the connection can drop and will **not** automatically recover via background ping loops. This is intentionally left as-is for now and may be revisited in a future update.
  - **Workaround:** Return to the phone browser and tap **Connect** with the same room code (which sends a `wake` signal if the room path is reachable), or tap **Reconnect** / re-open the `projtouch://` pairing link on the tablet companion.
- **Generic Gamepad Mapping:** Button and axis indices vary across off-brand Bluetooth controllers.
- **Camera Tracking Conditions:** Lighting, framing, and HTTPS requirements affect rear-camera tracking accuracy.
- **High-Privilege Input:** Android `AccessibilityService` can interact with your entire UI; review the source before enabling.

---

## Future Plans

- A Windows companion app is not built yet and remains an optional future idea rather than part of the current release.
- Re-evaluating idle/background disconnect handling if needed in a later iteration.

---

## Project Status

ProjTouch is an ongoing personal learning and engineering project focused on low-overhead remote input, accessibility workflows, and AI-assisted development.

---

## Author

**Joel Jibin**

Applied Mathematics, Engineering, and Physics (AMEP) — Mechanical Engineering  
University of Wisconsin–Madison
