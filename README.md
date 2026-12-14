# Samsung TV Cloud & Local Remote (Cloudflare Workers + Python + PWA)

A hybrid cloud-and-LAN remote control system for Samsung Smart TVs combining an always-on **Cloudflare Worker** (`worker.js` with KV storage, SmartThings OAuth2, and scheduled 12-hour token refresh), a **Python Flask + Playwright** token-refresher/PWA server (`samsung_tv_server.py`), and a mobile **Progressive Web App (PWA)** interface.

## Architecture

- **Cloudflare Worker (`worker.js`, `wrangler.toml.example`)**: Runs 24/7 at the edge, stores OAuth/SmartThings tokens in Cloudflare KV (`TV_KV`), refreshes tokens automatically via cron triggers (`0 */12 * * *`), and proxies SmartThings REST API commands with CORS headers so your phone can control the TV from anywhere (power, input sources, apps, volume, channels).
- **Direct Local WebSocket Control**: When on the same Wi-Fi network, the PWA sends low-latency navigation commands (D-pad, OK, Back, Home, Settings, keypad) directly to the TV's local WebSocket (`wss://<TV_IP>:8002`) without needing a PC online.
- **Python Helper Server (`samsung_tv_server.py`)**: Lightweight Flask + Playwright helper for initial PWA installation and automated token synchronization via environment variables.

## Quick Start

1. Copy `wrangler.toml.example` to `wrangler.toml`, create a Cloudflare KV namespace (`wrangler kv namespace create TV_KV`), and set your SmartThings OAuth credentials (`OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET`, `OAUTH_REDIRECT_URI`).
2. Deploy the Worker with Wrangler (`wrangler deploy`).
3. Copy `.env.example` to `.env`, set `SAMSUNG_EMAIL`, `SAMSUNG_PASSWORD`, `TV_IP`, and `WORKER_URL`, then run:
   ```bash
   pip install flask playwright
   python samsung_tv_server.py
   ```

## License

Licensed under the **PolyForm Noncommercial License 1.0.0** (see [`LICENSE`](LICENSE)).
Required Notice: `Copyright (c) 2026 Bishoy Mikhail (https://github.com/Bish-Mikh/samsung-tv-cloud-remote)`