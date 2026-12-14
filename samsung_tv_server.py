#!/usr/bin/env python3
"""
Samsung TV Remote — Token Refresher + PWA Server
=================================================

MINIMAL PC SERVER. The phone does everything directly.

WHAT THE PC DOES (only this, once per 24h):
  • Generates/refreshes the SmartThings token via hidden Edge
  • Pushes the token to your Cloudflare Worker (always-on cloud relay)
  • Serves the PWA installer at /pwa (only needed once for install)

WHAT THE PHONE DOES (standalone, PC can be OFF 23h/day):
  • Cloud commands → Cloudflare Worker → SmartThings API (works anywhere)
    - Power ON/OFF, source switching, app launching, volume, mute, channel
  • Local commands → TV's WebSocket on port 8002 (same WiFi only)
    - D-pad, OK, Back, Home, Settings, colored buttons, numbers
  • Token cached in localStorage — refreshed from Worker when needed

ARCHITECTURE:
  PC (on briefly every 24h):
    └── generates token → pushes to Cloudflare Worker

  Cloudflare Worker (free, always-on, 24/7):
    ├── stores token in KV
    └── proxies SmartThings API calls with CORS headers (phone can reach it)

  Phone (standalone, PC off is fine):
    ├── cloud commands → Worker → SmartThings (anywhere)
    └── local commands → wss://TV_IP:8002 directly (same WiFi)

PREREQUISITES (on PC):
  pip install flask playwright
  python -m playwright install chromium

SETUP:
  1. Worker URL is already configured below.
  2. Run: python samsung_tv_server.py
  3. On phone: open http://<pc-ip>:5000/pwa (PC on, ONE TIME only)
  4. Phone setup: paste Worker URL, TV IP, TV name (ServerRemote)
  5. "Add to Home Screen" to install as standalone app.
  6. Turn PC OFF — phone works fully through Worker.
  7. Turn PC on briefly once per day to refresh token (auto-pushes to Worker).
"""

import os
# Silence Node.js deprecation warnings (url.parse) from Playwright
os.environ.setdefault("NODE_OPTIONS", "--no-deprecation")
import sys
import json
import time
import socket
import asyncio
import threading
import subprocess
import urllib.request
import urllib.error
from pathlib import Path

# ═══════════════════════════════════════════════════════════════════════════
# EDIT THESE
# ═══════════════════════════════════════════════════════════════════════════
EMAIL = os.environ.get("SAMSUNG_EMAIL", "")
PASSWORD = os.environ.get("SAMSUNG_PASSWORD", "")
TV_IP = os.environ.get("TV_IP", "192.168.1.100")
TV_NAME = "ServerRemote"
# Cloudflare Worker URL — set this after deploying cloudflare_worker.js
# When set, the PC pushes the token to the Worker after each refresh.
# Phone uses the Worker (not the PC) for all cloud commands → PC can be OFF.
# Leave empty to disable (then PC must always be on).
WORKER_URL = os.environ.get("WORKER_URL", "")
# ═══════════════════════════════════════════════════════════════════════════

HOST = "0.0.0.0"
PORT = 5000

ST_API = "https://api.smartthings.com/v1"
CONFIG_DIR = Path.home() / ".samsung_remote"
CLOUD_TOKEN_FILE = CONFIG_DIR / "cloud_token.txt"
LOCAL_TOKEN_FILE = CONFIG_DIR / "token.txt"

EDGE_PATHS = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]

# Apps and sources are baked into the PWA HTML (phone needs them offline)
APPS = [
    ("Netflix", "11101200001"), ("YouTube", "111299001912"),
    ("Prime Video", "3201910019365"), ("Disney+", "3202204027038"),
    ("Max", "3202301029760"), ("Hulu", "3201601007625"),
    ("Spotify", "3201606009684"), ("Apple TV", "3201807016597"),
    ("Plex", "3201512006963"), ("Samsung TV+", "11139900001"),
    ("Browser", "org.tizen.browser"), ("Settings", "org.tizen.settings"),
]

SOURCES = [
    ("HDMI 1", "HDMI1"), ("HDMI 2", "HDMI2"),
    ("HDMI 3", "HDMI3"), ("HDMI 4", "HDMI4"),
    ("Live TV", "digitalTv"),
]


# ═══════════════════════════════════════════════════════════════════════════
# SmartThings helpers (for finding TV device ID at token-refresh time)
# ═══════════════════════════════════════════════════════════════════════════

def _st_request(method, path, token, body=None):
    url = f"{ST_API}{path}"
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"HTTP {e.code}")
    except urllib.error.URLError as e:
        raise RuntimeError(f"Network: {e.reason}")


def _find_tv(token):
    try:
        data = _st_request("GET", "/devices?capability=switch&max=200", token)
        items = data.get("items", []) if data else []
        for d in items:
            name = (d.get("name") or "").lower()
            label = (d.get("label") or "").lower()
            if "tv" in name or "tv" in label or "oled" in label:
                return d
        return items[0] if items else None
    except Exception:
        return None


def _get_token():
    if CLOUD_TOKEN_FILE.exists():
        return CLOUD_TOKEN_FILE.read_text().strip()
    return ""


def _save_token(token):
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    CLOUD_TOKEN_FILE.write_text(token)


def _token_age_hours():
    if not CLOUD_TOKEN_FILE.exists():
        return 999
    return (time.time() - CLOUD_TOKEN_FILE.stat().st_mtime) / 3600


def _push_token_to_worker():
    """After refreshing the token locally, push it to the Cloudflare Worker
    so the phone can reach SmartThings via the Worker even when this PC is off."""
    if not WORKER_URL:
        return False
    token = _get_token()
    if not token:
        return False
    try:
        # Calculate when the token was actually generated (file mtime)
        generated_at = int(CLOUD_TOKEN_FILE.stat().st_mtime * 1000) if CLOUD_TOKEN_FILE.exists() else int(time.time() * 1000)
        body = json.dumps({
            "token": token,
            "device_id": STATE.device_id,
            "device_label": STATE.device_label,
            "generated_at": generated_at,  # when token was actually created
        }).encode()
        url = WORKER_URL.rstrip("/") + "/api/store_token"
        req = urllib.request.Request(
            url,
            data=body,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) SamsungTVRemote/1.0",
                "Accept": "application/json",
                "Origin": "http://localhost",
            },
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            resp.read()
        print(f"[worker] ✓ token pushed to {WORKER_URL}", flush=True)
        return True
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")[:500]
        print(f"[worker] ✗ push failed: HTTP {e.code}", flush=True)
        print(f"[worker]   URL: {url}", flush=True)
        print(f"[worker]   Response: {err_body}", flush=True)
        return False
    except Exception as e:
        print(f"[worker] ✗ push failed: {type(e).__name__}: {e}", flush=True)
        return False


def _check_worker_refresh_request():
    """Poll the Worker to see if the phone has requested a token refresh.
    If yes, trigger a refresh + push."""
    if not WORKER_URL:
        return
    try:
        url = WORKER_URL.rstrip("/") + "/api/refresh_requested"
        req = urllib.request.Request(url, method="GET")
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        if data.get("requested"):
            print(f"[worker] phone requested token refresh — refreshing now...", flush=True)
            STATE.refresh_token_async()
            # Clear the flag
            try:
                clear_req = urllib.request.Request(
                    WORKER_URL.rstrip("/") + "/api/refresh_request",
                    data=json.dumps({"requested": False}).encode(),
                    method="POST",
                    headers={"Content-Type": "application/json"},
                )
                urllib.request.urlopen(clear_req, timeout=10).read()
            except Exception:
                pass
    except Exception as e:
        # Silent — polling failures are expected if Worker is unreachable
        pass


def _worker_refresh_poll_loop():
    """Background thread: poll Worker every 60s for refresh requests."""
    while True:
        try:
            _check_worker_refresh_request()
        except Exception:
            pass
        time.sleep(60)


# ═══════════════════════════════════════════════════════════════════════════
# Token generation (Edge + Playwright — same proven logic)
# ═══════════════════════════════════════════════════════════════════════════

def _find_edge():
    for p in EDGE_PATHS:
        if os.path.exists(p):
            return p
    return None


def _find_edge_profile():
    local_app = os.environ.get("LOCALAPPDATA", "")
    state_path = os.path.join(local_app, "Microsoft", "Edge", "User Data", "Local State")
    try:
        with open(state_path, encoding="utf-8") as f:
            data = json.load(f)
        profiles = list(data.get("profile", {}).get("info_cache", {}).keys())
        if profiles:
            return profiles[0]
    except Exception:
        pass
    return "Default"


def generate_token_sync(email, password):
    try:
        return asyncio.run(_generate_token_async(email, password))
    except Exception as e:
        print(f"[token-gen] error: {e}", flush=True)
        return None


async def _generate_token_async(email, password):
    from playwright.async_api import async_playwright

    edge_exe = _find_edge()
    if not edge_exe:
        print("[token-gen] Edge not found", flush=True)
        return None

    profile_id = _find_edge_profile()
    local_app = os.environ.get("LOCALAPPDATA", "")
    user_data_dir = os.path.join(local_app, "Microsoft", "Edge", "User Data")

    dbg_port = 9223
    for p in range(9223, 9280):
        with socket.socket() as s:
            if s.connect_ex(("127.0.0.1", p)) != 0:
                dbg_port = p
                break

    try:
        subprocess.run(["taskkill", "/F", "/IM", "msedge.exe"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       check=False)
        await asyncio.sleep(2)
    except Exception:
        pass

    import ctypes
    startupinfo = subprocess.STARTUPINFO()
    startupinfo.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    startupinfo.wShowWindow = 0

    edge_proc = subprocess.Popen(
        [edge_exe, "--no-first-run", "--no-default-browser-check",
         f"--remote-debugging-port={dbg_port}",
         f"--user-data-dir={user_data_dir}",
         f"--profile-directory={profile_id}",
         "--no-restore-last-session", "--disable-session-crashed-bubble",
         "--hide-crash-restore-bubble", "--restore-last-session=0",
         "--window-position=-32000,0", "--window-size=800,600"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        startupinfo=startupinfo, creationflags=0x08000000)
    await asyncio.sleep(3)

    user32 = ctypes.windll.user32
    _pid = edge_proc.pid
    def _hide_cb(hwnd, _):
        pid = ctypes.c_ulong(0)
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if pid.value == _pid and user32.IsWindowVisible(hwnd):
            user32.ShowWindow(hwnd, 0)
        return True
    WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
    user32.EnumWindows(WNDENUMPROC(_hide_cb), 0)
    await asyncio.sleep(1)

    pw = await async_playwright().start()
    browser = await pw.chromium.connect_over_cdp(f"http://localhost:{dbg_port}", timeout=15000)
    ctx = browser.contexts[0] if browser.contexts else await browser.new_context()
    page = ctx.pages[0] if ctx.pages else await ctx.new_page()

    await page.goto("https://account.smartthings.com/tokens", wait_until="domcontentloaded", timeout=60000)
    await asyncio.sleep(2)

    if "smartthings.com/tokens" not in page.url:
        email_input = await page.wait_for_selector(
            'input#account, input[name="account"], input.MuiInputBase-input',
            timeout=30000, state="visible")
        await email_input.click()
        await page.keyboard.press("Control+a")
        await page.keyboard.press("Delete")
        await page.keyboard.type(email, delay=50)
        await asyncio.sleep(0.5)

        for _ in range(20):
            btn = await page.query_selector('button[data-testid="test-button-next"]')
            if btn and not await btn.get_attribute("disabled"):
                break
            await asyncio.sleep(0.5)
        await page.click('button[data-testid="test-button-next"]')

        # Wait for password field (Samsung always shows password after email)
        print("[token-gen] waiting for password field...", flush=True)
        pw_input = None
        for _ in range(60):  # 30 seconds
            try:
                pw_input = await page.query_selector('input[type="password"]')
                if pw_input and await pw_input.is_visible():
                    break
            except Exception:
                pass
            pw_input = None
            await asyncio.sleep(0.5)

        if not pw_input:
            print("[token-gen] password field never appeared — page might have changed", flush=True)
            print(f"[token-gen] current URL: {page.url}", flush=True)
            # Try alternative selectors
            for selector in ['input[name="password"]', 'input#password', 'input.PasswordInput',
                             'input.MuiInputBase-input[type="password"]']:
                try:
                    pw_input = await page.query_selector(selector)
                    if pw_input and await pw_input.is_visible():
                        print(f"[token-gen] found password field via: {selector}", flush=True)
                        break
                except Exception:
                    pass
                pw_input = None

        if pw_input:
            await pw_input.click()
            await page.keyboard.press("Control+a")
            await page.keyboard.press("Delete")
            await page.keyboard.type(password, delay=50)
            await asyncio.sleep(0.5)
            await page.click('button.MuiButton-containedPrimary')
            print("[token-gen] password entered — waiting for redirect...", flush=True)

            # Wait for redirect to tokens page OR 2FA verification page
            # (2FA always comes AFTER password per user)
            for _ in range(120):
                await asyncio.sleep(0.5)
                url = page.url
                if "smartthings.com/tokens" in url:
                    print("[token-gen] logged in — at tokens page", flush=True)
                    break
                if "verifications" in url or "tsv" in url or "verify" in url:
                    print(f"[token-gen] 2FA verification required — URL: {url}", flush=True)
                    print("[token-gen] >>> APPROVE THE LOGIN ON YOUR PHONE NOW <<<", flush=True)
                    print("[token-gen] (you should get a Samsung 2FA push notification)", flush=True)
                    # Wait up to 5 minutes for user to approve 2FA on their phone
                    for _ in range(300):
                        await asyncio.sleep(1)
                        if "smartthings.com/tokens" in page.url:
                            print("[token-gen] 2FA approved — at tokens page", flush=True)
                            break
                    break
        else:
            print("[token-gen] could not find password field — login failed", flush=True)

    await asyncio.sleep(2)
    gen_btn = await page.wait_for_selector('button.token-new-btn', timeout=10000, state="visible")
    await gen_btn.click()
    await asyncio.sleep(2)

    name_input = await page.query_selector('input[type="text"]')
    if name_input:
        await name_input.click()
        await page.keyboard.type(f"PWA-{time.strftime('%Y%m%d')}", delay=30)
    await asyncio.sleep(1)

    checkboxes = await page.query_selector_all('input[type="checkbox"]')
    for cb in checkboxes:
        try:
            if await cb.is_visible() and not await cb.is_checked():
                await cb.click()
        except Exception:
            continue
    await asyncio.sleep(0.5)

    await page.click('button:has-text("Generate Token")')
    await asyncio.sleep(3)

    token_value = await page.evaluate("""
        (function() {
            var copyBtn = document.querySelector('[data-testid="copy-token"]');
            if (copyBtn) {
                var parent = copyBtn.parentElement;
                if (parent) {
                    var text = parent.textContent || '';
                    text = text.replace(/Copy token/gi, '').trim();
                    if (text.length > 10) return text;
                }
            }
            var all = document.querySelectorAll('div, span, p');
            for (var el of all) {
                var t = (el.innerText||'').trim();
                var m = t.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
                if (m) return m[0];
            }
            return null;
        })()
    """)

    try:
        await pw.stop()
    except Exception:
        pass
    try:
        subprocess.run(["taskkill", "/F", "/IM", "msedge.exe"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       check=False)
    except Exception:
        pass

    # Silence pipe cleanup errors from Node/Playwright child processes
    try:
        import os as _os
        _devnull = _os.open(_os.devnull, _os.O_WRONLY)
        _os.dup2(_devnull, 2)  # redirect stderr to /dev/null briefly
        _os.close(_devnull)
    except Exception:
        pass

    return token_value


# ═══════════════════════════════════════════════════════════════════════════
# Server state
# ═══════════════════════════════════════════════════════════════════════════

class ServerState:
    def __init__(self):
        self.token = ""
        self.device_id = ""
        self.device_label = "TV"
        self.token_status = "loading"
        self.token_message = ""
        self.refresh_lock = threading.Lock()
        self.last_refresh_attempt = 0
        self.refresh_error = None        # set when token-gen fails
        self.refresh_error_at = 0        # timestamp of last failure
        self.refresh_in_progress = False  # True while _refresh_worker is running

    def load(self):
        self.token = _get_token()
        if not self.token:
            self.refresh_token_async()
        else:
            self.try_connect()

    def refresh_token_async(self):
        with self.refresh_lock:
            if time.time() - self.last_refresh_attempt < 10:
                return  # don't spam (10s between attempts)
            self.last_refresh_attempt = time.time()
        self.token_status = "loading"
        self.token_message = "Generating token via Edge..."
        self.refresh_error = None
        self.refresh_in_progress = True
        t = threading.Thread(target=self._refresh_worker, daemon=True)
        t.start()

    def _refresh_worker(self):
        """Token generation with retry — Samsung's login page can be flaky
        on first attempt (slow load, password field timing). Usually works
        on the second attempt."""
        max_attempts = 3
        for attempt in range(1, max_attempts + 1):
            print(f"[token-gen] attempt {attempt}/{max_attempts}...", flush=True)
            token = generate_token_sync(EMAIL, PASSWORD)
            if token:
                _save_token(token)
                self.token = token
                self.token_status = "ok"
                self.token_message = f"Token generated (attempt {attempt})"
                self.refresh_error = None  # clear any previous error
                self.refresh_in_progress = False
                self.try_connect()
                # Push to Cloudflare Worker so phone works even when PC is off
                _push_token_to_worker()
                return  # success
            # Failed — wait 5s and retry
            print(f"[token-gen] attempt {attempt} failed", flush=True)
            if attempt < max_attempts:
                print("[token-gen] waiting 5s before retry...", flush=True)
                import time as _t
                _t.sleep(5)
        # All attempts failed
        self.token_status = "failed"
        self.token_message = f"Token generation failed after {max_attempts} attempts"
        # Store the error so the APK can detect it via /api/refresh_status
        self.refresh_error = self.token_message
        self.refresh_error_at = time.time()
        self.refresh_in_progress = False

    def try_connect(self):
        if not self.token:
            return
        tv = _find_tv(self.token)
        if tv:
            self.device_id = tv["deviceId"]
            self.device_label = tv.get("label") or tv.get("name", "TV")
            self.token_status = "ok"
            self.token_message = f"Connected: {self.device_label}"
            # Push updated device_id to Worker too
            if WORKER_URL:
                _push_token_to_worker()
        else:
            self.token_status = "failed"
            self.token_message = "No TV found"

    def ensure_valid(self):
        if _token_age_hours() > 23:
            self.refresh_token_async()


STATE = ServerState()


# ═══════════════════════════════════════════════════════════════════════════
# Flask app — MINIMAL (just token provider + PWA host)
# ═══════════════════════════════════════════════════════════════════════════

try:
    from flask import Flask, request, jsonify, Response
except ImportError:
    print("Flask not installed. Run: pip install flask")
    sys.exit(1)

app = Flask(__name__)

# CORS headers — phone needs to fetch the token from a different origin
# (the PWA runs from phone's home screen, server is at PC's IP)
@app.after_request
def add_cors_headers(resp):
    resp.headers["Access-Control-Allow-Origin"] = "*"
    resp.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    resp.headers["Access-Control-Allow-Headers"] = "Content-Type"
    return resp


@app.route("/")
def index():
    return Response("""<!DOCTYPE html><html><body style="font-family:sans-serif;padding:40px">
<h2>Samsung TV Remote — PC Server</h2>
<p>This PC is the token refresher. The actual remote runs on your phone via the Cloudflare Worker.</p>
<p><b>Download the new self-contained Worker code:</b></p>
<p><a href="/download_worker" style="font-size:18px;padding:10px 20px;background:#e94560;color:white;text-decoration:none;border-radius:8px">⬇ Download cloudflare_worker_built.js</a></p>
<p style="font-size:13px;color:#888;margin-top:20px">After downloading: Cloudflare dashboard → Workers & Pages → samsung-tv-cloud-remote → Edit code → Select All → Delete → Paste new code → Save and Deploy</p>
</body></html>""", content_type="text/html; charset=utf-8")


@app.route("/download_worker")
def download_worker():
    """Serve the built Worker JS file for download."""
    from pathlib import Path as _P
    worker_file = _P(__file__).resolve().parent / "cloudflare_worker_built.js"
    if not worker_file.exists():
        return Response("Worker file not found. Run build_worker.py first.", status=404)
    return Response(
        worker_file.read_text(encoding="utf-8"),
        content_type="application/javascript",
        headers={"Content-Disposition": "attachment; filename=cloudflare_worker_built.js"}
    )


@app.route("/api/get_token")
def api_get_token():
    """Phone fetches this once per 24h. Returns token + device info + TV IP.
    After fetching, phone operates standalone — no PC needed."""
    STATE.ensure_valid()
    return jsonify({
        "token": STATE.token,
        "device_id": STATE.device_id,
        "device_label": STATE.device_label,
        "tv_ip": TV_IP,
        "tv_name": TV_NAME,
        "token_status": STATE.token_status,
        "token_age_hours": _token_age_hours(),
        "apps": [{"name": n, "app_id": a} for n, a in APPS],
        "sources": [{"name": n, "id": i} for n, i in SOURCES],
    })


@app.route("/api/refresh_token", methods=["POST"])
def api_refresh_token():
    STATE.refresh_token_async()
    return jsonify({"ok": True, "message": "Refresh started"})


@app.route("/api/refresh_status")
def api_refresh_status():
    """APK polls this to detect refresh failures. Returns:
    - in_progress: True while token-gen is running
    - status: 'loading' | 'ok' | 'failed'
    - error: error message if failed, null otherwise
    - error_age: seconds since the error occurred (for stale-checking)
    """
    error_age = (time.time() - STATE.refresh_error_at) if STATE.refresh_error_at else 0
    return jsonify({
        "in_progress": STATE.refresh_in_progress,
        "status": STATE.token_status,
        "message": STATE.token_message,
        "error": STATE.refresh_error,
        "error_age_seconds": error_age,
    })


@app.route("/api/sources_dynamic")
def api_sources_dynamic():
    """Fetch actual source names from the TV (PC, PlayStation 5, etc).
    Falls back to generic HDMI 1-4 / Live TV if TV is unreachable."""
    if not STATE.token or not STATE.device_id:
        return jsonify({"sources": [
            {"name": "HDMI 1", "id": "HDMI1"},
            {"name": "HDMI 2", "id": "HDMI2"},
            {"name": "HDMI 3", "id": "HDMI3"},
            {"name": "HDMI 4", "id": "HDMI4"},
            {"name": "Live TV", "id": "digitalTv"},
        ]})
    try:
        status = _st_request("GET",
            f"/devices/{STATE.device_id}/components/main/capabilities/samsungvd.mediaInputSource/status",
            STATE.token)
        src_map = status.get("supportedInputSourcesMap", {}).get("value", [])
        if src_map:
            return jsonify({"sources": src_map, "dynamic": True})
        # Fall back to plain supportedInputSources
        plain = status.get("supportedInputSources", {}).get("value", [])
        if plain:
            return jsonify({"sources": [{"id": s, "name": s} for s in plain],
                            "dynamic": True})
    except RuntimeError:
        pass
    return jsonify({"sources": [
        {"name": "HDMI 1", "id": "HDMI1"},
        {"name": "HDMI 2", "id": "HDMI2"},
        {"name": "HDMI 3", "id": "HDMI3"},
        {"name": "HDMI 4", "id": "HDMI4"},
        {"name": "Live TV", "id": "digitalTv"},
    ]})


@app.route("/api/state")
def api_state():
    STATE.ensure_valid()
    return jsonify({
        "token_status": STATE.token_status,
        "token_message": STATE.token_message,
        "token_age_hours": _token_age_hours(),
        "device_label": STATE.device_label,
    })


# ═══════════════════════════════════════════════════════════════════════════
# Local TV key endpoint (phone falls back to this for D-pad when PC is on)
# ═══════════════════════════════════════════════════════════════════════════

TV_KEY_CODES = {
    "VOL_UP": "KEY_VOLUP", "VOL_DOWN": "KEY_VOLDOWN", "MUTE": "KEY_MUTE",
    "CH_UP": "KEY_CHUP", "CH_DOWN": "KEY_CHDOWN",
    "UP": "KEY_UP", "DOWN": "KEY_DOWN", "LEFT": "KEY_LEFT", "RIGHT": "KEY_RIGHT",
    "OK": "KEY_OK", "BACK": "KEY_RETURN", "HOME": "KEY_HOME",
    "MENU": "KEY_MENU", "INFO": "KEY_INFO", "GUIDE": "KEY_GUIDE",
    "RED": "KEY_RED", "GREEN": "KEY_GREEN", "YELLOW": "KEY_YELLOW", "BLUE": "KEY_BLUE",
    "PRECH": "KEY_PRECH",
    "0": "KEY_0", "1": "KEY_1", "2": "KEY_2", "3": "KEY_3", "4": "KEY_4",
    "5": "KEY_5", "6": "KEY_6", "7": "KEY_7", "8": "KEY_8", "9": "KEY_9",
}


def _local_send_key(key_name):
    """Send a key to the TV via local WebSocket on port 8002.
    Used by the phone as a fallback for D-pad commands when PC is on."""
    try:
        from samsungtvws import SamsungTVWS
    except ImportError:
        return False, "samsungtvws not installed on PC"

    key_name = key_name.upper()
    if key_name not in TV_KEY_CODES:
        return False, f"Unknown key: {key_name}"

    if not TV_IP:
        return False, "No TV_IP set"

    try:
        tv = SamsungTVWS(
            host=TV_IP, port=8002,
            token_file=str(LOCAL_TOKEN_FILE),
            timeout=3, name=TV_NAME,
        )
        send_fn = getattr(tv, "send_key", None) or getattr(tv, "key_code", None)
        if send_fn:
            send_fn(TV_KEY_CODES[key_name])
            return True, f"✓ {key_name}"
        return False, "TV library missing send method"
    except Exception as e:
        msg = str(e)
        if "Access denied" in msg or "denied" in msg.lower():
            return False, "Pairing expired"
        if "Timeout" in msg or "timed out" in msg.lower():
            return False, "TV not responding (off or different WiFi?)"
        return False, f"Local error: {msg[:80]}"


@app.route("/api/key", methods=["POST"])
def api_key():
    """Phone calls this for D-pad keys when PC is on (fallback for local control).
    Phone→TV WebSocket doesn't work from HTTPS PWA (self-signed cert blocked),
    so the phone falls back to PC which can reach the TV without cert issues."""
    data = request.get_json(force=True) or {}
    key = (data.get("key") or "").upper()
    if key not in TV_KEY_CODES:
        return jsonify({"ok": False, "error": f"Unknown key: {key}"}), 400
    ok, msg = _local_send_key(key)
    return jsonify({"ok": ok, "via": "pc-local" if ok else "failed",
                    "key": key, "message": msg})


@app.route("/manifest.json")
def manifest():
    """PWA manifest — makes the app installable with proper standalone mode."""
    import base64
    icon_svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192"><rect width="192" height="192" rx="32" fill="#1a1a2e"/><rect x="32" y="44" width="128" height="76" rx="6" fill="#e94560"/><rect x="56" y="132" width="80" height="8" rx="4" fill="#8d99ae"/><text x="96" y="92" font-family="Arial" font-size="32" font-weight="bold" fill="white" text-anchor="middle">TV</text></svg>'
    icon_b64 = base64.b64encode(icon_svg.encode()).decode()
    return jsonify({
        "name": "Samsung TV Remote",
        "short_name": "TV Remote",
        "start_url": "/pwa",
        "scope": "/",
        "display": "standalone",
        "background_color": "#0d0d1a",
        "theme_color": "#0d0d1a",
        "orientation": "portrait",
        "icons": [{
            "src": "data:image/svg+xml;base64," + icon_b64,
            "sizes": "any",
            "type": "image/svg+xml",
            "purpose": "any maskable"
        }]
    })


@app.route("/pwa")
def pwa():
    """Serve the standalone PWA HTML. Phone installs this as an app.
    A service worker (/sw.js) caches this response so the PWA launches
    even when the PC is offline."""
    return Response(_PWA_HTML, content_type="text/html; charset=utf-8")


@app.route("/sw.js")
def service_worker():
    """Service worker that caches the PWA so it launches offline.
    Cache-first strategy: serve from cache, update in background."""
    sw_js = """
const CACHE_NAME = 'samsung-tv-remote-v1';
const PWA_URL = '/pwa';

// Install: pre-cache the PWA page
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.add(PWA_URL))
  );
  self.skipWaiting();
});

// Activate: clean up old caches
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((names) =>
      Promise.all(names.filter(n => n !== CACHE_NAME).map(n => caches.delete(n)))
    )
  );
  self.clients.claim();
});

// Fetch: cache-first for the PWA, network for everything else
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Only handle same-origin GET requests
  if (event.request.method !== 'GET') return;

  // Cache the PWA page itself — serve from cache so it works offline
  if (url.pathname === PWA_URL || url.pathname === '/') {
    event.respondWith(
      caches.match(PWA_URL).then((cached) => {
        // Serve cached immediately, fetch fresh in background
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

  // Cache the service worker itself
  if (url.pathname === '/sw.js') {
    event.respondWith(fetch(event.request));
    return;
  }

  // Cache the token API response (so it works briefly offline)
  if (url.pathname === '/api/get_token') {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        const fetchPromise = fetch(event.request).then((response) => {
          if (response && response.ok) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return response;
        }).catch(() => cached);
        return cached || fetchPromise;
      })
    );
    return;
  }

  // Everything else (SmartThings API, TV WebSocket) goes straight to network
  // — don't try to cache those, they need real-time responses
});""".strip()
    return Response(sw_js, content_type="application/javascript")


# ═══════════════════════════════════════════════════════════════════════════
# The standalone PWA — runs entirely on the phone, PC not needed after install
# ═══════════════════════════════════════════════════════════════════════════

_PWA_HTML = r"""<!DOCTYPE html>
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
    <p><b>Cloudflare Worker URL</b> (required — makes app work without PC):</p>
    <input id="setup-worker" type="text" placeholder="https://samsung-tv.yourname.workers.dev" value="">
    <p style="margin-top:12px"><b>PC server URL</b> (optional — for D-pad fallback when PC is on):</p>
    <input id="setup-pc" type="text" placeholder="http://192.168.68.58:5000" value="">
    <p style="margin-top:12px"><b>TV IP address</b> (optional — for direct D-pad on same WiFi):</p>
    <input id="setup-tv" type="text" placeholder="192.168.1.100" value="">
    <p style="margin-top:12px"><b>TV name</b> (must match what's paired on TV — e.g. "ServerRemote"):</p>
    <input id="setup-name" type="text" placeholder="ServerRemote" value="ServerRemote">
    <button onclick="saveSetup()" style="margin-top:12px">Save & Connect</button>
    <p style="margin-top:8px;font-size:11px">After saving, this app works standalone — PC can be off.</p>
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
    <button class="refresh-btn" onclick="refreshToken()">Refresh</button>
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
const $ = id => document.getElementById(id);
const LS = {
  get: (k, d) => { try { return localStorage.getItem(k) || d; } catch(e) { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch(e) {} },
  getJSON: (k, d) => { try { return JSON.parse(localStorage.getItem(k) || 'null') || d; } catch(e) { return d; } },
  setJSON: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch(e) {} },
};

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
  const worker = $('setup-worker').value.trim().replace(/\/$/, '');
  const pc = $('setup-pc').value.trim().replace(/\/$/, '');
  const tv = $('setup-tv').value.trim();
  const name = $('setup-name').value.trim() || 'ServerRemote';
  if (!worker) { alert('Worker URL is required'); return; }
  cfg = cfg || {};
  cfg.worker_url = worker;
  cfg.pc_url = pc;  // optional — for D-pad fallback when PC is on
  cfg.tv_ip = tv;
  cfg.tv_name = name;
  cfg.token_fetched_at = 0;  // force token fetch
  LS.setJSON('cfg', cfg);
  $('setup').style.display = 'none';
  init();
}

function showSetup() {
  $('setup').style.display = 'flex';
  $('setup-worker').value = (cfg && cfg.worker_url) || '';
  $('setup-pc').value = (cfg && cfg.pc_url) || '';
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
      setStatus('Worker has no token yet — turn PC on once to push token');
      return false;
    }
    const j = await r.json();
    if (j.ok && j.token) {
      cfg.token = j.token;
      cfg.device_id = j.device_id;
      cfg.device_label = j.device_label;
      // Use generated_at (when token was actually created) for age calculation
      // Falls back to updated_at for older Worker versions
      cfg.token_fetched_at = j.generated_at || j.updated_at || Date.now();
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

// ── Key send (cloud first for VOL/MUTE/CH, PC fallback for D-pad) ──────
// NOTE: Phone→TV WebSocket (wss://tvip:8002) does NOT work from HTTPS PWA
// because the TV uses a self-signed cert and browsers silently reject it.
// So D-pad falls back to PC server (when PC is on) which has no cert issue.
async function sendKey(key) {
  setStatus(key + '...');
  const keyCode = TV_KEY_CODES[key];
  if (!keyCode) { setStatus('Unknown key: ' + key); return; }

  // CLOUD first for VOL/MUTE/CH (these have proven SmartThings capabilities)
  const cloudMap = {
    VOL_UP: ['audioVolume','volumeUp'], VOL_DOWN: ['audioVolume','volumeDown'],
    MUTE: ['audioMute','mute'], CH_UP: ['tvChannel','channelUp'], CH_DOWN: ['tvChannel','channelDown'],
  };
  if (cloudMap[key]) {
    const ok = await stCommand(cloudMap[key][0], cloudMap[key][1]);
    if (ok) { setStatus('✓ ' + key + ' (cloud)'); return; }
  }

  // PC fallback for D-pad / Back / Home / colored / numbers
  // (phone can't reach TV's WebSocket directly due to self-signed cert)
  if (cfg && cfg.pc_url) {
    try {
      const r = await fetch(cfg.pc_url + '/api/key', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({key: key}),
      });
      const j = await r.json();
      if (j.ok) { setStatus('✓ ' + key + ' (via PC)'); return; }
    } catch (e) {
      // PC is off or unreachable — fall through
    }
  }

  // Last resort: try phone→TV WebSocket directly (will fail on HTTPS PWA
  // due to self-signed cert, but try anyway in case browser allows it)
  if (cfg && cfg.tv_ip) {
    const ok = await sendLocalKey(keyCode);
    if (ok) { setStatus('✓ ' + key + ' (direct)'); return; }
  }

  setStatus('✗ ' + key + ' — turn PC on for D-pad');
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
  const current = (await getPowerState()).toLowerCase();
  const next = current === 'on' ? 'off' : 'on';
  if (!cfg || !cfg.worker_url) { setStatus('No Worker URL'); return; }
  try {
    const r = await fetch(cfg.worker_url + '/api/power', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({state: next}),
    });
    const j = await r.json();
    if (j.ok) {
      const el = $('power-status');
      if (next === 'on') { el.textContent = 'TV ON'; el.style.color = '#40916c'; }
      else { el.textContent = 'TV OFF'; el.style.color = '#e9c46a'; }
    }
  } catch (e) { setStatus('Power error: ' + e.message); }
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

// ── Token refresh ─────────────────────────────────────────────────────
// Tries PC direct first (instant if PC is on), falls back to Worker flag
// (PC picks up next time it polls, every 60s).
async function refreshToken() {
  if (!cfg || !cfg.worker_url) { setStatus('No Worker URL'); return; }

  const oldGeneratedAt = cfg.token_fetched_at || 0;
  setStatus('Refreshing token...');

  // ── PATH 1: Try PC direct (instant if PC is on and reachable) ──────
  if (cfg.pc_url) {
    try {
      setStatus('Triggering PC refresh directly...');
      await fetch(cfg.pc_url + '/api/refresh_token', {method: 'POST'});
      console.log('[refresh] PC direct trigger sent');
    } catch (e) {
      console.log('[refresh] PC direct failed (offline?): ' + e.message);
    }
  }

  // ── PATH 2: Also set Worker flag (PC picks up if it polls) ─────────
  try {
    await fetch(cfg.worker_url + '/api/refresh_request', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({requested: true}),
    });
    console.log('[refresh] Worker flag set');
  } catch (e) {
    console.log('[refresh] Worker flag failed: ' + e.message);
  }

  setStatus('Waiting for PC to push new token...');

  // Poll Worker every 5s for up to 5 minutes (Edge takes ~1-2 min to launch)
  let attempts = 0;
  const maxAttempts = 60;  // 60 × 5s = 5 minutes
  const poll = async () => {
    attempts++;
    const ok = await fetchStateFromWorker();
    if (ok && cfg.token_fetched_at && cfg.token_fetched_at > oldGeneratedAt) {
      // New token received!
      refreshPowerStatus();
      updateTokenBanner();
      setStatus('✓ Token refreshed');
      return;
    }
    if (attempts < maxAttempts) {
      setStatus(`Waiting for PC... (${attempts * 5}s)`);
      setTimeout(poll, 5000);
    } else {
      setStatus('✗ PC did not respond in 5 min — is it on?');
    }
  };
  setTimeout(poll, 5000);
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
  if (!cfg) { $('token-status').textContent = 'no config'; return; }
  const age = cfg.token_fetched_at ? (Date.now() - cfg.token_fetched_at) / 3600000 : 999;
  const hoursLeft = Math.max(0, 24 - age);
  $('token-status').textContent = (age < 23 ? 'OK' : 'EXPIRED') + ' · ' + hoursLeft.toFixed(0) + 'h';
}

// ── Init ───────────────────────────────────────────────────────────────
async function init() {
  if (!cfg || !cfg.worker_url) { showSetup(); return; }

  // Populate sources + apps (hardcoded list — no PC needed)
  if (!cfg.apps || !cfg.sources) {
    cfg.apps = [
      {name:'Netflix',app_id:'11101200001'}, {name:'YouTube',app_id:'111299001912'},
      {name:'Prime Video',app_id:'3201910019365'}, {name:'Disney+',app_id:'3202204027038'},
      {name:'Max',app_id:'3202301029760'}, {name:'Hulu',app_id:'3201601007625'},
      {name:'Spotify',app_id:'3201606009684'}, {name:'Apple TV',app_id:'3201807016597'},
      {name:'Plex',app_id:'3201512006963'}, {name:'Samsung TV+',app_id:'11139900001'},
      {name:'Browser',app_id:'org.tizen.browser'}, {name:'Settings',app_id:'org.tizen.settings'},
    ];
    cfg.sources = [
      {name:'HDMI 1',id:'HDMI1'}, {name:'HDMI 2',id:'HDMI2'},
      {name:'HDMI 3',id:'HDMI3'}, {name:'HDMI 4',id:'HDMI4'},
      {name:'Live TV',id:'digitalTv'},
    ];
    LS.setJSON('cfg', cfg);
  }

  $('sources-grid').innerHTML = cfg.sources.map(s =>
    `<button onclick="sendSource('${s.id}','${(s.name||s.id).replace(/'/g,"\\'")}')">${s.name||s.id}</button>`
  ).join('');
  $('apps-grid').innerHTML = cfg.apps.map(a =>
    `<button onclick="sendApp('${a.app_id}','${a.name.replace(/'/g,"\\'")}')">${a.name}</button>`
  ).join('');

  // Fetch token + device info from Worker
  await ensureToken();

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
</html>"""


# ═══════════════════════════════════════════════════════════════════════════
# Entry point
# ═══════════════════════════════════════════════════════════════════════════

def _get_local_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


if __name__ == "__main__":
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)

    print("=" * 60)
    print("  Samsung TV Remote — Token Refresher + PWA Server")
    print("=" * 60)
    print()
    print(f"  Worker URL: {WORKER_URL}")
    print(f"  PC server on port {PORT}...")
    print()
    lan_ip = _get_local_ip()
    print(f"  ON YOUR PHONE (one-time install):")
    print(f"    http://{lan_ip}:{PORT}/pwa")
    print()
    print("  Phone setup:")
    print("    • Worker URL: " + WORKER_URL)
    print("    • TV IP: " + (TV_IP or "(not set)"))
    print("    • TV name: " + TV_NAME)
    print()
    print("  AFTER INSTALLING (the important part):")
    print("    • TURN PC OFF — phone works fully standalone")
    print("    • Cloud commands → Cloudflare Worker (24/7, always-on)")
    print("    • Local D-pad → phone → TV WebSocket directly (same WiFi)")
    print("    • Turn PC on briefly once per 24h to refresh token")
    print("      (it auto-pushes to Worker — phone picks it up next launch)")
    print("=" * 60)
    print()

    STATE.load()

    # Start background thread to poll Worker for refresh requests from phone
    if WORKER_URL:
        t = threading.Thread(target=_worker_refresh_poll_loop, daemon=True)
        t.start()
        print("[worker] polling for refresh requests every 60s")

    import logging
    logging.getLogger("werkzeug").setLevel(logging.ERROR)

    app.run(host=HOST, port=PORT, debug=False, threaded=True)
