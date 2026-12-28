# Blue Sky Circuit

**Play live:** https://circuit.mike10010100.com/  
**Stateless ATProto Referee:** https://circuit-ref.mike10010100.com

A 100% browser-based 1990s flat-shaded low-poly Sega-style arcade racer powered by Three.js, custom GLSL shaders, Web Audio motorsport synthesis, WebXR VR, PS5 DualSense adaptive triggers & haptics, **Track Forge Studio**, **sovereign ATProto (Bluesky)** global leaderboards, ghosts & community tracks, **cryptographic 120 Hz Speedrun Proof Cams**, and **zero-server live P2P WebRTC multiplayer**.

## Features

- **54 Built-In Circuits Across 8 Regional Cups + ⚡ Hyper Stunt Cup** — Coastal, Alpine, Neo-Tokyo, Old Europe, Americana, Outback & Dunes, Frost & Borealis (Aurora + snow), Arcade Fantasy, plus 6 dedicated Hyper Stunt Cup tracks featuring **360° vertical loops**, **chasm ramp leaps**, **timed drawbridges**, **split routes**, **underwater/neon glass tunnels**, **boost pads**, and **smash gates**. Race across **Asphalt**, **Gravel · Dirt**, **Snow · Ice**, and **Mixed Rally** surfaces.
- **🛠️ Track Forge Studio & Bluesky PDS Community Track Hub** — Interactive blueprint track sculptor with live elevation, banking, 1-click 360° loop splicing, click-to-place stunt toys, instant 3D test drive, zero-login `#track=BSCT1:...` share links, and 1-click sovereign PDS publishing (`com.mike10010100.blueskycircuit.track`) with Relay community discovery.
- **12 Curated Flagship Machines × Race-Wide `100CC`–`300CC` Classes** — Balanced across Aero/Formula, GT/Supercar, Muscle/Stock, Rally/4x4, and Kei classes so any car can compete in `100CC` Cruise through `300CC` Hyper races while keeping distinct handling, drift, and offroad synergies.
- **120 Hz Bit-Exact Weighty Arcade Physics (`SIM_VERSION 0.6.0`)** — Pure IEEE-754 cross-browser math (`detMath`), 2D tire slip-curve dynamics, power-drift exit boosts, slipstream drafting, emergent rigid-body PIT maneuvers, and 6 distinct AI driver personalities.
- **Sovereign ATProto Global & Following Leaderboards** — Zero-custody Bluesky OAuth 2.1 + DPoP sign-in, lap records & 20 Hz Catmull-Rom ghosts stored in your own PDS (`com.mike10010100.blueskycircuit.lap`), live Bluesky Relay + Jetstream discovery with 10k-player overload guards, `#ghost=at://...` & `BSC1:` ghost racing, and 1-click Bluesky challenge posts.
- **Cryptographic Anti-Cheat, Speedrun Proof Cam & `LIVE ★` Edge Referee** — Every solo Time Attack lap records a 120 Hz `BSC2:` input proof & rolling FIPS 180-4 SHA-256 execution chain verified in a standalone Web Worker (`SIM ✓`), watchable live in 3D with a 120 Hz virtual controller overlay (`WATCH`), anchored to daily League of Entropy `drand` beacons, and optionally wall-clock attested by the stateless Cloudflare Referee Worker (`LIVE ★` Ed25519 `BSCS1:` stamps, zero database, zero user custody).
- **Zero-Server Live P2P WebRTC Multiplayer (2–8P, powered by [`@mike10010100/skymatch`](https://github.com/mike10010100/skymatch))** — Decentralized ATProto **Public Server Browser** (`com.mike10010100.skymatch.lobby` & `.signal` with follows-first ranking, Bluesky blocklist filtering, and 30s heartbeats), **1-click Leaderless Quick Play** (3s deterministic DID auto-merge), host visibility gates (`public` / `followers` / `mutuals` / `unlisted`), 1-click `#match=at://...` invite links + zero-login `SKM1:`/`SKMA1:` direct codes, adaptive-jitter 20 Hz binary telemetry, solid full-contact bumping + `GHOST (NO CONTACT)` mode, custom Track Forge P2P track sync, floating 3D Bluesky avatar nameplates, and AI disconnect handoff.
- **Full Controller Navigation, Accessibility Remapping, Mobile PWA, DualSense & VR** — Installable offline-capable PWA with multi-touch analog steering, full gamepad UI navigation (including PS5 Touchpad pause/unpause), full keyboard/gamepad remapping & one-handed accessibility presets, WebHID PS5 DualSense adaptive trigger resistance + haptics lab, Retro '94 CRT shader toggle, and Chase/Hood/Cockpit/WebXR VR cameras.

## Local Development

```bash
npm install
npm run dev
```

For local ATProto OAuth 2.1 loopback testing, open `http://127.0.0.1:5173/`.

## Quality Gates & Verification Suites

```bash
npm run check           # Full static gate: tsc (app + worker), worker ESM bundle check, oxlint --type-aware, Biome cognitive complexity ratchet, jscpd duplication, Prettier, knip, Vitest, Vite build & cold-load bundle budget
npm run test:coverage   # 157+ Vitest unit tests + tiered V8 coverage ratchet (96%+ core pure logic)
npm run audit:check     # npm audit dependency check
npm run verify:sim      # Headless 120 Hz bit-exact determinism (0.6.0 SHA-256), surfaces, CC classes, PIT, stunts, ghosts & 4P split-screen
npm run verify:forge    # Track Forge templates, BSCT1 codec, 120 Hz custom-track proofs & ATProto community discovery
npm run verify:referee  # Bit-exact detMath, drand Daily, 120 Hz TAS forensics, Cloudflare Referee & telemetry checks
npm run verify:atproto  # Pure client-side ATProto Relay/PDS/Jetstream, BSC2 crypto replay & 10k-player overload guards
npm run verify:p2p      # Solid P2P bumping + live 2-browser Chromium WebRTC E2E (ATProto Jetstream + direct codes)
npm run verify:mobile   # Exhaustive 5-viewport mobile touch, layout & zero-clipping Chromium audit
npm run verify:browser  # Full live Chromium E2E UI, Garage/Track Pickers, Proof Cam, PWA & rendering suite
npm run verify:fleet    # Full track fleet x 24-car races + chassis + DualSense haptic curves
```
