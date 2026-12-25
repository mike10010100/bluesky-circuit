# Blue Sky Circuit · Stateless ATProto Referee Worker

Stateless **Cloudflare Worker** (Free Plan compatible — ~14 KB ESM, ~2–4 ms CPU/request) that defeats slow-motion TAS and faster-than-realtime bots by pairing:
1. **Stateless HMAC-SHA256 Session Nonces** (`POST /v1/session/start`) bound directly into the player's `BSC2:` SHA-256 `ExecutionChainHasher` (`anchor = "referee:<nonce>"`)
2. **Real-Time Wall-Clock Pacing Verification** (`elapsedMs` vs `simMs + 3.2s countdown`)
3. **Bit-Exact SHA-256 Rolling Input-Chain Proof + 120 Hz TAS Input Forensics** on Cloudflare Edge (`POST /v1/session/verify`), paired with full 120 Hz bit-exact `0.4.0` Web Worker physics re-simulation in every player's browser
4. **Publicly Verifiable Ed25519 Attestation Stamps (`BSCS1:...`)** verified trustlessly by any browser via `GET /.well-known/referee-pubkey.json` (`LIVE ★`)

Zero database, zero user custody — players still store their own lap records on their own Bluesky PDS!

## Live Production Endpoint

- **Live Worker:** `https://bluesky-circuit-referee.saas-economics-simulator.workers.dev`
- **Health:** `GET /health`
- **Public Key:** `GET /.well-known/referee-pubkey.json` (`kid: "ref-v1"`, `Ed25519`)

Configured as the default `DEFAULT_REFEREE_URL` in `src/storage/settings.ts` (players can point to their own self-hosted Referee Worker or clear the URL in Settings to run offline).

## Self-Host / Deploy to Cloudflare Workers (`wrangler.jsonc`)

```bash
cd referee-worker
npm install
npm run gen-keys   # generates a persistent Ed25519 JWK

# Set your two Worker secrets once:
npx wrangler secret put REFEREE_HMAC_SECRET
npx wrangler secret put REFEREE_ED25519_PRIVATE_JWK

# Deploy live:
npx wrangler deploy
```
