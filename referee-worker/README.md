# Blue Sky Circuit · Stateless ATProto Referee Worker

Optional free-tier **Cloudflare Worker** that defeats slow-motion TAS and faster-than-realtime bots by pairing:
1. **Stateless HMAC-SHA256 Session Nonces** (`POST /v1/session/start`) bound directly into the player's `BSC2:` SHA-256 `ExecutionChainHasher` (`anchor = "referee:<nonce>"`)
2. **Real-Time Wall-Clock Pacing Verification** (`elapsedMs` vs `simMs + 3.2s countdown`)
3. **Bit-Exact 120 Hz Deterministic Re-Simulation** using the exact shared `src/sim/` physics engine
4. **Publicly Verifiable Ed25519 Attestation Stamps (`BSCS1:...`)** verified by every browser via `GET /.well-known/referee-pubkey.json`

Zero database, zero user custody — players still store their own lap records on their own Bluesky PDS!

## Deploy to Cloudflare Workers (Free Tier)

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

Then paste your deployed `https://bluesky-circuit-referee.<account>.workers.dev` URL into **Blue Sky Circuit → Settings → Referee Worker URL** (or set it as the default in `src/storage/settings.ts`).
