# Blue Sky Circuit

**Play live:** https://mike10010100.github.io/bluesky-circuit/  
**Stateless ATProto Referee:** https://circuit-ref.mike10010100.com

A 100% browser-based 1990s flat-shaded low-poly Sega-style arcade racer powered by Three.js, custom GLSL shaders, Web Audio motorsport synthesis, WebXR VR, PS5 DualSense haptics, **sovereign ATProto (Bluesky)** global leaderboards & ghost storage, **cryptographic 120 Hz Speedrun Proof Cams**, and **zero-server live P2P WebRTC multiplayer**.

## v1.0.0 Features

- **48 Circuits across 8 Regional Cups & 4 Real Surfaces** — Coastal, Alpine, Neo-Tokyo, Old Europe, Americana, Outback & Dunes, Frost & Borealis (Aurora + falling snow), and Arcade Fantasy. Race on **Asphalt**, **Gravel · Dirt**, **Snow · Ice**, and **Mixed Rally** stages with custom GLSL road shaders, dust/snow spray, and surface-aware tire physics.
- **20 Sculpted Chassis / 75 Machines across 100cc–300cc Tiers** — Wide speed & handling spread from `100CC` Clubsport & Raid 4x4 (~225 km/h) up to `300CC` Formula & Prototype-X (~353 km/h). Rally & 4x4 builds genuinely beat low-slung aero cars on Gravel & Snow-Ice!
- **120 Hz Bit-Exact Weighty Arcade Physics (`SIM_VERSION 0.5.0`)** — Pure IEEE-754 cross-browser math (`detMath`), 2D tire slip-curve dynamics, power-drift exit boosts, slipstream drafting, emergent rigid-body PIT maneuvers, and 6 distinct AI driver personalities.
- **Sovereign ATProto Global & Following Leaderboards** — Zero-custody Bluesky OAuth 2.1 + DPoP sign-in, lap records & ghosts stored in your own PDS (`com.mike10010100.blueskycircuit.lap`), live Bluesky Relay + Jetstream discovery with 10k-player overload guards, `#ghost=at://...` & `BSC1:` 20 Hz Catmull-Rom ghost racing, and 1-click Bluesky challenge posts.
- **Cryptographic Anti-Cheat, Speedrun Proof Cam & `LIVE ★` Edge Referee** — Every solo Time Attack lap generates a 120 Hz `BSC2:` input proof & rolling FIPS 180-4 SHA-256 execution chain verified in a standalone Web Worker (`SIM ✓`), watchable live in 3D with a virtual 120 Hz controller overlay (`WATCH`), anchored to daily League of Entropy `drand` randomness beacons, and optionally wall-clock attested by the stateless Cloudflare Referee Worker (`LIVE ★` Ed25519 `BSCS1:` stamps, zero database, zero user custody).
- **Zero-Server Live P2P WebRTC Multiplayer (2–8P)** — Instant 1-click ATProto PDS + Jetstream signaling (`#race=at://...`) plus zero-login `BSCR1:`/`BSCA1:` direct invite codes, 20 Hz binary telemetry, solid full-contact bumping + `GHOST (NO CONTACT)` mode, floating 3D Bluesky avatar nameplates, and AI disconnect handoff.
- **Desktop, Mobile Touch PWA, DualSense & VR** — Installable landscape PWA with multi-touch analog steering, Retro '94 CRT shader toggle, Chase/Hood/Cockpit/WebXR VR cameras, and fine-grained PS5 DualSense haptics.

## Local Development

```bash
npm install
npm run dev
```

For local ATProto OAuth 2.1 loopback testing, open `http://127.0.0.1:5173/`.

## Verification Suites

```bash
npm run build           # TypeScript check + production static build
npm run verify:sim      # Headless 120 Hz physics, surfaces, CC tiers, PIT, ghosts, championship & 4P split-screen
npm run verify:referee  # Bit-exact detMath, drand Daily, 120 Hz TAS forensics, Cloudflare Referee & telemetry checks
npm run verify:atproto  # Pure client-side ATProto Relay/PDS/Jetstream, BSC2 crypto replay & 10k-player guards
npm run verify:p2p      # Solid P2P bumping + live 2-browser Chromium WebRTC E2E (ATProto Jetstream + direct codes)
npm run verify:browser  # Full live Chromium E2E UI, Garage/Track Pickers, Proof Cam, PWA & rendering suite
npm run verify:fleet    # All 48 tracks x 24-car races + 20 chassis + DualSense haptic curves
```
