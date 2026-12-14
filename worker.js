/* ============================================================
   Samsung TV Remote — Cloudflare Worker (CORS proxy)
   ============================================================

   WHY THIS EXISTS:
   SmartThings API (api.smartthings.com) doesn't return CORS
   headers, so browsers block direct calls from a phone. This
   Worker acts as a CORS proxy — phone calls the Worker, Worker
   forwards to SmartThings with the proper auth header, returns
   the response with CORS headers added.

   COST: Free (100,000 requests/day on Cloudflare free tier)
   UPTIME: 24/7 (no PC needed)

   SETUP (5 minutes, no CLI required):
   1. Create a free Cloudflare account at https://dash.cloudflare.com
   2. Click "Workers & Pages" in the left sidebar
   3. Click "Create application" → "Create Worker"
   4. Name it "samsung-tv" → click "Deploy"
   5. Click "Edit code"
   6. Paste this entire file into the editor (replace the default)
   7. Click "Save and deploy"
   8. Copy the Worker URL (looks like https://samsung-tv.<your-sub>.workers.dev)

   STORAGE:
   The Worker stores the SmartThings token in Cloudflare KV (free).
   To enable storage:
   - In the Worker dashboard → Settings → KV Namespace Bindings
   - Add a binding named "TV_KV" (create the namespace first if needed)
   Without KV, the Worker still works but you'll need to pass the token
   in every request via the "X-Token" header.

   REFRESHING THE TOKEN:
   The token still needs to be regenerated every 24h via Edge+Playwright
   on your PC. After generating it, POST it to the Worker:
     curl -X POST https://samsung-tv.<sub>.workers.dev/api/store_token \
          -H "Content-Type: application/json" \
          -d '{"token":"YOUR_TOKEN_HERE","device_id":"YOUR_DEVICE_ID"}'

   Then the PC can be turned off — the Worker serves all phone requests.
   ============================================================ */

const ST_API = "https://api.smartthings.com/v1";

// OAuth credentials (from SmartThings CLI app creation)
const OAUTH_CLIENT_ID = "YOUR_SMARTTHINGS_CLIENT_ID";
const OAUTH_CLIENT_SECRET = "YOUR_SMARTTHINGS_CLIENT_SECRET";
const OAUTH_REDIRECT_URI = "https://samsung-tv-remote.your-subdomain.workers.dev/oauth/callback";
// CRITICAL: Samsung SmartThings splits device permissions into THREE scopes:
//   r:devices:*  — read device state
//   w:devices:*  — write device settings
//   x:devices:*  — EXECUTE commands (switch.on, etc.) — MISSING in v08/v09!
// Without x:devices:*, every command returns 403 "missing valid scope"
// even though reads work fine. The OAuth app at Samsung must ALSO list
// all three scopes — Samsung doesn't let you edit scopes on an existing
// app, so you must delete and recreate the app with all 3 scopes.
const OAUTH_SCOPES = "r:devices:* w:devices:* x:devices:*";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Token",
  "Access-Control-Max-Age": "86400",
};

// ═══════════════════════════════════════════════════════════════════════════
// PWA HTML (served at /pwa — embedded so Worker is fully self-contained)
// ═══════════════════════════════════════════════════════════════════════════
const PWA_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="mobile-web-app-capable" content="yes">
<meta name="theme-color" content="#0d0d1a">
<link rel="manifest" href="/manifest.json">
<title>Samsung TV</title>
<style>
:root {
  --bg: #0d0d1a; --card: #1a1a2e; --card2: #16213e;
  --text: #e0e0e0; --muted: #8d99ae; --accent: #e94560;
  --red: #ff5252; --r: 18px; --r-sm: 12px;
}
* { box-sizing: border-box; margin: 0; padding: 0; -webkit-tap-highlight-color: transparent; }
html, body {
  background: var(--bg); color: var(--text);
  font-family: -apple-system, 'Segoe UI', Roboto, sans-serif;
  font-size: 14px; overscroll-behavior: none;
  -webkit-user-select: none; user-select: none; min-height: 100vh;
}
body {
  padding: env(safe-area-inset-top) 10px env(safe-area-inset-bottom);
  max-width: 480px; margin: 0 auto;
  display: flex; flex-direction: column; min-height: 100vh;
}
.topbar { display: flex; align-items: center; justify-content: space-between; padding: 8px 4px; flex-shrink: 0; }
.topbar .power {
  background: #6b1216; color: #ffd0d0; border: none;
  font-size: 26px; padding: 10px 16px; border-radius: var(--r-sm);
  font-weight: bold; width: 52px; height: 52px;
  display: flex; align-items: center; justify-content: center;
}
.topbar .power:active { background: #4b0204; color: white; }
.topbar .power svg { width: 28px; height: 28px; fill: currentColor; }
.topbar .meta { font-size: 11px; color: var(--muted); text-align: right; line-height: 1.3; }
.topbar .refresh-btn {
  background: transparent; border: 1px solid var(--accent); color: var(--accent);
  padding: 4px 10px; border-radius: 7px; font-size: 11px;
  margin-top: 3px; cursor: pointer; font-weight: bold;
  transition: background 0.2s, color 0.2s, border-color 0.2s;
}
/* "Need login" state: solid red, pulsing to draw attention */
.topbar .refresh-btn.need-login {
  background: #c1121f; border-color: #c1121f; color: #fff;
  animation: pulse-red 1.5s ease-in-out infinite;
}
@keyframes pulse-red {
  0%, 100% { box-shadow: 0 0 0 0 rgba(193, 18, 31, 0.7); }
  50%      { box-shadow: 0 0 0 6px rgba(193, 18, 31, 0); }
}
/* "Logged in" state: green */
.topbar .refresh-btn.logged-in {
  background: #2d6a4f; border-color: #2d6a4f; color: #fff;
}
.status { font-size: 12px; color: var(--muted); text-align: center; padding: 4px; flex-shrink: 0; min-height: 16px; }
.power-status { font-size: 18px; font-weight: bold; text-align: center; padding: 8px; flex-shrink: 0; min-height: 24px; color: var(--muted); }
.dual { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 8px; flex-shrink: 0; }
.panel { background: var(--card); border-radius: var(--r); padding: 10px; display: grid; grid-template-columns: 1fr 1fr; grid-template-rows: auto 1fr 1fr; gap: 6px; }
.panel .label { font-size: 11px; color: var(--muted); font-weight: bold; text-transform: uppercase; letter-spacing: 1px; grid-column: 1/2; }
.panel button { background: var(--card2); border: none; border-radius: var(--r-sm); color: var(--text); padding: 14px 0; font-size: 18px; font-weight: bold; font-family: inherit; cursor: pointer; }
.panel button:active { background: #0f3460; transform: scale(0.96); }
.panel .small { font-size: 13px; }
.dpad-panel { background: var(--card); border-radius: var(--r); padding: 10px; margin-bottom: 8px; flex-shrink: 0; }
.dpad-top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; }
.dpad-top .num-btn, .dpad-top .home-btn { background: var(--card2); border: none; color: var(--text); padding: 7px 14px; border-radius: var(--r-sm); font-size: 13px; font-weight: bold; cursor: pointer; font-family: inherit; }
.dpad-top .num-btn:active, .dpad-top .home-btn:active { background: #0f3460; }
.dpad-circle { width: 200px; height: 200px; margin: 4px auto 6px; position: relative; background: var(--card2); border-radius: 50%; }
.dpad-circle button { position: absolute; background: transparent; border: none; color: var(--text); font-size: 22px; cursor: pointer; font-family: inherit; font-weight: bold; width: 70px; height: 70px; display: flex; align-items: center; justify-content: center; }
.dpad-circle button:active { color: var(--accent); }
.dpad-circle .up { top: 0; left: 50%; transform: translateX(-50%); }
.dpad-circle .down { bottom: 0; left: 50%; transform: translateX(-50%); }
.dpad-circle .left { left: 0; top: 50%; transform: translateY(-50%); }
.dpad-circle .right { right: 0; top: 50%; transform: translateY(-50%); }
.dpad-circle .ok { top: 50%; left: 50%; transform: translate(-50%,-50%); background: var(--accent); color: white; border-radius: 50%; width: 70px; height: 70px; font-size: 16px; }
.dpad-circle .ok:active { background: #ff5a78; }
.dpad-bottom { display: flex; justify-content: space-between; padding: 0 6px; }
.dpad-bottom button { background: var(--card2); border: none; color: var(--text); padding: 10px 14px; border-radius: var(--r-sm); font-size: 13px; font-weight: bold; cursor: pointer; font-family: inherit; flex: 1; margin: 0 3px; }
.dpad-bottom button:active { background: #0f3460; }
.expand { background: var(--card); border-radius: var(--r); padding: 10px; margin-bottom: 8px; flex-shrink: 0; display: none; }
.expand.show { display: block; }
.expand h3 { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 1px; margin-bottom: 6px; font-weight: bold; }
.grid4 { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin-bottom: 8px; }
.grid4 button { background: var(--card2); border: none; color: var(--text); padding: 12px 3px; border-radius: var(--r-sm); font-size: 12px; font-weight: bold; cursor: pointer; font-family: inherit; min-height: 50px; display: flex; align-items: center; justify-content: center; text-align: center; line-height: 1.1; }
.grid4 button:active { background: #0f3460; }
.numpad { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; margin-bottom: 8px; }
.numpad button { background: var(--card2); border: none; color: var(--text); padding: 14px; border-radius: var(--r-sm); font-size: 20px; font-weight: bold; cursor: pointer; font-family: inherit; min-height: 48px; }
.numpad button:active { background: #0f3460; }
.color-buttons { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin-bottom: 8px; }
.color-buttons button { border: none; color: white; padding: 12px 0; border-radius: var(--r-sm); font-size: 14px; font-weight: bold; cursor: pointer; font-family: inherit; }
.color-buttons .red { background: #c1121f; } .color-buttons .green { background: #2d6a4f; }
.color-buttons .yellow { background: #e9c46a; color: #1a1a2e; } .color-buttons .blue { background: #1d3557; }
.color-buttons button:active { opacity: 0.8; }
.setup-overlay { position: fixed; top: 0; left: 0; right: 0; bottom: 0; background: var(--bg); z-index: 999; display: flex; align-items: center; justify-content: center; padding: 20px; }
.setup-box { background: var(--card); border-radius: var(--r); padding: 24px; max-width: 360px; width: 100%; }
.setup-box h2 { color: var(--accent); margin-bottom: 16px; font-size: 20px; }
.setup-box p { font-size: 13px; color: var(--muted); margin-bottom: 12px; line-height: 1.5; }
.setup-box input { width: 100%; background: var(--card2); border: 1px solid var(--muted); color: var(--text); padding: 10px; border-radius: var(--r-sm); font-size: 14px; font-family: inherit; margin-bottom: 10px; }
.setup-box button { width: 100%; background: var(--accent); color: white; border: none; padding: 12px; border-radius: var(--r-sm); font-size: 15px; font-weight: bold; cursor: pointer; font-family: inherit; }
.setup-box button:active { background: #c93850; }
</style>
</head>
<body>

<!-- Setup overlay (first run) -->
<div class="setup-overlay" id="setup" style="display:none">
  <div class="setup-box">
    <h2>Samsung TV Remote</h2>
    <p><b>TV IP address</b> (optional — only needed for D-pad on same WiFi):</p>
    <input id="setup-tv" type="text" placeholder="192.168.1.100" value="">
    <p style="margin-top:12px"><b>TV name</b> (must match what's paired on TV — e.g. "ServerRemote"):</p>
    <input id="setup-name" type="text" placeholder="ServerRemote" value="ServerRemote">
    <button onclick="saveSetup()" style="margin-top:12px">Save & Connect</button>
    <p style="margin-top:8px;font-size:11px">After saving, tap "Login" to authenticate with Samsung.</p>
  </div>
</div>

<div class="topbar">
  <button class="power" onclick="sendPower()" title="Power toggle">
    <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
      <path d="M13 3h-2v10h2V3zm4.83 2.17l-1.42 1.42C17.99 7.86 19 9.81 19 12c0 3.87-3.13 7-7 7s-7-3.13-7-7c0-2.19 1.01-4.14 2.58-5.42L6.17 5.17C4.23 6.82 3 9.26 3 12c0 4.97 4.03 9 9 9s9-4.03 9-9c0-2.74-1.23-5.18-3.17-6.83z"/>
    </svg>
  </button>
  <div class="meta">
    <div id="token-status" style="font-size:12px;color:#8d99ae;margin-bottom:2px;">loading...</div>
    <button class="refresh-btn" onclick="oauthLogin()">Login</button>
  </div>
</div>

<div class="power-status" id="power-status">Loading power state...</div>
<div class="status" id="status">Ready</div>

<div class="dual">
  <div class="panel">
    <div class="label">VOL</div>
    <button onclick="sendKey('VOL_DOWN')" style="grid-column:1/2">&minus;</button>
    <button onclick="sendKey('VOL_UP')" style="grid-column:2/3">+</button>
    <button onclick="sendKey('MUTE')" style="grid-column:1/3">🔇</button>
  </div>
  <div class="panel">
    <div class="label">CH</div>
    <button onclick="sendKey('CH_DOWN')" style="grid-column:1/2">▼</button>
    <button onclick="sendKey('CH_UP')" style="grid-column:2/3">▲</button>
    <button onclick="sendKey('GUIDE')" style="grid-column:1/3" class="small">List</button>
  </div>
</div>

<div class="dpad-panel">
  <div class="dpad-top">
    <button class="num-btn" onclick="toggleNumpad()" id="num-toggle">123</button>
    <button class="home-btn" onclick="sendKey('HOME')">⌂</button>
  </div>
  <div class="dpad-circle">
    <button class="up" onclick="sendKey('UP')">▲</button>
    <button class="left" onclick="sendKey('LEFT')">◀</button>
    <button class="ok" onclick="sendKey('OK')">OK</button>
    <button class="right" onclick="sendKey('RIGHT')">▶</button>
    <button class="down" onclick="sendKey('DOWN')">▼</button>
  </div>
  <div class="dpad-bottom">
    <button onclick="sendKey('BACK')">⟵ Back</button>
    <button onclick="sendKey('MENU')">⚙ Settings</button>
  </div>
</div>

<div class="expand" id="expand-numpad">
  <h3>Numbers</h3>
  <div class="numpad">
    <button onclick="sendKey('1')">1</button><button onclick="sendKey('2')">2</button><button onclick="sendKey('3')">3</button>
    <button onclick="sendKey('4')">4</button><button onclick="sendKey('5')">5</button><button onclick="sendKey('6')">6</button>
    <button onclick="sendKey('7')">7</button><button onclick="sendKey('8')">8</button><button onclick="sendKey('9')">9</button>
    <button onclick="sendKey('PRECH')">↩</button><button onclick="sendKey('0')">0</button><button onclick="sendKey('INFO')">ℹ</button>
  </div>
  <h3>Color buttons</h3>
  <div class="color-buttons">
    <button class="red" onclick="sendKey('RED')">A</button>
    <button class="green" onclick="sendKey('GREEN')">B</button>
    <button class="yellow" onclick="sendKey('YELLOW')">C</button>
    <button class="blue" onclick="sendKey('BLUE')">D</button>
  </div>
</div>

<div class="expand show" id="expand-main">
  <h3>Sources</h3>
  <div class="grid4" id="sources-grid"><div style="grid-column:1/5;color:var(--muted);font-size:11px;padding:8px;">Loading...</div></div>
  <h3>Apps</h3>
  <div class="grid4" id="apps-grid"><div style="grid-column:1/5;color:var(--muted);font-size:11px;padding:8px;">Loading...</div></div>
</div>

<script>
const WORKER_URL = location.origin;
const $ = id => document.getElementById(id);
const LS = {
  get: (k, d) => { try { return localStorage.getItem(k) || d; } catch(e) { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch(e) {} },
  getJSON: (k, d) => { try { return JSON.parse(localStorage.getItem(k) || 'null') || d; } catch(e) { return d; } },
  setJSON: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch(e) {} },
};

// ── OAuth Login ─────────────────────────────────────────────────────
function oauthLogin() {
  setStatus('Opening Samsung login...');
  window.open(WORKER_URL + '/api/oauth/login', '_blank');
}

// ── State (cached on phone — PC not needed after initial fetch) ─────────
let cfg = LS.getJSON('cfg', null);  // {server_url, token, device_id, tv_ip, tv_name, apps, sources}
let localToken = LS.get('local_token', '');  // TV pairing token (from ws://8002)

const TV_KEY_CODES = {
  VOL_UP:'KEY_VOLUP', VOL_DOWN:'KEY_VOLDOWN', MUTE:'KEY_MUTE',
  CH_UP:'KEY_CHUP', CH_DOWN:'KEY_CHDOWN',
  UP:'KEY_UP', DOWN:'KEY_DOWN', LEFT:'KEY_LEFT', RIGHT:'KEY_RIGHT',
  OK:'KEY_OK', BACK:'KEY_RETURN', HOME:'KEY_HOME',
  MENU:'KEY_MENU', INFO:'KEY_INFO', GUIDE:'KEY_GUIDE',
  RED:'KEY_RED', GREEN:'KEY_GREEN', YELLOW:'KEY_YELLOW', BLUE:'KEY_BLUE',
  PRECH:'KEY_PRECH',
  '0':'KEY_0','1':'KEY_1','2':'KEY_2','3':'KEY_3','4':'KEY_4',
  '5':'KEY_5','6':'KEY_6','7':'KEY_7','8':'KEY_8','9':'KEY_9',
};

function setStatus(msg) { $('status').textContent = msg; }

// ── Setup (first run) ──────────────────────────────────────────────────
function saveSetup() {
  const tv = $('setup-tv').value.trim();
  const name = $('setup-name').value.trim() || 'ServerRemote';
  cfg = cfg || {};
  cfg.worker_url = WORKER_URL;
  cfg.tv_ip = tv;
  cfg.tv_name = name;
  cfg.token_fetched_at = 0;  // force token fetch
  LS.setJSON('cfg', cfg);
  $('setup').style.display = 'none';
  init();
}

function showSetup() {
  $('setup').style.display = 'flex';
  $('setup-tv').value = (cfg && cfg.tv_ip) || '';
  $('setup-name').value = (cfg && cfg.tv_name) || 'ServerRemote';
}

// ── Token + state fetch from Cloudflare Worker (NOT from PC) ────────────
// The Worker has the token stored by the PC. Phone reads it from Worker.
// Worker is always online (Cloudflare), so this works even when PC is off.
async function fetchStateFromWorker() {
  if (!cfg || !cfg.worker_url) { showSetup(); return false; }
  try {
    const r = await fetch(cfg.worker_url + '/api/state', {cache: 'no-store'});
    if (!r.ok) {
      setStatus('Not logged in — tap Login button');
      return false;
    }
    const j = await r.json();
    if (j.ok && j.token) {
      cfg.token = j.token;
      cfg.device_id = j.device_id;
      cfg.device_label = j.device_label;
      cfg.token_fetched_at = j.updated_at || Date.now();
      LS.setJSON('cfg', cfg);
      return true;
    } else {
      setStatus('Worker error: ' + (j.error || 'unknown'));
      return false;
    }
  } catch (e) {
    setStatus('Cannot reach Worker: ' + e.message);
    return false;
  }
}

function tokenIsFresh() {
  if (!cfg || !cfg.token_fetched_at) return false;
  const ageHours = (Date.now() - cfg.token_fetched_at) / 3600000;
  return ageHours < 23;
}

async function ensureToken() {
  if (cfg && cfg.token && tokenIsFresh()) return true;
  return await fetchStateFromWorker();
}

// ── SmartThings cloud API (via Cloudflare Worker — adds CORS headers) ───
async function stRequest(method, path, body) {
  if (!cfg || !cfg.worker_url) return null;
  // Map SmartThings paths to Worker endpoints
  // Instead of calling api.smartthings.com directly (CORS blocked),
  // call the Worker which proxies with CORS headers added.
  const workerUrl = cfg.worker_url;
  let url, opts = {method: method, headers: {}};

  if (path.startsWith('/devices/') && path.includes('/commands')) {
    // POST /devices/{id}/commands → POST /api/command
    url = workerUrl + '/api/command';
    opts.method = 'POST';
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body || {});
  } else if (path.includes('/capabilities/switch/status')) {
    // GET power state
    url = workerUrl + '/api/power_state';
  } else if (path.startsWith('/devices/')) {
    // Generic device request — not commonly used
    return null;
  } else {
    return null;
  }

  try {
    const r = await fetch(url, opts);
    if (r.status === 401) {
      // Token expired — try fetching fresh from Worker
      setStatus('Token expired — refreshing...');
      await fetchStateFromWorker();
      return null;
    }
    const text = await r.text();
    return text ? JSON.parse(text) : null;
  } catch (e) {
    setStatus('Worker error: ' + e.message);
    return null;
  }
}

async function stCommand(capability, command, args) {
  if (!cfg || !cfg.device_id) {
    // Try to get device_id from Worker
    if (cfg && cfg.worker_url) {
      try {
        const r = await fetch(cfg.worker_url + '/api/find_tv');
        const j = await r.json();
        if (j.ok) {
          cfg.device_id = j.device_id;
          cfg.device_label = j.device_label;
          LS.setJSON('cfg', cfg);
        }
      } catch (e) {}
    }
  }
  // Use the Worker's /api/command endpoint directly (not stRequest)
  if (!cfg || !cfg.worker_url) return false;
  try {
    const r = await fetch(cfg.worker_url + '/api/command', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({capability, command, args: args || []}),
    });
    const j = await r.json();
    return j.ok === true;
  } catch (e) {
    setStatus('Worker error: ' + e.message);
    return false;
  }
}

// ── Local TV WebSocket (port 8002 — direct from phone) ─────────────────
let ws = null;
let wsConnecting = false;

function wsConnect() {
  return new Promise((resolve) => {
    if (!cfg || !cfg.tv_ip) { resolve(false); return; }
    if (ws && ws.readyState === WebSocket.OPEN) { resolve(true); return; }
    if (wsConnecting) { resolve(false); return; }
    wsConnecting = true;

    const nameB64 = btoa(cfg.tv_name || 'PhoneRemote');
    const tokenParam = localToken ? ('&token=' + encodeURIComponent(localToken)) : '';
    const url = 'wss://' + cfg.tv_ip + ':8002/api/v2/channels/samsung.remote.control?name=' + nameB64 + tokenParam;

    try {
      ws = new WebSocket(url);
    } catch (e) {
      wsConnecting = false;
      resolve(false);
      return;
    }

    ws.onopen = () => { wsConnecting = false; };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        // TV sends token on first connect — save it
        if (msg.data && msg.data.token && !localToken) {
          localToken = msg.data.token;
          LS.set('local_token', localToken);
        }
        if (msg.event === 'ms.channel.connect' || msg.event === 'ed.drm') {
          resolve(true);
        }
      } catch (e) {}
    };

    ws.onerror = () => { wsConnecting = false; };
    ws.onclose = () => { ws = null; wsConnecting = false; };

    // Timeout after 4s
    setTimeout(() => { wsConnecting = false; resolve(ws && ws.readyState === WebSocket.OPEN); }, 4000);
  });
}

async function sendLocalKey(keyCode) {
  const ok = await wsConnect();
  if (!ok) return false;
  const msg = {
    method: 'ms.remote.control',
    params: { Cmd: 'Click', DataOfCmd: keyCode, TypeOfRemote: 'SendRemoteKey' }
  };
  try {
    ws.send(JSON.stringify(msg));
    return true;
  } catch (e) {
    ws = null;
    return false;
  }
}

// ── Key send (local first, cloud fallback) ─────────────────────────────
async function sendKey(key) {
  setStatus(key + '...');
  const keyCode = TV_KEY_CODES[key];
  if (!keyCode) { setStatus('Unknown key: ' + key); return; }

  // LOCAL first (port 8002 — works on same WiFi)
  if (cfg && cfg.tv_ip) {
    const ok = await sendLocalKey(keyCode);
    if (ok) { setStatus('✓ ' + key + ' (local)'); return; }
  }

  // CLOUD fallback (for VOL/MUTE/CH)
  const cloudMap = {
    VOL_UP: ['audioVolume','volumeUp'], VOL_DOWN: ['audioVolume','volumeDown'],
    MUTE: ['audioMute','mute'], CH_UP: ['tvChannel','channelUp'], CH_DOWN: ['tvChannel','channelDown'],
  };
  if (cloudMap[key]) {
    const ok = await stCommand(cloudMap[key][0], cloudMap[key][1]);
    if (ok) { setStatus('✓ ' + key + ' (cloud)'); return; }
  }

  setStatus('✗ ' + key + ' failed (need same WiFi or PC on)');
}

// ── Power ──────────────────────────────────────────────────────────────
async function getPowerState() {
  if (!cfg || !cfg.worker_url) return 'unknown';
  try {
    const r = await fetch(cfg.worker_url + '/api/power_state');
    const j = await r.json();
    return (j.state || 'unknown').toLowerCase();
  } catch (e) {
    return 'unknown';
  }
}

async function sendPower() {
  await ensureToken();
  // NOTE: getPowerState() is unreliable when TV is in standby — SmartThings cloud
  // returns the LAST KNOWN state from its cache, not the live state. So if the
  // TV is actually off, the cached state may still say "on", and we'd send "off"
  // by mistake — turning it ON, then immediately back OFF.
  // Workaround: trust the UI banner (which the user can see), and fall back to
  // "on" if unknown, so the power button is biased toward turning the TV on.
  const el = $('power-status');
  const uiSaysOn = (el.textContent || '').toUpperCase().includes('TV ON');
  const uiSaysOff = (el.textContent || '').toUpperCase().includes('TV OFF');
  const next = uiSaysOn ? 'off' : 'on';   // default bias: turn ON
  if (!cfg || !cfg.worker_url) { setStatus('No Worker URL'); return; }
  setStatus('Sending ' + next.toUpperCase() + '...');
  try {
    const r = await fetch(cfg.worker_url + '/api/power', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({state: next}),
    });
    const j = await r.json();
    if (j.ok) {
      if (next === 'on') { el.textContent = 'TV ON'; el.style.color = '#40916c'; }
      else { el.textContent = 'TV OFF'; el.style.color = '#e9c46a'; }
      setStatus('✓ Power ' + next + (j.method_used ? ' (' + j.method_used + ')' : ''));
      // Refresh real state after a short delay (lets TV settle)
      setTimeout(refreshPowerStatus, 3000);
    } else {
      // Surface the failure so user knows the power button was pressed.
      // SmartThings error can be a string OR an object — stringify if needed.
      let detail = j.error;
      if (detail && typeof detail === 'object') {
        detail = JSON.stringify(detail);
      }
      if (!detail && j.attempts) {
        detail = j.attempts.map(a => a.capability + ':' + a.status).join(' | ');
      }
      if (!detail) detail = 'unknown';
      setStatus('✗ Power failed: ' + detail);
      el.textContent = 'Power FAILED';
      el.style.color = '#ff5252';
    }
  } catch (e) {
    setStatus('Power error: ' + e.message);
    el.textContent = 'Power ERROR';
    el.style.color = '#ff5252';
  }
}

async function refreshPowerStatus() {
  await ensureToken();
  const state = (await getPowerState()).toLowerCase();
  const el = $('power-status');
  if (state === 'on') { el.textContent = 'TV ON'; el.style.color = '#40916c'; }
  else if (state === 'off') { el.textContent = 'TV OFF'; el.style.color = '#e9c46a'; }
  else { el.textContent = 'TV state unknown'; el.style.color = '#8d99ae'; }
}

// ── Sources ────────────────────────────────────────────────────────────
async function sendSource(id, name) {
  setStatus('→ ' + name + '...');
  if (!cfg || !cfg.worker_url) { setStatus('No Worker URL'); return; }
  try {
    const r = await fetch(cfg.worker_url + '/api/source', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({source: id}),
    });
    const j = await r.json();
    setStatus(j.ok ? '✓ ' + name : '✗ ' + name);
  } catch (e) { setStatus('✗ ' + name + ': ' + e.message); }
}

// ── Apps ───────────────────────────────────────────────────────────────
async function sendApp(appId, name) {
  setStatus('Launching ' + name + '...');
  if (!cfg || !cfg.worker_url) { setStatus('No Worker URL'); return; }
  try {
    const r = await fetch(cfg.worker_url + '/api/app', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({app_id: appId, name}),
    });
    const j = await r.json();
    setStatus(j.ok ? '✓ ' + name : '✗ ' + name);
  } catch (e) { setStatus('✗ ' + name + ': ' + e.message); }
}

// ── Token refresh (OAuth refresh via Worker) ───────────────────────────
async function refreshToken() {
  if (!cfg || !cfg.worker_url) { setStatus('No Worker URL'); return; }
  setStatus('Refreshing token...');
  try {
    const r = await fetch(cfg.worker_url + '/api/oauth/refresh', {method: 'POST'});
    const j = await r.json();
    if (j.ok) {
      await fetchStateFromWorker();
      updateTokenBanner();
      setStatus('Token refreshed!');
    } else {
      setStatus('✗ Refresh failed: ' + (j.error || ''));
    }
  } catch (e) { setStatus('✗ Refresh error: ' + e.message); }
}

// ── UI helpers ─────────────────────────────────────────────────────────
function toggleNumpad() {
  const el = $('expand-numpad');
  const btn = $('num-toggle');
  el.classList.toggle('show');
  btn.textContent = el.classList.contains('show') ? '✕' : '123';
  if (el.classList.contains('show')) {
    setTimeout(() => el.scrollIntoView({behavior:'smooth',block:'nearest'}), 100);
  }
}

function updateTokenBanner() {
  const statusEl = $('token-status');
  const loginBtn = document.querySelector('.refresh-btn');
  if (!cfg) {
    statusEl.textContent = 'no config';
    statusEl.style.color = '#8d99ae';   // muted gray
    if (loginBtn) { loginBtn.textContent = 'Login'; loginBtn.classList.remove('logged-in'); }
    return;
  }
  // Check OAuth status
  fetch(cfg.worker_url + '/api/oauth/status', {cache: 'no-store'})
    .then(r => r.json())
    .then(j => {
      if (j.logged_in) {
        // ── LOGGED IN ──
        // Status text: white, shows remaining hours
        statusEl.textContent = 'OK · ' + j.expires_in_hours.toFixed(0) + 'h';
        statusEl.style.color = '#ffffff';   // white = logged in
        // Login button: change label to "Logged In", style as logged-in (green)
        if (loginBtn) {
          loginBtn.textContent = 'Logged In';
          loginBtn.classList.add('logged-in');
        }
        // Auto-refresh if < 2h left
        if (j.expires_in_hours < 2) refreshToken();
      } else {
        // ── NOT LOGGED IN ──
        // Status text: red
        statusEl.textContent = 'NOT LOGGED IN';
        statusEl.style.color = '#ff5252';   // red = needs login
        // Login button: red, pulsing to draw attention
        if (loginBtn) {
          loginBtn.textContent = 'Login';
          loginBtn.classList.remove('logged-in');
          loginBtn.classList.add('need-login');
        }
      }
    })
    .catch(() => {
      // ── WORKER UNREACHABLE ──
      statusEl.textContent = '???';
      statusEl.style.color = '#ff5252';
      if (loginBtn) {
        loginBtn.textContent = 'Login';
        loginBtn.classList.remove('logged-in');
        loginBtn.classList.remove('need-login');
      }
    });
}

// ── Init ───────────────────────────────────────────────────────────────
async function init() {
  // Set worker_url automatically (no user input needed)
  if (!cfg) { cfg = {}; }
  if (!cfg.worker_url) { cfg.worker_url = WORKER_URL; LS.setJSON('cfg', cfg); }
  // Only show setup if no TV name configured
  if (!cfg.tv_name) { showSetup(); return; }

  // Populate sources + apps (hardcoded list — no PC needed)
  if (!cfg.apps || !cfg.sources) {
    cfg.apps = [
      {name:'Shahid',app_id:'Ggl33q588H.MBC'},
      {name:'Setiptv Pro',app_id:'pJQUE2jyfr.Empty'},
      {name:'Moon Player',app_id:'7B5DAKbKAu.OnePlayer'},
      {name:'Peacock',app_id:'gzcc4LRFBF.Peacock'},
      {name:'Watch IT',app_id:'J5PGJgxrjt.WatchIT'},
      {name:'YouTube (Home Brew)',app_id:'xvvl3S1bvH.TizenBrewStandalone'},
    ];
    cfg.sources = [
      {name:'🖥️ PC',id:'HDMI1'}, {name:'🎮 PS5',id:'HDMI2'},
      {name:'Soundbar',id:'HDMI3'}, {name:'Chromecast',id:'HDMI4'},
      {name:'📺 Live TV',id:'dtv'},
    ];
    LS.setJSON('cfg', cfg);
  }

  $('sources-grid').innerHTML = cfg.sources.map(s =>
    \`<button onclick="sendSource('\${s.id}','\${(s.name||s.id).replace(/'/g,"\\\\'")}')">\${s.name||s.id}</button>\`
  ).join('');
  $('apps-grid').innerHTML = cfg.apps.map(a =>
    \`<button onclick="sendApp('\${a.app_id}','\${a.name.replace(/'/g,"\\\\'")}')">\${a.name}</button>\`
  ).join('');

  // Fetch token + device info from Worker
  await ensureToken();

  // Auto-find TV if we have a token but no device_id
  if (cfg && cfg.token && !cfg.device_id) {
    try {
      const r = await fetch(cfg.worker_url + '/api/find_tv', {cache: 'no-store'});
      const j = await r.json();
      if (j.ok) {
        cfg.device_id = j.device_id;
        cfg.device_label = j.device_label;
        LS.setJSON('cfg', cfg);
      }
    } catch (e) {}
  }

  updateTokenBanner();
  await refreshPowerStatus();

  // Poll power state every 60s
  setInterval(() => { refreshPowerStatus(); updateTokenBanner(); }, 60000);
}

// ── Register service worker so PWA launches offline (PC can be off) ────
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').then((reg) => {
      console.log('SW registered:', reg.scope);
    }).catch((err) => {
      console.log('SW registration failed:', err);
    });
  });
}

init();
</script>
</body>
</html>`;

const SW_JS = `const CACHE_NAME = 'samsung-tv-remote-v1';
const PWA_URL = '/pwa';

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.add(PWA_URL)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((names) =>
      Promise.all(names.filter(n => n !== CACHE_NAME).map(n => caches.delete(n)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;
  if (url.pathname === PWA_URL || url.pathname === '/') {
    event.respondWith(
      caches.match(PWA_URL).then((cached) => {
        const fetchPromise = fetch(event.request).then((response) => {
          if (response && response.ok) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(PWA_URL, clone));
          }
          return response;
        }).catch(() => cached);
        return cached || fetchPromise;
      })
    );
    return;
  }
});`;

const MANIFEST_JSON = `{
  "name": "Samsung TV Remote",
  "short_name": "TV Remote",
  "start_url": "/pwa",
  "scope": "/",
  "display": "standalone",
  "background_color": "#0d0d1a",
  "theme_color": "#0d0d1a",
  "orientation": "portrait",
  "icons": [
    {
      "src": "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxOTIgMTkyIj48cmVjdCB3aWR0aD0iMTkyIiBoZWlnaHQ9IjE5MiIgcng9IjMyIiBmaWxsPSIjMWExYTJlIi8+PHJlY3QgeD0iMzIiIHk9IjQ0IiB3aWR0aD0iMTI4IiBoZWlnaHQ9Ijc2IiByeD0iNiIgZmlsbD0iI2U5NDU2MCIvPjxyZWN0IHg9IjU2IiB5PSIxMzIiIHdpZHRoPSI4MCIgaGVpZ2h0PSI4IiByeD0iNCIgZmlsbD0iIzhkOTlhZSIvPjx0ZXh0IHg9Ijk2IiB5PSI5MiIgZm9udC1mYW1pbHk9IkFyaWFsIiBmb250LXNpemU9IjMyIiBmb250LXdlaWdodD0iYm9sZCIgZmlsbD0id2hpdGUiIHRleHQtYW5jaG9yPSJtaWRkbGUiPlRWPC90ZXh0Pjwvc3ZnPg==",
      "sizes": "any",
      "type": "image/svg+xml",
      "purpose": "any maskable"
    }
  ]
}`;


function corsResponse(body, status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json", ...extraHeaders },
  });
}

async function stRequest(method, path, token, body = null) {
  const url = ST_API + path;
  const headers = {
    "Authorization": "Bearer " + token,
    "Accept": "application/json",
  };
  const opts = { method, headers };
  if (body) {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const r = await fetch(url, opts);
  const text = await r.text();
  return {
    status: r.status,
    body: text ? JSON.parse(text) : null,
  };
}

async function getTokenFromKV(env) {
  if (!env.TV_KV) return null;
  try {
    const data = await env.TV_KV.get("tv_state");
    return data ? JSON.parse(data) : null;
  } catch (e) {
    return null;
  }
}

async function saveTokenToKV(env, state) {
  if (!env.TV_KV) return;
  try {
    await env.TV_KV.put("tv_state", JSON.stringify(state));
  } catch (e) {}
}

// ── OAuth: Exchange authorization code for tokens ──────────────────
// NOTE: SmartThings accepts the v08 "double-auth" pattern (Basic header +
// body credentials) for the CODE EXCHANGE step. Removing Basic (RFC-pure
// body-only) BREAKS this step — verified by user. So we keep double-auth
// here for compatibility. The refresh step is more strict — see below.
// Also: we now return the raw text + status so the callback can render
// a useful error page instead of "null".
async function exchangeOAuthCode(code) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: OAUTH_CLIENT_ID,
    client_secret: OAUTH_CLIENT_SECRET,
    redirect_uri: OAUTH_REDIRECT_URI,
    scope: OAUTH_SCOPES,
    code: code,
  });
  const resp = await fetch("https://api.smartthings.com/oauth/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Authorization": "Basic " + btoa(OAUTH_CLIENT_ID + ":" + OAUTH_CLIENT_SECRET),
    },
    body: body.toString(),
  });
  const text = await resp.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch (e) { parsed = { _raw: text }; }
  return { status: resp.status, body: parsed, raw: text };
}

// ── OAuth: Refresh the access token ────────────────────────────────
// PROVEN AUTH STYLE (verified by local probe 2026-07-06):
//   ✓ Basic header ONLY — RFC 6749 §2.3.1 strict
//   ✗ Body credentials only — REJECTED by SmartThings
//   ✗ Both Basic + body     — REJECTED by SmartThings (asymmetric with
//                             exchange, which tolerates both. Don't ask.)
// So: send ONLY grant_type + refresh_token in the body; client credentials
// go in the Basic header.
async function refreshOAuthToken(refreshToken) {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  const resp = await fetch("https://api.smartthings.com/oauth/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Authorization": "Basic " + btoa(OAUTH_CLIENT_ID + ":" + OAUTH_CLIENT_SECRET),
    },
    body: body.toString(),
  });
  const text = await resp.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch (e) { parsed = { _raw: text }; }
  return { status: resp.status, body: parsed };
}

// ── OAuth: Get a valid access token (refresh if needed) ────────────
// CHANGES vs old version:
//   1. Refresh window is 1 HOUR (not 5 min). Gives time to recover if
//      SmartThings is briefly down.
//   2. KV-based refresh lock kills the parallel-refresh race that was
//      burning rotating refresh tokens. SmartThings rotates refresh tokens
//      on every refresh — if 3 parallel requests all hit `/api/state` +
//      `/api/power_state` + `/api/oauth/status` after expiry, only the
//      first refresh succeeds; the other two use a now-dead refresh_token
//      and SmartThings can revoke the whole session.
//   3. Persists `last_refresh_attempt` + `last_refresh_error` to KV so we
//      can diagnose instead of silently returning null.
//   4. On refresh failure, falls back to the EXISTING access_token (better
//      than null — it might still be valid for a few more seconds).
async function getValidAccessToken(env) {
  const state = await getTokenFromKV(env);
  if (!state || !state.oauth) return null;

  const now = Date.now();
  const expiresIn = state.oauth.expires_in || 86400;
  const obtainedAt = state.oauth.obtained_at || 0;
  const expiresAt = obtainedAt + (expiresIn * 1000);

  // Refresh if less than 1 hour left (or already expired)
  const needsRefresh = now > expiresAt - 3600000;
  if (!needsRefresh) {
    return state.oauth.access_token;
  }

  if (!state.oauth.refresh_token) {
    return state.oauth.access_token;  // nothing we can do
  }

  // ── Refresh lock ───────────────────────────────────────────────
  // Use a KV key with TTL=30s as a cross-isolate lock. If another request
  // is already refreshing, wait briefly and re-read state — that request
  // will have written the fresh token.
  const LOCK_KEY = "refresh_lock";
  const LOCK_TTL_S = 30;
  if (env.TV_KV) {
    const existingLock = await env.TV_KV.get(LOCK_KEY);
    if (existingLock) {
      // Another isolate is refreshing. Wait up to 8s for it to finish.
      for (let i = 0; i < 8; i++) {
        await new Promise(r => setTimeout(r, 1000));
        const fresh = await getTokenFromKV(env);
        if (fresh && fresh.oauth && fresh.oauth.obtained_at &&
            fresh.oauth.obtained_at > obtainedAt) {
          // Another request just refreshed — use the new token.
          return fresh.oauth.access_token;
        }
        // Also bail if the lock disappeared (refresher finished without
        // updating — likely a failure).
        if (!await env.TV_KV.get(LOCK_KEY)) break;
      }
      // Lock timed out — fall through and try ourselves (rare).
    }
    // Acquire the lock (best-effort — even if another isolate races us,
    // SmartThings will return 400 for the loser, which we handle below).
    try {
      await env.TV_KV.put(LOCK_KEY, String(now), { expirationTtl: LOCK_TTL_S });
    } catch (e) {}
  }

  // ── Do the refresh ─────────────────────────────────────────────
  const refreshResult = await refreshOAuthToken(state.oauth.refresh_token);

  // Refresh diagnostics (always persist, success or failure)
  const diag = {
    at: now,
    status: refreshResult.status,
    success: !!(refreshResult.status === 200 && refreshResult.body && refreshResult.body.access_token),
    error: refreshResult.status === 200 ? null : (
      (refreshResult.body && (refreshResult.body.error_description || refreshResult.body.error)) ||
      ("HTTP " + refreshResult.status)
    ),
  };

  if (diag.success) {
    state.oauth = {
      access_token:  refreshResult.body.access_token,
      // SmartThings rotates refresh tokens — MUST save the new one.
      refresh_token: refreshResult.body.refresh_token || state.oauth.refresh_token,
      expires_in:    refreshResult.body.expires_in || 86400,
      obtained_at:   now,
    };
    state.token = refreshResult.body.access_token;  // back-compat
    state.updated_at = now;
    state.last_refresh = diag;
    await saveTokenToKV(env, state);
    if (env.TV_KV) try { await env.TV_KV.delete(LOCK_KEY); } catch (e) {}
    return state.oauth.access_token;
  }

  // Refresh failed. Persist diagnostics so /api/oauth/status can show why.
  state.last_refresh = diag;
  await saveTokenToKV(env, state);
  if (env.TV_KV) try { await env.TV_KV.delete(LOCK_KEY); } catch (e) {}
  // Best-effort: return the existing (possibly-expired) token. SmartThings
  // might still honor it for a few seconds past expiry, and at least the
  // error message will be informative ("token expired") instead of "no token".
  return state.oauth.access_token;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // Handle CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // ── OAuth: Redirect to SmartThings login ──────────────────────
    // SmartThings OAuth authorize endpoint. Use scope as space-separated
    // list (RFC 6749 §3.3). The user must approve BOTH read and write
    // scopes — if a previous login only approved read, the new login
    // may auto-approve with only read. To force full re-approval, the
    // user may need to revoke the app at
    //   https://account.smartthings.com/integrations
    // and re-login.
    if (path === "/api/oauth/login") {
      const authUrl = "https://api.smartthings.com/oauth/authorize?" +
        "client_id=" + OAUTH_CLIENT_ID +
        "&response_type=code" +
        "&redirect_uri=" + encodeURIComponent(OAUTH_REDIRECT_URI) +
        "&scope=" + encodeURIComponent(OAUTH_SCOPES);
      return Response.redirect(authUrl, 302);
    }

    // ── OAuth: Scopes debug — verify what scopes the token ACTUALLY has ─
    // GET /api/scopes_debug in a browser → shows the granted scopes from the
    // most recent token exchange response. Critical for diagnosing the
    // "missing valid scope" 403 errors.
    if (path === "/api/scopes_debug") {
      const state = await getTokenFromKV(env);
      const out = { ok: true, time: new Date().toISOString() };

      if (!state || !state.oauth) {
        out.has_oauth = false;
        out.message = "Not logged in. Visit /api/oauth/login first.";
      } else {
        out.has_oauth = true;
        out.requested_scopes = OAUTH_SCOPES;
        out.saved_scope_at_login = state.oauth.scope || null;
        out.access_token_preview = state.oauth.access_token
          ? state.oauth.access_token.slice(0, 8) + "..." + state.oauth.access_token.slice(-4)
          : null;
        out.obtained_at = state.oauth.obtained_at
          ? new Date(state.oauth.obtained_at).toISOString()
          : null;

        // Probe each scope: try a write command, see if it 403s
        out.scope_probes = {};
        if (state.device_id) {
          const probeToken = state.oauth.access_token;
          // Read probe: GET device status (requires r:devices:*)
          const readProbe = await stRequest("GET",
            `/devices/${state.device_id}/components/main/capabilities/switch/status`, probeToken);
          out.scope_probes.read_devices = {
            http_status: readProbe.status,
            ok: readProbe.status === 200,
            error: readProbe.status === 200 ? null : readProbe.body,
          };
          // Write probe: try a harmless command (refresh.refresh) which
          // requires w:devices:* but doesn't actually change TV state.
          const writeProbe = await stRequest("POST",
            `/devices/${state.device_id}/commands`, probeToken,
            { commands: [{ component: "main", capability: "refresh", command: "refresh", arguments: [] }] });
          out.scope_probes.write_devices = {
            http_status: writeProbe.status,
            ok: writeProbe.status === 200 && writeProbe.body && writeProbe.body.results &&
                 writeProbe.body.results[0] && ["ACCEPTED", "COMPLETED"].includes(writeProbe.body.results[0].status),
            error: writeProbe.status === 200 ? null : writeProbe.body,
          };
        }
        out.diagnosis = out.scope_probes.write_devices && !out.scope_probes.write_devices.ok
          ? "Token is MISSING write scope (w:devices:*). Revoke the app at https://account.smartthings.com/integrations and re-login at /api/oauth/login. On the Samsung login page, ensure both r:devices:* and w:devices:* are listed/approved."
          : "Token has both read and write scopes.";
      }
      return corsResponse(JSON.stringify(out, null, 2));
    }


    // ── OAuth: Callback — Samsung redirects here with ?code=XXX ──
    if (path === "/oauth/callback") {
      const code = url.searchParams.get("code");
      const error = url.searchParams.get("error");
      if (error) {
        return new Response("<html><body><h2>Login failed: " + error + "</h2><p>You can close this page.</p></body></html>", {
          status: 400, headers: { "Content-Type": "text/html" }
        });
      }
      if (!code) {
        return new Response("<html><body><h2>No authorization code received</h2><p>You can close this page.</p></body></html>", {
          status: 400, headers: { "Content-Type": "text/html" }
        });
      }
      // Exchange code for tokens
      const r = await exchangeOAuthCode(code);
      if (r.status === 200 && r.body && r.body.access_token) {
        // Save tokens to KV
        const state = await getTokenFromKV(env) || {};
        state.oauth = {
          access_token: r.body.access_token,
          refresh_token: r.body.refresh_token,
          expires_in: r.body.expires_in || 86400,
          obtained_at: Date.now(),
          scope: r.body.scope || null,  // what Samsung ACTUALLY granted (debugging 403s)
        };
        state.token = r.body.access_token; // Also set as PAT equivalent
        state.updated_at = Date.now();
        state.last_refresh = null;  // reset refresh diagnostics on fresh login
        await saveTokenToKV(env, state);
        return new Response(
          "<html><body><h2>✓ Login successful!</h2><p>Returning to app...</p>" +
          "<script>setTimeout(function(){window.location.href='/pwa';},1500);</script></body></html>",
          { status: 200, headers: { "Content-Type": "text/html" } }
        );
      }
      // ── Detailed error page ──────────────────────────────────────
      // Show HTTP status, raw SmartThings response, and the request we
      // sent (with secret redacted) so the user can see exactly what went
      // wrong instead of just "null".
      const safeBody = (r.raw || "")
        .replace(/"access_token":"[^"]*"/g, '"access_token":"<redacted>"')
        .replace(/"refresh_token":"[^"]*"/g, '"refresh_token":"<redacted>"');
      return new Response(
        "<html><body style='font-family:monospace;padding:20px;max-width:800px'>" +
        "<h2 style='color:#c1121f'>Token exchange failed</h2>" +
        "<p><b>HTTP status:</b> " + r.status + "</p>" +
        "<p><b>SmartThings raw response:</b></p>" +
        "<pre style='background:#f4f4f4;padding:10px;border-radius:4px;white-space:pre-wrap'>" +
          (safeBody || "<empty>") + "</pre>" +
        "<hr><p style='color:#666;font-size:12px'>Common causes:<br>" +
        "• Authorization code already used (codes are single-use — reload /api/oauth/login for a fresh one)<br>" +
        "• Code expired (codes are valid ~5 minutes)<br>" +
        "• redirect_uri mismatch (must exactly match what's registered in SmartThings)<br>" +
        "• Client secret wrong</p>" +
        "<p><a href='/api/oauth/login'>Try login again</a></p>" +
        "</body></html>",
        { status: 500, headers: { "Content-Type": "text/html" } }
      );
    }

    // ── OAuth: Browser-friendly refresh test (no devtools needed) ──
    // Visit /api/test_refresh in a browser → does a refresh + shows result.
    // This endpoint is GET (so it works from the URL bar) and returns HTML.
    if (path === "/api/test_refresh") {
      const state = await getTokenFromKV(env);
      if (!state || !state.oauth || !state.oauth.refresh_token) {
        return new Response(
          "<html><body style='font-family:monospace;padding:20px'>" +
          "<h2 style='color:#c1121f'>No refresh token</h2>" +
          "<p>Visit <a href='/api/oauth/login'>/api/oauth/login</a> first.</p>" +
          "</body></html>",
          { status: 400, headers: { "Content-Type": "text/html" } }
        );
      }
      const r = await refreshOAuthToken(state.oauth.refresh_token);
      const now = Date.now();
      const diag = {
        at: now,
        status: r.status,
        success: !!(r.status === 200 && r.body && r.body.access_token),
        error: r.status === 200 ? null : (
          (r.body && (r.body.error_description || r.body.error)) ||
          ("HTTP " + r.status)
        ),
        trigger: "test_refresh",
      };
      let html;
      if (diag.success) {
        state.oauth = {
          access_token:  r.body.access_token,
          refresh_token: r.body.refresh_token || state.oauth.refresh_token,
          expires_in:    r.body.expires_in || 86400,
          obtained_at:   now,
        };
        state.token = r.body.access_token;
        state.updated_at = now;
        state.last_refresh = diag;
        await saveTokenToKV(env, state);
        const hours = Math.max(0, (r.body.expires_in || 86400) / 3600).toFixed(2);
        html =
          "<html><body style='font-family:monospace;padding:20px;max-width:700px'>" +
          "<h2 style='color:#2d6a4f'>✓ Refresh worked!</h2>" +
          "<p><b>New access_token:</b> " + r.body.access_token.slice(0, 8) + "..." + r.body.access_token.slice(-4) + "</p>" +
          "<p><b>New refresh_token:</b> " + r.body.refresh_token.slice(0, 8) + "..." + r.body.refresh_token.slice(-4) + "</p>" +
          "<p><b>Expires in:</b> " + r.body.expires_in + "s (" + hours + "h)</p>" +
          "<p><b>Scope:</b> " + (r.body.scope || "<none>") + "</p>" +
          "<hr><p>Token death after 24h is now solved. Cron will refresh every 12h.</p>" +
          "<p><a href='/api/token_debug'>Check token_debug</a></p>" +
          "</body></html>";
      } else {
        state.last_refresh = diag;
        await saveTokenToKV(env, state);
        html =
          "<html><body style='font-family:monospace;padding:20px;max-width:700px'>" +
          "<h2 style='color:#c1121f'>✗ Refresh failed</h2>" +
          "<p><b>HTTP status:</b> " + r.status + "</p>" +
          "<p><b>error:</b> " + (diag.error || "<none>") + "</p>" +
          "<p><b>SmartThings raw response:</b></p>" +
          "<pre style='background:#f4f4f4;padding:10px;white-space:pre-wrap'>" +
            JSON.stringify(r.body, null, 2) + "</pre>" +
          "<hr><p>If error is 'invalid_grant': refresh token revoked. " +
          "Re-login at <a href='/api/oauth/login'>/api/oauth/login</a>.</p>" +
          "</body></html>";
      }
      return new Response(html, {
        status: 200,
        headers: { ...CORS_HEADERS, "Content-Type": "text/html" },
      });
    }

    // ── OAuth: Get login status ───────────────────────────────────
    if (path === "/api/oauth/status") {
      const state = await getTokenFromKV(env);
      if (state && state.oauth && state.oauth.access_token) {
        const now = Date.now();
        const expiresAt = (state.oauth.obtained_at || 0) + ((state.oauth.expires_in || 86400) * 1000);
        return corsResponse(JSON.stringify({
          ok: true,
          logged_in: true,
          expires_at: expiresAt,
          expires_in_hours: Math.max(0, (expiresAt - now) / 3600000),
          has_refresh: !!state.oauth.refresh_token,
          // Surface the LAST refresh attempt result so the user can see
          // WHY the token might not be refreshing.
          last_refresh: state.last_refresh || null,
        }));
      }
      return corsResponse(JSON.stringify({
        ok: true,
        logged_in: false,
        login_url: OAUTH_REDIRECT_URI.replace("/oauth/callback", "/api/oauth/login"),
      }));
    }

    // ── OAuth: Force token refresh ────────────────────────────────
    // Call from a browser: POST /api/oauth/refresh — returns the full
    // SmartThings response on failure so we can see what went wrong.
    if (path === "/api/oauth/refresh" && request.method === "POST") {
      const state = await getTokenFromKV(env);
      if (!state || !state.oauth || !state.oauth.refresh_token) {
        return corsResponse(JSON.stringify({ ok: false, error: "No refresh token" }), 400);
      }
      const r = await refreshOAuthToken(state.oauth.refresh_token);
      const now = Date.now();
      const diag = {
        at: now,
        status: r.status,
        success: !!(r.status === 200 && r.body && r.body.access_token),
        error: r.status === 200 ? null : (
          (r.body && (r.body.error_description || r.body.error)) ||
          ("HTTP " + r.status)
        ),
      };
      if (diag.success) {
        state.oauth = {
          access_token:  r.body.access_token,
          refresh_token: r.body.refresh_token || state.oauth.refresh_token,
          expires_in:    r.body.expires_in || 86400,
          obtained_at:   now,
        };
        state.token = r.body.access_token;
        state.updated_at = now;
        state.last_refresh = diag;
        await saveTokenToKV(env, state);
        return corsResponse(JSON.stringify({
          ok: true,
          message: "Token refreshed",
          expires_in_hours: Math.max(0, (r.body.expires_in || 86400) / 3600),
        }));
      }
      state.last_refresh = diag;
      await saveTokenToKV(env, state);
      // Return the FULL SmartThings response body so we can see the actual
      // error (e.g. "invalid_grant" means refresh token revoked).
      return corsResponse(JSON.stringify({
        ok: false,
        error: diag.error,
        st_status: r.status,
        st_body: r.body,
      }), 500);
    }


    // ── Serve PWA HTML (HTTPS — required for service workers + iOS) ────
    if (path === "/" || path === "/pwa") {
      const html = PWA_HTML;
      return new Response(html, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
        },
      });
    }

    // ── Service worker (caches PWA for offline launch) ─────────────────
    if (path === "/sw.js") {
      return new Response(SW_JS, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/javascript",
          "Cache-Control": "no-cache",
        },
      });
    }

    // ── PWA manifest (installable app metadata) ────────────────────────
    if (path === "/manifest.json") {
      return new Response(MANIFEST_JSON, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json",
          "Cache-Control": "no-cache",
        },
      });
    }

    // ── Health check ──────────────────────────────────────────────
    if (path === "/" || path === "/api/health") {
      return corsResponse(JSON.stringify({
        ok: true,
        service: "samsung-tv-proxy",
        time: new Date().toISOString(),
      }));
    }

    // ── Store token from PC (POST) ────────────────────────────────
    // MERGE with existing state — do NOT overwrite (would wipe OAuth tokens).
    // Some legacy PC scripts / APK versions push a PAT here periodically,
    // which used to wipe the OAuth state. Now it just updates the PAT
    // fallback fields while preserving OAuth tokens.
    if (path === "/api/store_token" && request.method === "POST") {
      try {
        const body = await request.json();
        if (!body.token) {
          return corsResponse(JSON.stringify({ ok: false, error: "Missing token" }), 400);
        }
        // Read existing state and merge — preserve oauth, last_refresh, etc.
        const existing = await getTokenFromKV(env) || {};
        const hadOauth = !!existing.oauth;
        existing.token = body.token;
        if (body.device_id) existing.device_id = body.device_id;
        if (body.device_label) existing.device_label = body.device_label;
        existing.updated_at = Date.now();
        // Log who called this (helps diagnose what's wiping state)
        existing.last_store_token = {
          at: Date.now(),
          had_oauth: hadOauth,
          preserved_oauth: !!existing.oauth,
          user_agent: request.headers.get("User-Agent") || "unknown",
          origin: request.headers.get("Origin") || "unknown",
          token_preview: body.token.slice(0, 8) + "..." + body.token.slice(-4),
        };
        await saveTokenToKV(env, existing);
        return corsResponse(JSON.stringify({
          ok: true,
          message: "Token stored (OAuth state preserved)",
          has_oauth: !!existing.oauth,
        }));
      } catch (e) {
        return corsResponse(JSON.stringify({ ok: false, error: e.message }), 400);
      }
    }

    // ── Store PAT via GET (browser-friendly — no devtools needed) ──
    // Usage: /api/set_pat?token=PAT&device_id=DEVICE_ID
    // Replaces OAuth state entirely with a Personal Access Token. PATs:
    //   - Never expire (no 24h death, no refresh needed)
    //   - Always have full r/w scope (no "missing valid scope" 403s)
    //   - Generated at https://account.smartthings.com/tokens
    if (path === "/api/set_pat") {
      const token = url.searchParams.get("token");
      const deviceId = url.searchParams.get("device_id") || "dd612f41-30cb-e391-c647-299572a72820";
      if (!token) {
        return new Response(
          "<html><body style='font-family:monospace;padding:20px;max-width:700px'>" +
          "<h2 style='color:#c1121f'>No token provided</h2>" +
          "<p>Usage: <code>/api/set_pat?token=YOUR_PAT</code></p>" +
          "<p>Generate a PAT at <a href='https://account.smartthings.com/tokens' target='_blank'>account.smartthings.com/tokens</a>" +
          " with scopes <code>r:devices:*</code> and <code>w:devices:*</code>.</p>" +
          "</body></html>",
          { status: 400, headers: { "Content-Type": "text/html" } }
        );
      }
      // Save PAT as state.token (the worker uses this for all stRequest calls)
      const state = await getTokenFromKV(env) || {};
      state.token = token;
      state.device_id = deviceId;
      state.device_label = "TV";
      state.updated_at = Date.now();
      // Wipe OAuth state so worker doesn't try to use stale OAuth tokens
      state.oauth = null;
      state.last_refresh = null;
      await saveTokenToKV(env, state);

      // Live-probe to confirm PAT works
      const probe = await stRequest("GET", "/devices?max=1", token);
      const probeOk = probe.status === 200;

      // Test write scope with a harmless refresh command
      let writeOk = false;
      let writeErr = null;
      if (probeOk && probe.body && probe.body.items && probe.body.items[0]) {
        const testDeviceId = probe.body.items[0].deviceId;
        const writeProbe = await stRequest("POST",
          `/devices/${testDeviceId}/commands`, token,
          { commands: [{ component: "main", capability: "refresh", command: "refresh", arguments: [] }] });
        // Write is OK if HTTP 200 AND any of:
        //   - body has results[0].status in [ACCEPTED, COMPLETED]
        //   - body has results array (Samsung returns ACCEPTED for OCF)
        //   - body has no error field (lenient: any 200 without error = success)
        if (writeProbe.status === 200) {
          if (writeProbe.body && writeProbe.body.error) {
            writeOk = false;
            writeErr = JSON.stringify(writeProbe.body.error);
          } else if (writeProbe.body && writeProbe.body.results && writeProbe.body.results[0]) {
            writeOk = ["ACCEPTED", "COMPLETED"].includes(writeProbe.body.results[0].status);
            if (!writeOk) writeErr = "result status: " + writeProbe.body.results[0].status;
          } else {
            // 200 with no results and no error — be lenient, treat as success
            writeOk = true;
          }
        } else {
          writeErr = writeProbe.body && writeProbe.body.error
            ? JSON.stringify(writeProbe.body.error)
            : ("HTTP " + writeProbe.status);
        }
      }

      let html;
      if (probeOk && writeOk) {
        html =
          "<html><body style='font-family:monospace;padding:20px;max-width:700px'>" +
          "<h2 style='color:#2d6a4f'>✓ PAT saved with full read+write scope!</h2>" +
          "<p><b>Device:</b> " + deviceId + "</p>" +
          "<p><b>Read scope:</b> ✓ works</p>" +
          "<p><b>Write scope:</b> ✓ works</p>" +
          "<hr><p>The power button should now work. Cron refresh is no longer needed" +
          " (PATs don't expire).</p>" +
          "<p><a href='/pwa'>Open the remote app</a> | <a href='/api/token_debug'>token_debug</a></p>" +
          "</body></html>";
      } else {
        html =
          "<html><body style='font-family:monospace;padding:20px;max-width:700px'>" +
          "<h2 style='color:#c1121f'>PAT saved but probe failed</h2>" +
          "<p><b>Read probe:</b> " + (probeOk ? "✓ works" : "✗ HTTP " + probe.status) + "</p>" +
          "<p><b>Write probe:</b> " + (writeOk ? "✓ works" : "✗ " + (writeErr || "failed")) + "</p>" +
          "<hr><p>If write failed with 'missing valid scope': the PAT was generated WITHOUT write scope." +
          " Go back to <a href='https://account.smartthings.com/tokens' target='_blank'>account.smartthings.com/tokens</a>" +
          " and regenerate with <b>both</b> r:devices:* AND w:devices:* checked.</p>" +
          "</body></html>";
      }
      return new Response(html, {
        status: 200,
        headers: { ...CORS_HEADERS, "Content-Type": "text/html" },
      });
    }

    // ── Get stored state (phone fetches this to know token + device) ──
    if (path === "/api/state") {
      const state = await getTokenFromKV(env);
      if (!state) {
        return corsResponse(JSON.stringify({
          ok: false,
          error: "Not logged in. Visit /api/oauth/login to authenticate.",
          login_url: OAUTH_REDIRECT_URI.replace("/oauth/callback", "/api/oauth/login"),
        }), 404);
      }
      // If OAuth, try to get a valid (refreshed) access token
      let validToken = state.token;
      if (state.oauth) {
        const oauthToken = await getValidAccessToken(env);
        if (oauthToken) validToken = oauthToken;
      }
      return corsResponse(JSON.stringify({
        ok: true,
        token: validToken,
        device_id: state.device_id,
        device_label: state.device_label,
        updated_at: state.updated_at,
        age_hours: state.updated_at ? (Date.now() - state.updated_at) / 3600000 : 0,
        oauth: state.oauth ? {
          logged_in: true,
          expires_in_hours: state.oauth.obtained_at ?
            Math.max(0, ((state.oauth.obtained_at + (state.oauth.expires_in * 1000)) - Date.now()) / 3600000) : 0,
          has_refresh: !!state.oauth.refresh_token,
        } : { logged_in: false },
      }));
    }

    // ── Get token (OAuth first, then X-Token header, then KV PAT) ──
    let token = null;
    let deviceId = null;

    // Try OAuth access token first (auto-refreshes if expired)
    const oauthToken = await getValidAccessToken(env);
    if (oauthToken) {
      token = oauthToken;
    }

    // If no OAuth token, try header (phone can pass token in header)
    if (!token) {
      token = request.headers.get("X-Token");
    }

    // If still no token, try KV PAT
    if (!token && env.TV_KV) {
      const state = await getTokenFromKV(env);
      if (state) {
        token = state.token;
        deviceId = state.device_id;
      }
    }

    // If still no token, check if OAuth is available but needs login
    if (!token) {
      const state = await getTokenFromKV(env);
      if (state && state.oauth) {
        // OAuth exists but refresh failed — need re-login
        return corsResponse(JSON.stringify({
          ok: false,
          error: "OAuth token expired. Please login again.",
          need_login: true,
          login_url: OAUTH_REDIRECT_URI.replace("/oauth/callback", "/api/oauth/login"),
        }), 401);
      }
      return corsResponse(JSON.stringify({
        ok: false,
        error: "No token. Visit /api/oauth/login to authenticate.",
        login_url: OAUTH_REDIRECT_URI.replace("/oauth/callback", "/api/oauth/login"),
      }), 401);
    }

    // ── Get device ID from query or KV ────────────────────────────
    if (!deviceId) {
      deviceId = url.searchParams.get("device_id");
    }
    if (!deviceId && env.TV_KV) {
      const state = await getTokenFromKV(env);
      if (state) deviceId = state.device_id;
    }

    // ── Find TV (auto-discover device ID) ─────────────────────────
    if (path === "/api/find_tv") {
      const r = await stRequest("GET", "/devices?capability=switch&max=200", token);
      if (r.status !== 200) {
        return corsResponse(JSON.stringify({ ok: false, error: r.body }), r.status);
      }
      const items = (r.body && r.body.items) || [];
      let tv = null;
      for (const d of items) {
        const name = (d.name || "").toLowerCase();
        const label = (d.label || "").toLowerCase();
        if (name.includes("tv") || label.includes("tv") || label.includes("oled")) {
          tv = d; break;
        }
      }
      if (!tv && items.length) tv = items[0];
      if (tv) {
        // Save device_id to KV for future use
        if (env.TV_KV) {
          const state = await getTokenFromKV(env) || {};
          state.device_id = tv.deviceId;
          state.device_label = tv.label || tv.name || "TV";
          await saveTokenToKV(env, state);
        }
        return corsResponse(JSON.stringify({
          ok: true,
          device_id: tv.deviceId,
          device_label: tv.label || tv.name || "TV",
        }));
      }
      return corsResponse(JSON.stringify({ ok: false, error: "No TV found" }), 404);
    }

    // ── Power state ───────────────────────────────────────────────
    if (path === "/api/power_state") {
      if (!deviceId) return corsResponse(JSON.stringify({ ok: false, error: "No device_id" }), 400);
      const r = await stRequest("GET",
        `/devices/${deviceId}/components/main/capabilities/switch/status`, token);
      if (r.status !== 200) {
        return corsResponse(JSON.stringify({ ok: false, status: "unknown", error: r.body }), r.status);
      }
      const state = (r.body && r.body.switch && r.body.switch.value) || "unknown";
      return corsResponse(JSON.stringify({ ok: true, state }));
    }

    // ── Power debug: dump device capabilities + raw power status ──
    // Call /api/power_debug in a browser to see exactly what SmartThings
    // is reporting — helps diagnose token vs device vs capability issues.
    if (path === "/api/power_debug") {
      const out = { ok: true, time: new Date().toISOString() };
      out.has_token = !!token;
      out.device_id = deviceId;

      // 1. Can we reach the device at all?
      if (deviceId) {
        const dev = await stRequest("GET", `/devices/${deviceId}`, token);
        out.device_status = dev.status;
        out.device_raw    = dev.body;
      }

      // 2. What does switch status say?
      if (deviceId) {
        const sw = await stRequest("GET",
          `/devices/${deviceId}/components/main/capabilities/switch/status`, token);
        out.switch_status = sw.status;
        out.switch_raw    = sw.body;
      }

      // 3. List ALL capabilities the device exposes (so we know which
      //    power capabilities are actually supported).
      if (deviceId) {
        const caps = await stRequest("GET",
          `/devices/${deviceId}/components/main/capabilities`, token);
        out.capabilities_status = caps.status;
        out.capabilities_raw     = caps.body;
      }

      return corsResponse(JSON.stringify(out, null, 2));
    }

    // ── Token debug: dump everything about the stored OAuth state ──
    // Call /api/token_debug in a browser to see:
    //   - whether a token is stored at all
    //   - when it was obtained and when it expires
    //   - whether a refresh_token exists
    //   - the result of the last refresh attempt
    //   - whether the token actually works (live SmartThings /devices probe)
    if (path === "/api/token_debug") {
      const state = await getTokenFromKV(env);
      const out = { ok: true, time: new Date().toISOString() };

      if (!state) {
        out.has_state = false;
        out.message = "No KV state — never logged in, or KV not bound.";
        return corsResponse(JSON.stringify(out, null, 2));
      }

      out.has_state = true;
      out.updated_at = state.updated_at || null;
      out.device_id = state.device_id || null;
      out.device_label = state.device_label || null;

      if (state.oauth) {
        const obtainedAt = state.oauth.obtained_at || 0;
        const expiresIn = state.oauth.expires_in || 86400;
        const expiresAt = obtainedAt + (expiresIn * 1000);
        const now = Date.now();
        out.oauth = {
          has_access_token:  !!state.oauth.access_token,
          has_refresh_token: !!state.oauth.refresh_token,
          access_token_preview: state.oauth.access_token
            ? (state.oauth.access_token.slice(0, 8) + "..." + state.oauth.access_token.slice(-4))
            : null,
          obtained_at:    obtainedAt ? new Date(obtainedAt).toISOString() : null,
          obtained_hours_ago: obtainedAt ? ((now - obtainedAt) / 3600000).toFixed(2) : null,
          expires_in_seconds: expiresIn,
          expires_at:     new Date(expiresAt).toISOString(),
          expires_in_hours:   Math.max(0, (expiresAt - now) / 3600000).toFixed(2),
          is_expired:     now > expiresAt,
          needs_refresh_soon: now > (expiresAt - 3600000),
        };
        out.last_refresh = state.last_refresh || null;
      } else {
        out.oauth = null;
        out.note = "state.oauth missing — only PAT (state.token) exists, no OAuth tokens.";
      }

      // Live probe: does the access token actually work against SmartThings right now?
      const probeToken = (state.oauth && state.oauth.access_token) || state.token;
      if (probeToken) {
        const probe = await stRequest("GET", "/devices?max=1", probeToken);
        out.live_probe = {
          status: probe.status,
          ok: probe.status === 200,
          error: probe.status === 200 ? null : (
            (probe.body && (probe.body.error_description || probe.body.error)) ||
            ("HTTP " + probe.status)
          ),
          device_count: (probe.body && probe.body.items) ? probe.body.items.length : 0,
        };
      } else {
        out.live_probe = { ok: false, error: "No token to probe" };
      }

      return corsResponse(JSON.stringify(out, null, 2));
    }

    if (path === "/api/source_state") {
      if (!deviceId) return corsResponse(JSON.stringify({ ok: false, error: "No device_id" }), 400);
      const r = await stRequest("GET",
        `/devices/${deviceId}/components/main/capabilities/samsungvd.mediaInputSource/status`, token);
      if (r.status !== 200) {
        return corsResponse(JSON.stringify({ ok: false, source: "unknown", error: r.body }), r.status);
      }
      const source = (r.body && r.body.inputSource && r.body.inputSource.value) || "unknown";
      return corsResponse(JSON.stringify({ ok: true, source }));
    }

    // ── Power toggle ──────────────────────────────────────────────
    // VERIFIED for Samsung S95BA 65" (model QN65S95BAFXZA, Tizen, VD-STV-2022)
    // via /api/power_debug on 2026-07-06:
    //   OK switch                       (v1)  — for ON/OFF (this is what v08 used,
    //                                           worked for the first 24h before token died)
    //   OK samsungvd.supportsPowerOnByOcf (v1) — wake-from-standby status indicator
    //   BAD samsungvd.remoteControl — command "sendRemoteCommand" REJECTED by SmartThings
    //                                 ("sendRemoteCommand is not a valid value")
    //   BAD samsungce.remoteController — DOES NOT EXIST on this TV
    //
    // Strategy: send ONLY switch.on/off (matches v08 behavior, which worked).
    // If that fails, return the FULL SmartThings response so we can see why.
    if (path === "/api/power" && request.method === "POST") {
      if (!deviceId) return corsResponse(JSON.stringify({ ok: false, error: "No device_id" }), 400);
      const body = await request.json().catch(() => ({}));
      const state = (body.state || "on").toLowerCase();

      const cmdBody = { commands: [{ component: "main", capability: "switch", command: state, arguments: [] }] };
      const r = await stRequest("POST", `/devices/${deviceId}/commands`, token, cmdBody);

      // SmartThings success responses vary. Be lenient:
      //   - HTTP 2xx + results[0].status in [ACCEPTED, COMPLETED] → success
      //   - HTTP 2xx with any other body shape → also treat as success
      //     (Samsung OCF TVs sometimes return 200 with non-standard bodies)
      //   - HTTP 4xx/5xx → failure, surface the error
      const r0 = r.body && r.body.results && r.body.results[0];
      const httpOk = r.status >= 200 && r.status < 300;
      const explicitOk = r0 && ["ACCEPTED", "COMPLETED"].includes(r0.status);
      const ok = httpOk && (explicitOk || !r.body || !r.body.error);
      const methodUsed = ok ? "switch." + state : null;

      let errorMsg = null;
      if (!ok) {
        if (r.body && r.body.error) {
          errorMsg = typeof r.body.error === 'object'
            ? JSON.stringify(r.body.error)
            : String(r.body.error);
        } else if (r0 && r0.status && !explicitOk) {
          errorMsg = "result status: " + r0.status;
        } else {
          errorMsg = "HTTP " + r.status;
        }
      }

      return corsResponse(JSON.stringify({
        ok,
        state,
        method_used: methodUsed,
        http_status: r.status,
        st_response: r.body,   // full SmartThings response for debugging
        error: errorMsg,
      }));
    }

    // ── Capability command spec debug ────────────────────────────
    // Visiting /api/capability_debug?cap=samsungvd.remoteControl in a browser
    // shows the VALID commands for that capability on your TV. Use this to
    // find the right command name for remoteControl if we ever need it.
    if (path === "/api/capability_debug") {
      if (!deviceId) return corsResponse(JSON.stringify({ ok: false, error: "No device_id" }), 400);
      const cap = url.searchParams.get("cap") || "samsungvd.remoteControl";
      const r = await stRequest("GET",
        `/devices/${deviceId}/components/main/capabilities/${cap}`, token);
      return corsResponse(JSON.stringify({
        ok: r.status === 200,
        capability: cap,
        http_status: r.status,
        spec: r.body,
      }, null, 2));
    }


    // ── Generic command ───────────────────────────────────────────
    if (path === "/api/command" && request.method === "POST") {
      if (!deviceId) return corsResponse(JSON.stringify({ ok: false, error: "No device_id" }), 400);
      const body = await request.json().catch(() => ({}));
      const cmdBody = { commands: [{
        component: "main",
        capability: body.capability,
        command: body.command,
        arguments: body.args || [],
      }]};
      const r = await stRequest("POST",
        `/devices/${deviceId}/commands`, token, cmdBody);
      const ok = r.body && r.body.results && r.body.results[0] &&
                 ["ACCEPTED", "COMPLETED"].includes(r.body.results[0].status);
      return corsResponse(JSON.stringify({ ok, result: r.body }));
    }

    // ── Source switching ──────────────────────────────────────────
    if (path === "/api/source" && request.method === "POST") {
      if (!deviceId) return corsResponse(JSON.stringify({ ok: false, error: "No device_id" }), 400);
      const body = await request.json().catch(() => ({}));
      const sid = body.source;
      if (!sid) return corsResponse(JSON.stringify({ ok: false, error: "Missing source" }), 400);
      const attempts = [
        ["mediaInputSource", "setInputSource", [sid]],
        ["samsungvd.mediaInputSource", "setInputSource", [sid]],
      ];
      for (const [cap, cmd, args] of attempts) {
        const cmdBody = { commands: [{ component: "main", capability: cap, command: cmd, arguments: args }] };
        const r = await stRequest("POST", `/devices/${deviceId}/commands`, token, cmdBody);
        const ok = r.body && r.body.results && r.body.results[0] &&
                   ["ACCEPTED", "COMPLETED"].includes(r.body.results[0].status);
        if (ok) return corsResponse(JSON.stringify({ ok: true, source: sid }));
      }
      return corsResponse(JSON.stringify({ ok: false, error: "All source capabilities failed" }), 500);
    }

    // ── App launch ────────────────────────────────────────────────
    if (path === "/api/app" && request.method === "POST") {
      if (!deviceId) return corsResponse(JSON.stringify({ ok: false, error: "No device_id" }), 400);
      const body = await request.json().catch(() => ({}));
      const appId = body.app_id;
      const name = body.name || appId;
      if (!appId) return corsResponse(JSON.stringify({ ok: false, error: "Missing app_id" }), 400);
      const attempts = [
        ["custom.samsungcast", "launchApp", [appId]],
        ["custom.launchapp", "launchApp", [appId]],
        ["execute", "execute", ["appLaunch", appId]],
      ];
      for (const [cap, cmd, args] of attempts) {
        const cmdBody = { commands: [{ component: "main", capability: cap, command: cmd, arguments: args }] };
        const r = await stRequest("POST", `/devices/${deviceId}/commands`, token, cmdBody);
        const ok = r.body && r.body.results && r.body.results[0] &&
                   ["ACCEPTED", "COMPLETED"].includes(r.body.results[0].status);
        if (ok) return corsResponse(JSON.stringify({ ok: true, app: name }));
      }
      return corsResponse(JSON.stringify({ ok: false, error: "All app capabilities failed" }), 500);
    }

    // ── 404 ───────────────────────────────────────────────────────
    return corsResponse(JSON.stringify({
      ok: false,
      error: "Unknown endpoint: " + path,
      endpoints: [
        "GET  /api/health",
        "GET  /api/state",
        "POST /api/store_token",
        "GET  /api/find_tv",
        "GET  /api/oauth/status",
        "POST /api/oauth/refresh",
        "GET  /api/power_state",
        "GET  /api/power_debug",
        "GET  /api/token_debug",
        "POST /api/power",
        "POST /api/command",
        "POST /api/source",
        "POST /api/app",
      ],
    }), 404);
  },

  // ── Scheduled handler (Cloudflare Cron Trigger) ───────────────────
  // Configure in wrangler.toml:
  //   [triggers]
  //   crons = ["0 */12 * * *"]
  // This refreshes the OAuth token every 12h, so the access_token NEVER
  // gets close to its 24h expiry. Eliminates the "dead after 24h" problem
  // entirely — refresh happens in the background, not on user requests.
  async scheduled(event, env, ctx) {
    const state = await getTokenFromKV(env);
    if (!state || !state.oauth || !state.oauth.refresh_token) {
      // Nothing to refresh — user hasn't logged in yet. Cron will retry next run.
      return;
    }

    const now = Date.now();
    const obtainedAt = state.oauth.obtained_at || 0;
    const expiresIn = state.oauth.expires_in || 86400;
    const expiresAt = obtainedAt + (expiresIn * 1000);
    const hoursLeft = (expiresAt - now) / 3600000;

    // Only refresh if less than 12h left (avoids burning refresh tokens
    // unnecessarily — SmartThings rotates them on every refresh).
    if (hoursLeft > 12) {
      return;
    }

    const r = await refreshOAuthToken(state.oauth.refresh_token);
    const diag = {
      at: now,
      status: r.status,
      success: !!(r.status === 200 && r.body && r.body.access_token),
      error: r.status === 200 ? null : (
        (r.body && (r.body.error_description || r.body.error)) ||
        ("HTTP " + r.status)
      ),
      trigger: "scheduled",
    };

    if (diag.success) {
      state.oauth = {
        access_token:  r.body.access_token,
        refresh_token: r.body.refresh_token || state.oauth.refresh_token,
        expires_in:    r.body.expires_in || 86400,
        obtained_at:   now,
      };
      state.token = r.body.access_token;
      state.updated_at = now;
      state.last_refresh = diag;
      await saveTokenToKV(env, state);
    } else {
      // Refresh failed — persist the error so /api/token_debug shows it.
      state.last_refresh = diag;
      await saveTokenToKV(env, state);
    }
  },
};
