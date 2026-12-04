const express = require("express");
const { execFile, spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");

const app = express();
const port = process.env.PORT || 3000;
app.use(express.json({ limit: "50mb" }));

// Gunakan /app/cfsolve (sesuai Dockerfile baru)
const CFSOLVE_BIN = process.env.CFSOLVE_BIN || (fs.existsSync(path.join(__dirname, "cfsolve")) ? path.join(__dirname, "cfsolve") : "/app/cfsolve");
const TASK_TIMEOUT = parseInt(process.env.TASK_TIMEOUT, 10) || 120000;
const TASKS_FILE = path.join(os.tmpdir(), "tasks.json");
const PROFILES_DIR = process.env.PROFILES_DIR || "/app/profiles";

const PYTHON_BIN = process.env.PYTHON_BIN || "python3";
const ADSLAB_RUNNER = path.join(__dirname, "adslab_runner.py");
const WAF_RUNNER = path.join(__dirname, "cf_waf_solver.py");
const BROWSER_TURNSTILE_RUNNER = path.join(__dirname, "turnstile_browser_solver.js");

// Railway Free/Hobby punya batas proses relatif ketat. Dua task aktif bisa
// memicu spawn EAGAIN saat cfsolve + browser + python WAF jalan bersamaan.
const MAX_ACTIVE = 1;
const MAX_QUEUE = 8;
const APP_VERSION = "2026-11-26.7";

// Mode Rust-only: binary cfsolve adalah satu-satunya solver Turnstile.
// Fallback browser/WAF tidak dijalankan. Set CF_RUST_ONLY=0 untuk
// mengaktifkan kembali fallback lama.
const RUST_ONLY = process.env.CF_RUST_ONLY !== "0";

// Browser Turnstile solver memakai Chromium; jalankan satu per satu agar tidak
// saling berebut memori/CPU di container Railway.
let browserTurnstileChain = Promise.resolve();

let activeTasks = 0;
const queue = [];

let PROFILES = [];
function _loadProfiles(dir) {
    try {
        const dirs = fs.readdirSync(dir, { withFileTypes: true })
            .filter(dirent => dirent.isDirectory()).map(dirent => dirent.name).sort();
        for (const d of dirs) {
            const mainJsonPath = path.join(dir, d, "main.json");
            if (fs.existsSync(mainJsonPath)) PROFILES.push(mainJsonPath);
        }
    } catch (e) { /* ignore */ }
}
_loadProfiles(PROFILES_DIR);
if (PROFILES.length === 0) _loadProfiles(path.join(__dirname, "profiles"));
if (PROFILES.length === 0) {
    console.error("Gagal baca profil: tidak ada profile valid di", PROFILES_DIR, "atau ./profiles");
    PROFILES.push(path.join(__dirname, "profiles", "iphone-13", "main.json"));
}

// WAF: prioritaskan profil yang cenderung lebih kompatibel dengan challenge saat ini.
// (probe/collector dapat berubah; urutan ini bisa diperbarui setelah capture profil baru)
const WAF_PROFILES = [...PROFILES].sort((a, b) => {
    const score = (p) => {
        const n = path.basename(path.dirname(p)).toLowerCase();
        if (n.includes("safari-26")) return 0;
        if (n.includes("iphone-13") || n.includes("iphone-14")) return 1;
        if (n.includes("safari") || n.includes("chrome")) return 2;
        return 3;
    };
    return score(a) - score(b);
});

let profileIndex = 0;
let wafProfileIndex = 0;
function getNextProfile() {
    const prof = PROFILES[profileIndex];
    profileIndex = (profileIndex + 1) % PROFILES.length;
    return prof;
}
function getNextWafProfile() {
    const list = WAF_PROFILES.length ? WAF_PROFILES : PROFILES;
    const prof = list[wafProfileIndex % list.length];
    wafProfileIndex = (wafProfileIndex + 1) % list.length;
    return prof;
}

function getProfileUa(profilePath, fallbackUa) {
    try {
        const raw = JSON.parse(fs.readFileSync(profilePath, "utf8"));
        const headers = raw && raw.transport && raw.transport.headers;
        const ua = headers && (headers["User-Agent"] || headers["user-agent"] || headers.USER_AGENT);
        if (ua) return String(ua);
    } catch (e) { /* ignore */ }
    return fallbackUa || null;
}

function redactSecrets(text, secrets = []) {
    let out = String(text == null ? "" : text);
    for (const value of secrets) {
        if (value) out = out.split(String(value)).join("***");
    }
    return out
        .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi, "$1***@")
        .slice(0, 500);
}

let tasks = {};
if (fs.existsSync(TASKS_FILE)) {
    try {
        const loaded = JSON.parse(fs.readFileSync(TASKS_FILE, "utf8")) || {};
        // Task pending tidak punya job aktif lagi setelah restart; jangan biarkan
        // mereka mengisi antrean/status selamanya.
        tasks = Object.fromEntries(Object.entries(loaded).filter(([, t]) => t && t.status !== "pending"));
    } catch (e) {}
}
function saveTasks() { try { fs.writeFileSync(TASKS_FILE, JSON.stringify(tasks, null, 2)); } catch (e) {} }

function runCfsolve(pageUrl, { proxy, sitekey, action, cdata, blankPage, mode, profilePath, ua, timeoutMs, httpTimeoutSec } = {}) {
    return new Promise((resolve, reject) => {
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "cfsolve-"));
        const args = ["--page", pageUrl, workDir, "--solve", "--fingerprint", profilePath];

        if (proxy) args.push("--proxy", proxy);
        if (mode === "turnstile" && sitekey) {
            args.push("--sitekey", sitekey);
            if (blankPage) args.push("--blank-page");
            if (action) args.push("--action", action);
            if (cdata) args.push("--cdata", cdata);
        }

        const childEnv = { ...process.env };
        if (httpTimeoutSec) {
            childEnv.CFSOLVE_HTTP_TIMEOUT_SECS = String(httpTimeoutSec);
            // Hanya WAF yang mengirim httpTimeoutSec: jangan biarkan proxy env
            // menimpa proxy dari payload task (turnstile/adslab tidak berubah).
            for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
                delete childEnv[key];
            }
        }
        execFile(CFSOLVE_BIN, args, { timeout: timeoutMs || TASK_TIMEOUT, maxBuffer: 1024 * 1024, env: childEnv }, (err, stdout, stderr) => {
            try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}

            const rawStdout = (stdout || "").toString().trim();
            const rawStderr = (stderr || "").toString().trim();
            if (err) {
                const rawErr = (rawStderr || rawStdout || err.message || "cfsolve failed").toString();
                const lines = rawErr.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
                let shortErr = lines.length ? lines[lines.length - 1] : "cfsolve failed";
                if (shortErr.includes("VM: function")) {
                    shortErr = lines.find(l => l && !l.includes("VM: function")) || "Gagal menyelesaikan (CF Error)";
                }
                const detail = lines.slice(-3).join(" | ").slice(0, 350);
                // Managed widget/challenge orchestrator cannot yield a cf-turnstile-response
                // token. Flag it so callers can switch to a fallback solver immediately.
                const managedWidget = /(_cf_chl_opt|cloudflare-challenge|cfChlOut|cfChlOutS|frMd|challenge did not complete after the interaction POST|POST returned HTTP 200 OK|Third response:\s*not complete|program strings)/i.test(rawErr);
                const failure = new Error(detail || shortErr);
                failure.cfManagedWidget = managedWidget;
                return reject(failure);
            }

            const out = rawStdout;
            if (!out) return reject(new Error(rawStderr ? rawStderr.split(/\r?\n/).pop().slice(0, 350) : "Empty output dari cfsolve"));

            const lines = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
            const cfLine = [...lines].reverse().find(l => l.startsWith("cf_clearance="));
            if (cfLine) return resolve({ cf_clearance: cfLine.split("=", 2)[1].trim() });
            if (out.startsWith("cf_clearance=")) return resolve({ cf_clearance: out.split("=", 2)[1].trim() });
            return resolve({ token: lines.length ? lines[lines.length - 1] : out });
        });
    });
}

function runAdslab({ sitekey, siteurl, subId, proxy, cookies, ua } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(PYTHON_BIN, [ADSLAB_RUNNER], {
            cwd: __dirname, env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
            stdio: ["pipe", "pipe", "pipe"]
        });
        let stdout = "", stderr = "", settled = false;
        let timer = setTimeout(() => { if(!settled) child.kill("SIGKILL"); }, TASK_TIMEOUT);
        const finish = (handler, value) => { if (settled) return; settled = true; clearTimeout(timer); handler(value); };

        child.stdout.on("data", c => { stdout += c.toString(); console.log(`[Py] ${c.toString().trim()}`); });
        child.stderr.on("data", c => { stderr += c.toString(); console.error(`[Py-Err] ${c.toString().trim()}`); });
        child.on("error", err => finish(reject, err));
        child.on("close", () => {
            try {
                const parsed = JSON.parse(stdout.trim().split("\n").pop());
                if (parsed.ok) finish(resolve, { token: parsed.token });
                else finish(reject, new Error(parsed.error || "AdsLab failed"));
            } catch (e) { finish(reject, new Error(stderr.trim().split("\n").pop() || "Invalid JSON AdsLab")); }
        });
        child.stdin.end(JSON.stringify({ task: { websiteKey: sitekey, websiteURL: siteurl, subId: subId, proxy: proxy, cookies: cookies, ua: ua } }));
    });
}

function runCfWaf({ siteurl, proxy, cookies, ua, timeoutMs, forceHard } = {}) {
    return new Promise((resolve, reject) => {
        const childEnv = { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" };
        // WAF: proxy hanya dari payload task, jangan biarkan env override.
        for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
            delete childEnv[key];
        }
        const child = spawn(PYTHON_BIN, [WAF_RUNNER], {
            cwd: __dirname, env: childEnv,
            stdio: ["pipe", "pipe", "pipe"]
        });
        let stdout = "", stderr = "", settled = false;
        let timer = setTimeout(() => { if(!settled) child.kill("SIGKILL"); }, timeoutMs || TASK_TIMEOUT);
        const finish = (handler, value) => { if (settled) return; settled = true; clearTimeout(timer); handler(value); };

        child.stdout.on("data", c => { stdout += c.toString(); });
        child.stderr.on("data", c => { stderr += c.toString(); console.error(`[WAF-Py-Err] ${redactSecrets(c.toString().trim(), [proxy, cookies])}`); });
        child.on("error", err => finish(reject, err));
        child.on("close", () => {
            try {
                const lines = stdout.trim().split("\n");
                const lastLine = lines[lines.length - 1];
                const parsed = JSON.parse(lastLine);
                if (parsed.ok) finish(resolve, { cf_clearance: parsed.token, ua: parsed.ua, type: parsed.type });
                else finish(reject, new Error(parsed.error || "CF WAF failed"));
            } catch (e) { 
                finish(reject, new Error(`Python Error: ${stderr || stdout}`)); 
            }
        });
        child.stdin.end(JSON.stringify({ task: { websiteURL: siteurl, proxy: proxy, cookies: cookies, ua: ua, forceHard: !!forceHard } }));
    });
}

// Browser-based Turnstile solver: dipakai saat cfsolve mendeteksi managed widget.
// Layanan captcha berbayar memakai browser sungguhan + closed-shadow click, bukan
// emulasi payload HTTP seperti cfsolve.
function runBrowserTurnstile({ websiteUrl, sitekey, action, cdata, userAgent, proxy, timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BROWSER_TURNSTILE_RUNNER], {
            cwd: __dirname,
            stdio: ["pipe", "pipe", "pipe"],
            detached: true
        });
        let stdout = "", stderr = "", settled = false;
        const budget = Math.max(30000, timeoutMs || TASK_TIMEOUT);
        const timer = setTimeout(() => {
            if (settled) return;
            try { process.kill(-child.pid, "SIGKILL"); }
            catch (_) { try { child.kill("SIGKILL"); } catch (_) {} }
            finish(reject, new Error("Browser Turnstile timeout"));
        }, budget + 15000);
        const finish = (handler, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            handler(value);
        };
        child.stdout.on("data", c => { stdout += c.toString(); });
        child.stderr.on("data", c => {
            const line = redactSecrets(c.toString().trim(), [proxy]).slice(0, 300);
            if (line) console.error(`[TS-Browser-Err] ${line}`);
        });
        child.on("error", err => finish(reject, err));
        child.on("close", () => {
            try {
                const lines = stdout.trim().split("\n").filter(Boolean);
                const parsed = JSON.parse(lines[lines.length - 1]);
                if (parsed.ok && parsed.token) {
                    finish(resolve, { token: parsed.token, ua: parsed.user_agent || null });
                } else {
                    finish(reject, new Error(parsed.error || "Browser Turnstile failed"));
                }
            } catch (e) {
                finish(reject, new Error(stderr.trim().split("\n").pop() || "Invalid JSON Browser Turnstile"));
            }
        });
        child.stdin.end(JSON.stringify({
            websiteURL: websiteUrl,
            websiteKey: sitekey,
            action: action,
            cdata: cdata,
            userAgent: userAgent,
            proxy: proxy,
            timeoutMs: budget
        }));
    });
}

function runBrowserTurnstileSerialized(opts) {
    const job = browserTurnstileChain.then(
        () => runBrowserTurnstile(opts),
        () => runBrowserTurnstile(opts)
    );
    browserTurnstileChain = job.catch(() => {});
    return job;
}

function processQueue() {
    while (activeTasks < MAX_ACTIVE && queue.length > 0) {
        const taskJob = queue.shift();
        activeTasks++;
        taskJob.run().finally(() => { activeTasks--; setImmediate(processQueue); });
    }
}

app.get("/health", (_req, res) => res.json({
    ok: true,
    version: APP_VERSION,
    commit: process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GITHUB_SHA || null,
    pid: process.pid,
    activeTasks,
    queued: queue.length,
    profiles: PROFILES.length,
    cfsolve: fs.existsSync(CFSOLVE_BIN),
    browserRunner: fs.existsSync(BROWSER_TURNSTILE_RUNNER),
    maxActive: MAX_ACTIVE,
}));

const solveHandler = async (req, res) => {
    const body = req.body || {};
    if (body.taskId && tasks[body.taskId]) return res.json(tasks[body.taskId]);
    // Terima dua bentuk payload:
    //   {"task":{...}}   dan   {"domain":"...","sitekey":"..."}
    const task = (body.task && typeof body.task === "object") ? body.task : body;
    const type = String(task.type || "turnstile").toLowerCase();
    const isAdslab = type.includes("ads") || type.includes("alcaptcha") || type.includes("adslab");
    const isWaf = type === "cfwaf" || type === "cfwaftask" || type === "waf" || type.includes("interstitial") || type.includes("cfwaf");
    // Proxy HANYA dari payload task — env tidak lagi menimpa (membersihkan alur python)
    const proxy = String(task.proxy || "").trim();
    const cookies = task.cookies || "";
    const ua = task.ua || task.userAgent || "";  // NEW: accept UA from task or session
    const rawSite = (task.websiteURL || task.websiteUrl || task.siteurl
        || task.pageUrl || task.url || task.domain || task.site || task.host || "").trim();
    let websiteUrl = rawSite;
    if (websiteUrl && !/^https?:\/\//i.test(websiteUrl)) {
        websiteUrl = "https://" + websiteUrl.replace(/^\/+/, "");
    }
    const sitekey = String(task.websiteKey || task.siteKey || task.sitekey || task.key || "").trim();
    const timeoutMs = Math.max(30000, parseInt(task.timeout || process.env.TASK_TIMEOUT || TASK_TIMEOUT, 10) || TASK_TIMEOUT);

    if (queue.length >= MAX_QUEUE) return res.status(429).json({ status: "error", err: { usr: "QUEUE_FULL" } });
    if (!websiteUrl) return res.status(400).json({ status: "error", error: "Missing websiteUrl/domain", err: { usr: "ERROR_BAD_PARAMETERS" } });
    if (type.includes("turnstile") && !sitekey) return res.status(400).json({ status: "error", error: "Missing websiteKey/sitekey", err: { usr: "ERROR_BAD_PARAMETERS" } });

    const taskId = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const selectedProfile = (isAdslab || isWaf) ? null : getNextProfile();
    const profileName = selectedProfile ? path.basename(path.dirname(selectedProfile)) : type;

    tasks[taskId] = { status: "pending", taskId };
    saveTasks();

    res.json({ taskId, status: "pending" });
    console.log(`[TASK] ${taskId} masuk antrean. Tipe: ${profileName} type=${type || "cf"} url=${websiteUrl}`);

    const taskJob = {
        run: async () => {
            try {
                let solution;
                if (isAdslab) {
                    solution = await runAdslab({
                        sitekey: sitekey,
                        siteurl: websiteUrl,
                        subId: task.subId || task.subid || "widget_user",
                        proxy: proxy, cookies: cookies, ua: ua
                    });
                } else if (isWaf) {
                    let wafPrimaryErr = null;
                    // Client SF menunggu ~170s; pakai budget khusus WAF agar attempt
                    // pertama punya waktu lebih panjang dari timeout HTTP default cfsolve.
                    const wafBudgetMs = Math.min(160000, Math.max(timeoutMs, task.timeout ? timeoutMs : 150000));
                    const wafDeadline = Date.now() + wafBudgetMs;
                    // Sisiskan waktu untuk Python WAF solver bila binary gagal total (default SF ~170s).
                    const pythonReserveMs = Math.min(30000, Math.max(5000, Math.floor(wafBudgetMs * 0.2)));
                    const binaryDeadline = Date.now() + Math.max(10000, wafBudgetMs - pythonReserveMs);
                    // CF/CF-WAF: binary diprioritaskan. Rotasi profil bila attempt pertama
                    // timeout, lalu kembalikan UA profil yang dipakai cfsolve karena
                    // cf_clearance terikat pada UA + IP yang sama.
                    if (fs.existsSync(CFSOLVE_BIN) && task.wafSolver !== "python") {
                        const maxAttempts = Math.max(1, Math.min(2, PROFILES.length));
                        const attemptBudgets = [90000, 30000];
                        for (let attempt = 0; attempt < maxAttempts && Date.now() < binaryDeadline - 10000; attempt++) {
                            const remaining = binaryDeadline - Date.now() - 3000;
                            if (remaining < 20000) break;
                            const attemptTimeout = Math.min(attemptBudgets[attempt] || 30000, Math.max(20000, remaining));
                            const httpTimeoutSec = Math.max(20, Math.min(180, Math.floor(attemptTimeout / 1000) - 3));
                            const prof = getNextWafProfile();
                            const wafProfileName = path.basename(path.dirname(prof));
                            try {
                                const result = await runCfsolve(websiteUrl, {
                                    proxy, sitekey: sitekey, action: task.action,
                                    cdata: task.cdata, blankPage: task.blankPage, mode: "challenge",
                                    profilePath: prof, ua, timeoutMs: attemptTimeout, httpTimeoutSec
                                });
                                if (result && result.cf_clearance) {
                                    solution = {
                                        cf_clearance: result.cf_clearance,
                                        ua: getProfileUa(prof, ua),
                                        type: "cfsolve",
                                        profile: wafProfileName,
                                        attempts: attempt + 1
                                    };
                                    break;
                                }
                                throw new Error(result && result.token ? `unexpected cfsolve output: ${String(result.token).slice(0, 220)}` : "cfsolve returned no cf_clearance");
                            } catch (e) {
                                wafPrimaryErr = e;
                                const emsg = redactSecrets(e.message, [proxy]);
                                console.log(`[WAF] cfsolve attempt ${attempt + 1}/${maxAttempts} (${wafProfileName}) gagal: ${emsg}`);
                                const raw = String(e.message || e || "");
                                const proxyConnectErr = /tunnel error|failed to create underlying connection|tcp connect error|failed to connect to proxy|proxy connect|connection refused|network is unreachable|no route to host|host unreachable|os error 11[013]|os error 101/i.test(raw);
                                if (proxyConnectErr) {
                                    console.log(`[WAF] proxy/connectivity error terdeteksi; hentikan rotasi profil`);
                                    break;
                                }
                            }
                        }
                    }
                    if (!solution) {
                        // Python WAF solver tetap sebagai cadangan bila binary tidak tersedia/gagal total.
                        solution = await runCfWaf({
                            siteurl: websiteUrl,
                            proxy: proxy, cookies: cookies, ua: ua,
                            timeoutMs: Math.max(10000, wafDeadline - Date.now())
                        });
                        if (wafPrimaryErr && solution && typeof solution === "object") {
                            solution.cfsolve_fallback_error = redactSecrets(wafPrimaryErr.message || wafPrimaryErr, [proxy, cookies]);
                        }
                    }
                } else {
                    // Opsional: browser solver lebih dulu untuk Turnstile. Berguna saat
                    // Railway IP kena managed widget dan cfsolve selalu salah kelas.
                    const browserFirst = !RUST_ONLY && type === "turnstile" && (
                        task.browserFirst === true || task.browserFirst === 1
                        || String(task.browserFirst) === "1"
                        || process.env.TURNSTILE_BROWSER_FIRST === "1");
                    let browserFirstTried = false;
                    if (browserFirst) {
                        browserFirstTried = true;
                        try {
                            const br = await runBrowserTurnstileSerialized({
                                websiteUrl,
                                sitekey: sitekey,
                                action: task.action,
                                cdata: task.cdata,
                                userAgent: ua,
                                proxy: proxy,
                                timeoutMs: Math.max(60000, timeoutMs)
                            });
                            solution = {
                                token: br.token,
                                ua: br.ua,
                                source: "browser_turnstile",
                            };
                            console.log(`[SUKSES] Task ${taskId}: browser Turnstile first berhasil`);
                        } catch (be) {
                            console.log(`[CF] Task ${taskId}: browser-first gagal: ${redactSecrets(be.message, [proxy, cookies]).slice(0, 200)}; lanjut cfsolve`);
                        }
                    }
                    let result = null;
                    if (!solution) {
                    try {
                        // Turnstile: binari cfsolve memakai browser + fingerprint profile
                        // nyata. Coba dua profile sebelum jatuh ke browser solver.
                        const rushAttempts = type === "turnstile"
                            ? Math.min(2, Math.max(1, PROFILES.length)) : 1;
                        for (let attempt = 0; attempt < rushAttempts; attempt++) {
                            const prof = type === "turnstile" ? getNextProfile() : selectedProfile;
                            result = await runCfsolve(websiteUrl, {
                                proxy, sitekey: sitekey, action: task.action,
                                cdata: task.cdata, blankPage: task.blankPage, mode: type,
                                profilePath: prof, ua: ua, timeoutMs
                            });
                            if (type === "turnstile" && result && result.token) {
                                solution = {
                                    token: result.token,
                                    ua: getProfileUa(prof, ua),
                                    source: "cfsolve",
                                    profile: path.basename(path.dirname(prof)),
                                    attempts: attempt + 1,
                                };
                                break;
                            }
                            if (type !== "turnstile") break;
                        }
                    } catch (e) {
                        // Cloudflare bisa mengubah mode widget kapan saja. Jangan batasi
                        // browser solver hanya pada pola managed lama: setiap kegagalan
                        // cfsolve turnstile harus dicoba dengan browser sungguhan dulu.
                        if (type !== "turnstile") throw e;
                        const managedErr = redactSecrets(e.message, [proxy, cookies]).slice(0, 300);
                        if (RUST_ONLY) {
                            console.log(`[CF] Task ${taskId}: cfsolve gagal di rust-only mode; fallback dimatikan`);
                            const wrapped = new Error(`cfsolve gagal (rust-only): ${managedErr}`);
                            wrapped.cfManagedWidget = Boolean(e.cfManagedWidget);
                            wrapped.cfSolverFailed = true;
                            throw wrapped;
                        }
                        let browserErr = null;
                        if (browserFirstTried) {
                            browserErr = new Error("browser-first already failed");
                            console.log(`[CF] Task ${taskId}: cfsolve gagal dan browser-first sudah dicoba; langsung CF WAF`);
                        } else {
                            console.log(`[CF] Task ${taskId}: cfsolve gagal (${e.cfManagedWidget ? "managed widget" : "mode unknown"}), coba browser Turnstile solver`);
                            try {
                                const br = await runBrowserTurnstileSerialized({
                                    websiteUrl,
                                    sitekey: sitekey,
                                    action: task.action,
                                    cdata: task.cdata,
                                    userAgent: ua,
                                    proxy: proxy,
                                    timeoutMs: Math.max(60000, timeoutMs)
                                });
                                solution = {
                                    token: br.token,
                                    ua: br.ua,
                                    source: "browser_turnstile",
                                    cfsolve_error: managedErr
                                };
                                console.log(`[SUKSES] Task ${taskId}: token Turnstile dari browser solver`);
                            } catch (be) {
                                browserErr = be;
                                console.log(`[CF] Task ${taskId}: browser Turnstile gagal: ${redactSecrets(be.message, [proxy, cookies]).slice(0, 200)}; coba CF WAF`);
                            }
                        }

                        if (!solution) {
                            let cf = null;
                            try {
                                cf = await runCfWaf({
                                    siteurl: websiteUrl,
                                    proxy: proxy, cookies: cookies, ua: ua,
                                    timeoutMs: Math.max(30000, timeoutMs), forceHard: true
                                });
                            } catch (ce) {
                                const detail = [
                                    browserErr ? `browser:${redactSecrets(browserErr.message, [proxy, cookies]).slice(0, 120)}` : null,
                                    `cf:${redactSecrets(ce.message, [proxy, cookies]).slice(0, 160)}`
                                ].filter(Boolean).join("; ");
                                const wrapped = new Error(`managed widget; solver gagal: ${detail}`);
                                wrapped.cfManagedWidget = true;
                                wrapped.cfSolverFailed = true;
                                throw wrapped;
                            }
                            if (!cf || !cf.cf_clearance || cf.type === "none") {
                                const wrapped = new Error(`managed widget; CF solver tidak menemukan challenge (${cf ? cf.type : "no_result"})`);
                                wrapped.cfManagedWidget = true;
                                wrapped.cfSolverNoChallenge = true;
                                throw wrapped;
                            }
                            solution = {
                                cf_clearance: cf.cf_clearance,
                                ua: cf.ua || null,
                                type: cf.type || "managed_cf",
                                source: "cf_waf",
                                cfsolve_error: managedErr
                            };
                        }
                    }
                    }
                    if (!solution) {
                        if (type === "turnstile") {
                            if (!result || !result.token) throw new Error("cfsolve returned no turnstile token");
                            solution = { token: result.token };
                        } else {
                            if (!result || !result.cf_clearance) {
                                throw new Error(result && result.token ? `unexpected cfsolve output: ${String(result.token).slice(0, 220)}` : "cfsolve returned no cf_clearance");
                            }
                            solution = { cf_clearance: result.cf_clearance, profile: profileName };
                        }
                    }
                }
                tasks[taskId] = { status: "ready", taskId, solution };
                console.log(`[SUKSES] Task ${taskId} selesai (${type || profileName})`);
            } catch (err) {
                const safeErr = redactSecrets(err.message, [proxy, cookies]);
                const usr = err.cfManagedWidget ? "CF_MANAGED_WIDGET" : "ERROR_CAPTCHA_UNSOLVABLE";
                const hint = err.cfManagedWidget
                    ? "Cloudflare served a managed challenge widget; browser solver dan CF solver tidak menghasilkan token"
                    : undefined;
                tasks[taskId] = { status: "error", taskId, err: { usr, api: safeErr, ...(hint ? { hint } : {}) } };
                console.log(`[GAGAL] Task ${taskId} (${type || profileName}): ${safeErr}`);
            } finally {
                saveTasks();
                setTimeout(() => { delete tasks[taskId]; saveTasks(); }, 60000);
            }
        }
    };

    queue.push(taskJob);
    processQueue();
};

app.post("/solve", solveHandler);
app.post("/solve/adslab", solveHandler);

app.listen(port, "0.0.0.0", () => {
    console.log(`🚀 Server berjalan di port ${port}`);
    console.log(`Profil terdeteksi: ${PROFILES.length}`);
});
