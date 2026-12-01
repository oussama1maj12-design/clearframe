# Clearframe

**Protect image privacy. Optimize every pixel.**

Clearframe is a website that removes private metadata (GPS location, camera details, dates, author names…)
from JPG, PNG and WebP images, and can also compress, convert and resize them.
Content credentials (C2PA) and AI-origin markers are **never removed**.

No account, no database, no API keys. Images are processed in memory and never saved.

---

## 1. Run it on your own computer (about 5 minutes)

1. **Install Node.js 22 or newer** from https://nodejs.org (choose the "LTS" or newest version).
   Check it worked: open a terminal and type `node -v` — it should print `v22` or higher.
2. **Open a terminal in this folder** (the one containing `package.json`).
   - Windows: open the folder in File Explorer, click the address bar, type `cmd`, press Enter.
   - Mac: right-click the folder, choose "New Terminal at Folder".
3. Install the one dependency:
   ```
   npm install
   ```
4. Start the website:
   ```
   npm start
   ```
5. Open **http://localhost:3000** in your browser. Drop some photos in. Done!

Stop the server any time with `Ctrl + C`.

### Optional: change settings
Copy `.env.example` to a new file named `.env` and edit it (port, maximum file size, etc.).
Nothing in it is secret. Restart the server after changing it.

### Optional: run the automated tests
```
npm test                      # 31 fast tests of the image engine and server
npx playwright install chromium
npm run test:e2e              # drives a real browser through the whole website
```

---

## 2. Put it online (pick ONE option)

Clearframe is a normal Node.js web app. It needs a host that can **run Node.js** (not just static file hosting
such as GitHub Pages). Exact button names change over time, so follow the idea if a label looks different.

### Option A — Render.com (easiest, has a free tier)
1. Put this folder on GitHub: create a free account at github.com, click **New repository**, then upload the
   project files (everything **except** the `node_modules` folder).
2. Create a free account at render.com → **New +** → **Web Service** → connect your GitHub repository.
3. Fill in:
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
4. Under **Environment**, add `TRUST_PROXY` = `true` (Render sits in front of your app).
5. Click **Create Web Service**. After a few minutes you get a link like `https://clearframe-xxxx.onrender.com`.
   Open it and test with a photo.

Free plans have limited memory (often 512 MB) and may "sleep" when unused, so the first load can be slow.
If large images fail with an error, lower `MAX_FILE_MB` (for example to `10`) or use a paid plan.

### Option B — Railway, Fly.io, or similar
Same idea: connect the repository, start command `npm start`, set `TRUST_PROXY=true`.
A `Dockerfile` is included if the platform prefers Docker (it has not been run by the author of this guide).

### Option C — Your own server (VPS)
On Ubuntu with Node 22 installed:
```
git clone <your-repo-url> clearframe && cd clearframe
npm install --omit=dev
PORT=3000 TRUST_PROXY=true npm start
```
To keep it running after you close the terminal, use a process manager such as `pm2`
(`npm i -g pm2 && pm2 start server.js --name clearframe`), and put **nginx** or **Caddy** in front of it for HTTPS.
With Caddy, the whole config is two lines:
```
yourdomain.com {
  reverse_proxy localhost:3000
}
```
Caddy fetches and renews the HTTPS certificate for you.

---

## 3. Connect your own domain

1. **Buy a domain** from any registrar (Namecheap, Cloudflare, Porkbun, GoDaddy…).
2. In your host's dashboard (for Render: your service → **Settings → Custom Domains → Add**), type your domain,
   for example `clearframe.com` or `www.clearframe.com`.
3. The host shows you DNS records to create. In your **registrar's DNS settings**, add exactly those:
   - for `www.yourdomain.com`: a **CNAME** record pointing to the address the host gives you;
   - for the bare `yourdomain.com`: an **A** record (or ALIAS/ANAME) with the IP/value the host gives you.
4. Wait. DNS can take from a few minutes up to a few hours to spread. Then click **Verify** in the host dashboard.
5. The host issues a free HTTPS certificate automatically. Visit `https://yourdomain.com` to confirm the padlock.

On a VPS, instead point an **A record** at your server's IP address and let Caddy handle HTTPS.

---

## 3b. Before you launch publicly (recommended)

- Add a **Privacy Policy** and **Terms** page for your jurisdiction. This project does not include legal text.
- Your host (and any CDN) may keep its own access logs. Clearframe itself never logs file names or contents,
  but you should read your host's logging policy and describe it truthfully to your visitors.
- Keep the built-in limits (`MAX_FILE_MB`, `RATE_LIMIT_PER_MIN`, `MAX_CONCURRENT`) — they protect your server
  from abuse and running out of memory.
- Keep dependencies updated (`npm update`) and re-run `npm test` afterwards.

---

## How it works (for the curious)

```
server.js          Web server: serves the site, accepts uploads at POST /api/process,
                   enforces size limits, rate limits, and security headers.
src/metadata.js    Reads/removes private metadata directly in the JPEG/PNG/WebP file structure
                   (no re-encoding = lossless). Copies C2PA/JUMBF data through byte-for-byte.
src/process.js    Compress / convert / resize with the "sharp" library, plus the C2PA protection rule.
public/            The website (HTML, CSS, JavaScript, logo). public/zip.js builds the bulk .zip in your browser.
test/              Automated tests for the engine and server.
e2e/               Real-browser tests (Chromium via Playwright).
```

**No temporary files:** uploads exist only in memory during processing, so there is nothing to delete afterwards.
The only file reads in the server are the website's own files from `public/`.

---

## Important limitations (please read)

**C2PA content credentials**
- Clearframe never deletes C2PA data. If a JPG, PNG or WebP contains C2PA data or an AI-origin marker
  (IPTC "digital source type"), Clearframe will **not** compress, convert or resize it, because re-encoding the
  pixels would erase the credentials. It only removes the private metadata (GPS etc.) and tells you so.
- Even then, C2PA signatures cover the **whole file**. After removing a GPS tag, the credential data is still
  present, but a verifier may report that the file was changed after signing. Keep your original file if you
  need to prove where an image came from.
- **Tested with stand-in data only.** The automated tests use fake credential blocks placed in the correct part of
  each file format to prove they are copied through unchanged. They were **not** tested with real, cryptographically
  signed C2PA files, and signature validation was not tested. If this matters for your use, test with your own signed
  files and a C2PA verifier.
- Some tools store provenance in other formats not covered here. Clearframe recognises C2PA/JUMBF blocks and
  XMP/IPTC/PNG-text fields that mention C2PA or "digitalSourceType"/"trainedAlgorithmicMedia"-style markers.

**Other limits**
- Formats: JPG, PNG, WebP only. Animated WebP stays animated only when the output is WebP; otherwise the first frame is used.
- JPG has no transparency; transparent areas become white (the user is warned).
- PNG output is always lossless, so the quality slider does not change PNG size.
- Maximum 100 megapixels per image and `MAX_FILE_MB` (default 25 MB) per file; 30 images per batch.
- Resizing keeps proportions and never enlarges. A resize box can only shrink an image.
- "Clean + optimize" applies the camera's rotation tag to the pixels, then drops the tag. "Clean only" keeps a minimal
  rotation tag (and nothing else) so photos stay upright.
- Rate limiting is in memory and per server process; use a CDN/WAF in front of a large public site.
- Not tested: Docker image, deployment on any specific host, Safari/Firefox (browser tests ran in Chromium only),
  real phones (mobile was tested by resizing a desktop browser window).

## License
MIT
