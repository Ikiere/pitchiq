# PitchIQ Real-Time Presence Worker (Cloudflare Free Tier)

Uses a SQLite-backed Durable Object (`PresenceRoom`) with WebSocket Hibernation (`100,000` free requests/day) to count real concurrent users analyzing matches on GitHub Pages.

## Deploy for Free (1 minute)

```bash
cd presence_worker
npx wrangler login
npx wrangler deploy
```

Copy the deployed `https://pitchiq-presence.<your-subdomain>.workers.dev` URL into `PRESENCE_WORKER_URL` at the top of `../static/app.js`, then push to `main` so GitHub Pages redeploys.
