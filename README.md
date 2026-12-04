# CF

Solver API Turnstile / CF-WAF / AdsLab.

## Managed Turnstile widget -> browser solver -> CF solver internal

Jika cfsolve mendeteksi Cloudflare `managed` widget (program `cf_chl_out` / orchestrator,
bukan token `1.…`), task Turnstile tidak langsung gagal. cf-rush mencoba:

1. `turnstile_browser_solver.js` — browser sungguhan via `puppeteer-real-browser`,
   render widget dengan sitekey target pada halaman stub, klik bila diminta, lalu
   baca `cf-turnstile-response`. Hasil: `solution.token` + `solution.ua`,
   `solution.source = "browser_turnstile"`.
2. `cf_waf_solver.py` — soft WAF via `curl_cffi`, lalu hard browser via
   `cf_hard_solver.js`, menghasilkan `cf_clearance` bila challenge berhasil di-clear.

Proxy tetap hanya dari payload task, bukan dari environment. Jika keduanya gagal,
endpoint mengembalikan `err.usr = "CF_MANAGED_WIDGET"` supaya client melakukan
rotasi/fallback sesuai kebijakan masing-masing.

Env opsional: `CF_BROWSER_HEADLESS=0` untuk browser headful (butuh X server/Xvfb).
Tidak ada key provider captcha di repo.

Endpoint `/solve` juga menerima payload dinamis minimal:

```json
{"domain":"example.com","sitekey":"1x00000000000000000000AA"}
```

`domain` boleh tanpa `https://`; server menambahkannya. Field lama
`{"task":{"type":"turnstile","websiteURL":"...","websiteKey":"..."}}`
tetap didukung. Untuk Turnstile, binari `cfsolve` dengan profil browser nyata
dipakai lebih dulu (maksimal dua profil), lalu browser blank-page dan CF WAF
sebagai fallback. Kirim `browserFirst: true` bila ingin membalik urutannya.

Turnstile browser solver sekarang memakai blank page + injection callback
`onloadTurnstileCallback`, hidden input `cf-response`, dan klik checkbox pada
iframe Cloudflare bila diminta. Task bisa mengirim `browserFirst: true` untuk
mencoba browser solver lebih dulu. `proxy` boleh kosong (direct) atau berisi
URL proxy HTTP/SOCKS5 ( dengan kredensial opsional ).

`GET /health` mengembalikan versi app, commit Railway, jumlah task aktif,
panjang antrean, jumlah profil, serta ketersediaan `cfsolve` dan browser runner.
Untuk menghindari `spawn EAGAIN` pada Railway, hanya satu task yang berjalan
aktif per instance (`MAX_ACTIVE=1`); task lain menunggu di antrean.

## Menjalankan binary `challenge` secara lokal

Binary `challenge` di-compiled untuk target `aarch64-linux-android` (Termux) maupun
`x86_64-unknown-linux-gnu` (Linux desktop). Dapat dijalankan dengan argumen berikut:

```sh
# Solve Turnstile widget di halaman tertentu (blank-page mode):
challenge --page https://example.com/login /tmp/out \
  --solve --sitekey 0x4AAAAAAA3a78IiE1GGrmei \
  --blank-page --fingerprint profiles/safari-26-ios.json

# Dengan proxy:
challenge --page https://example.com/login /tmp/out \
  --solve --sitekey 0x4AAAAAAA3a78IiE1GGrmei \
  --blank-page --fingerprint profiles/safari-26-ios.json \
  --proxy http://user:pass@host:port

# Tanpa proxy (direct):
challenge --page https://example.com/login /tmp/out \
  --solve --sitekey 0x4AAAAAAA3a78IiE1GGrmei \
  --blank-page --fingerprint profiles/safari-26-ios.json
```

Output akan mencetak token Turnstile atau `cf_clearance=...` saat challenge page
terdeteksi. Flag `--proxy` menerima `http://`, `https://`, `socks5://`, atau
`socks5h://`. Pastikan `ANDROID_NDK_HOME` atau target kompatibel jika dijalankan
di platform non-Android.

Catatan: binary ini memerlukan BoringSSL (vendored) dan target `aarch64-linux-android`
untuk Android, atau `aarch64-unknown-linux-gnu` untuk Linux host. Untuk Android
Termux, gunakan `export ANDROID_NDK_HOME=<path>` sebelum `cargo build` atau gunakan
binary yang sudah ada di `cfsolve.zip`.

## Mode Rust-only untuk Turnstile

Secara default (`CF_RUST_ONLY=1`), task Turnstile hanya diselesaikan oleh binary
`cfsolve` (Rust). Fallback browser Turnstile dan CF WAF tidak dijalankan. Jika
`cfsolve` gagal, endpoint langsung mengembalikan error (`CF_MANAGED_WIDGET` atau
`ERROR_CAPTCHA_UNSOLVABLE`) supaya client bisa memutuskan rotasi sendiri.

Set `CF_RUST_ONLY=0` di environment untuk mengaktifkan kembali fallback browser
dan CF WAF seperti sebelumnya. Field `browserFirst` pada payload task juga
diabaikan selama mode Rust-only aktif.

Detail lagi lihat `REFERENCE.md` section 10–11.
