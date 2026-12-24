# Blue Sky Circuit

**Play live:** https://mike10010100.github.io/bluesky-circuit/

A 100% browser-based, zero-server 1990s flat-shaded low-poly Sega-style arcade racing game powered by Three.js, custom GLSL shaders, Web Audio synthesis, WebXR VR, PS5 DualSense haptics, **ATProto (Bluesky)** sovereign global leaderboards & ghost storage, and **live P2P WebRTC multiplayer**.

## Features

- **48 Circuits across 8 Regional Cups** — Coastal, Alpine, Neo-Tokyo, Europe, Americana, Outback, Frost & Borealis (with Aurora shader & snow), and Arcade Fantasy.
- **20 Sculpted Low-Poly Chassis / 75 Machines** — Open-wheelers, prototypes, supercars, JDM tuners, rally cars, muscle cars, raid trucks, classic GP racers, and more.
- **120 Hz Weighty Arcade Physics** — 2D tire slip-curve dynamics, power-drift boost, slipstream drafting, emergent rigid-body PIT maneuvers, and 6 distinct AI driver personalities.
- **Retro '94 CRT Toggle & 4 Cameras** — Crisp flat-shaded polygons by default + toggleable CRT shader, Chase Far/Close, Hood, Cockpit (with live dashboard), and WebXR VR Cockpit.
- **Fine-Grained Gamepad & PS5 DualSense Haptics** — Speed-phased curb thumps, tire-scrub vibration, shift kicks, jump landings, drift purr, and collision punches.
- **100% Pure Client-Side ATProto Global Leaderboards & Ghosts** — Zero-custody Bluesky OAuth 2.1 + DPoP, sovereign PDS lap records (`com.mike10010100.blueskycircuit.lap`), Bluesky Relay + Jetstream live discovery, `#ghost=at://...` & `BSC1:` shareable 20 Hz Catmull-Rom ghosts, and 1-click Bluesky challenge posts.
- **100% Pure Client-Side Live P2P WebRTC Multiplayer (2–8P)** — Zero-server ATProto PDS + Jetstream signaling (`#race=at://...`) plus zero-login `BSCR1:`/`BSCA1:` direct invite codes, 20 Hz 48-byte binary telemetry, Cubic Hermite interpolation, floating 3D `@handle` nameplates, and optional AI pack fill.

## Local Development

```bash
npm install
npm run dev
```

For local ATProto OAuth 2.1 loopback testing, open `http://127.0.0.1:5173/`.

## Verification Suites

```bash
npm run build           # TypeScript check + production static build
npm run verify:sim      # Headless 120 Hz physics, PIT, ghost codec, championship & split-screen checks
npm run verify:fleet    # All 48 tracks x 24-car races + 20 chassis + DualSense haptic curves
npm run verify:atproto  # Pure client-side ATProto Relay/PDS/Jetstream & 10k-player overload guards
npm run verify:p2p      # Live 2-browser Chromium WebRTC P2P E2E (ATProto Jetstream + zero-login codes)
npm run verify:browser  # Full live Chromium E2E UI & rendering suite
```
