import puppeteer, { type Browser } from "@cloudflare/puppeteer";
// Generated at build time by scripts/embed.mjs: every theme's raw HTML plus a
// single copy of the base64 fonts and photo, which are spliced into a theme
// right before it is served or rendered (see themeHtml).
import BUNDLE, { type EmbeddedTheme } from "../themes.embedded.json";
import { acquireBrowser, BrowserUnavailable } from "./launch";

const CHATWOOT_BASE_URL = "https://support.aswincloud.com";
// aswincloud.com inbox — see the note by chatWidget below.
const CHATWOOT_WEBSITE_TOKEN = "A2f18JGY7uLahTifqxi74Ncd";

interface Env {
  BROWSER: Fetcher;
  PDF_CACHE: KVNamespace;
}

const PDF_FILENAME = "Aswin_Resume.pdf";
const RESUME_TITLE = "Aswin — Senior Software Engineer · Resume";
const THEMES_PREFIX = "/themes";

const THEMES: EmbeddedTheme[] = BUNDLE.themes;
const DEFAULT_THEME = THEMES.find((t) => t.isDefault) ?? THEMES[0];
const THEME_BY_ID = new Map(THEMES.map((t) => [t.id, t]));

// Brand favicon: gold "A" monogram on a rounded navy tile (matches the default
// theme's #16215a / #c9a86b palette). Inlined as a data-URI in <head> and also
// served at /favicon.ico for clients that request it directly.
const FAVICON_SVG =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
  `<rect width="64" height="64" rx="14" fill="#16215a"/>` +
  `<text x="32" y="45" font-family="Arial,Helvetica,sans-serif" font-size="40"` +
  ` font-weight="700" text-anchor="middle" fill="#c9a86b">A</text></svg>`;

// URL paths for a theme. The default theme keeps the historical root URLs so
// existing links (and the README) stay valid; every other theme lives under
// /themes/<id>.
function pagePath(t: EmbeddedTheme): string {
  return t.isDefault ? "/" : `${THEMES_PREFIX}/${t.id}`;
}
function pdfPath(t: EmbeddedTheme): string {
  return t.isDefault ? `/${PDF_FILENAME}` : `${THEMES_PREFIX}/${t.id}/${PDF_FILENAME}`;
}

// A theme with the @font-face rules injected ahead of its <style> and the
// photo reference pointed at `photoSrc`. The rules go in a <style> element of
// their own: CSS only honours an @import that comes before every other rule in
// its sheet, so prepending them to the theme's own sheet silently switched off
// the Google Fonts @import that half the themes open with.
function splice(t: EmbeddedTheme, photoSrc: string): string {
  return t.html
    .replace("<style>", `<style>${BUNDLE.fontFaceCss}</style><style>`)
    .split('src="photo.jpg"')
    .join(`src="${photoSrc}"`);
}

// The fully self-contained HTML for a theme, photo inlined as a data URI. This
// is what Browser Run prints and what the PDF cache key is derived from.
// Themes carry no <title> of their own (the web pages get one from webPage), so
// one is added here: Chromium copies it into the PDF's document title, which is
// what a PDF viewer's tab and window show — without it that reads "about:blank".
// Memoised per isolate — the photo is ~1.6 MB base64, so this is not free, but
// it is done once per theme.
const renderable = new Map<string, string>();
function themeHtml(t: EmbeddedTheme): string {
  let html = renderable.get(t.id);
  if (html === undefined) {
    html = splice(t, BUNDLE.photoDataUri).replace("<head>", `<head><title>${escapeHtml(RESUME_TITLE)}</title>`);
    renderable.set(t.id, html);
  }
  return html;
}

function hex(digest: ArrayBuffer, bytes: number): string {
  return [...new Uint8Array(digest)]
    .slice(0, bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// The photo as its own resource for the web pages. Inlining it made every page
// view — and every theme switch — a ~1.7 MB download; served from a
// content-hashed URL it is fetched once and cached for good, and the pages
// themselves shrink to a few tens of KB. The pages get the web-sized copy when
// the bundle has one (~40 KB instead of ~1.2 MB; they show it at a couple of
// hundred pixels). PDF rendering still uses the full-size inlined original via
// themeHtml, so nothing changes there.
const ASSETS_PREFIX = "/assets/";
const PHOTO_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg" };
interface PhotoAsset {
  path: string;
  mime: string;
  bytes: Uint8Array<ArrayBuffer>;
}
let photo: Promise<PhotoAsset> | undefined;
function photoAsset(): Promise<PhotoAsset> {
  photo ??= (async () => {
    // "data:<mime>;base64,<payload>" — written by scripts/embed.mjs.
    const uri = BUNDLE.webPhotoDataUri ?? BUNDLE.photoDataUri;
    const comma = uri.indexOf(",");
    const mime = uri.slice("data:".length, uri.indexOf(";"));
    const bin = atob(uri.slice(comma + 1));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const hash = hex(await crypto.subtle.digest("SHA-256", bytes), 8);
    return { path: `${ASSETS_PREFIX}photo-${hash}.${PHOTO_EXT[mime] ?? "img"}`, mime, bytes };
  })();
  return photo;
}

// Short, stable content hash of a theme's final HTML → cache key. A resume
// edit changes the HTML → new key → transparent re-render.
const hashes = new Map<string, Promise<string>>();
function contentHash(t: EmbeddedTheme): Promise<string> {
  let p = hashes.get(t.id);
  if (!p) {
    p = crypto.subtle
      .digest("SHA-256", new TextEncoder().encode(themeHtml(t)))
      .then((digest) => hex(digest, 8));
    hashes.set(t.id, p);
  }
  return p;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// One fresh browser per render; see src/launch.ts for the waiting policy.
function launchBrowser(env: Env): Promise<Browser> {
  return acquireBrowser<Browser>({
    limits: () => puppeteer.limits(env.BROWSER).catch(() => undefined),
    launch: () => puppeteer.launch(env.BROWSER),
    sleep,
    now: Date.now,
  });
}

interface RenderedPdf {
  pdf: Uint8Array;
  // True when something the theme asked for did not load (in practice: the
  // Google Fonts some themes @import), i.e. the PDF is readable but printed in
  // fallback fonts.
  degraded: boolean;
}

async function renderPdf(env: Env, t: EmbeddedTheme): Promise<RenderedPdf> {
  const browser = await launchBrowser(env);
  try {
    const page = await browser.newPage();
    const failed: string[] = [];
    // data: URLs are the inlined fonts and photo; only network fetches count.
    const note = (url: string, why: string) => {
      if (!url.startsWith("data:")) failed.push(`${why} ${url.slice(0, 120)}`);
    };
    page.on("requestfailed", (req) => note(req.url(), req.failure()?.errorText ?? "failed"));
    page.on("response", (res) => {
      if (res.status() >= 400) note(res.url(), String(res.status()));
    });
    // Let inline data: URLs — and the Google Fonts @import some themes use —
    // settle before printing. Puppeteer 25 dropped networkidle* from
    // setContent, so wait for load, then network idle, then font readiness.
    await page.setContent(themeHtml(t), { waitUntil: "load" });
    await page
      .waitForNetworkIdle({ idleTime: 500, timeout: 10_000 })
      .catch(() => failed.push("network still busy after 10s"));
    await page.evaluate("document.fonts.ready.then(() => true)");
    const pdf = await page.pdf({
      printBackground: true,
      preferCSSPageSize: true, // honor the theme's @page{ size:A4; margin:0 }
    });
    if (failed.length) {
      console.log(JSON.stringify({ msg: "pdf rendered without all resources", theme: t.id, failed: failed.slice(0, 5) }));
    }
    return { pdf, degraded: failed.length > 0 };
  } finally {
    // Close, never merely disconnect: an open browser keeps consuming the
    // account's daily browser-time budget until it times out.
    await browser.close().catch(() => undefined);
  }
}

// A render is normally cached for good: its key is the theme's content hash,
// so it is only ever replaced by an edit. A degraded one (see RenderedPdf) must
// not be pinned like that — a single Google Fonts hiccup would otherwise ship
// the fallback-font PDF until the theme is next edited. It is kept for a few
// hours, so a lasting outage costs a handful of renders a day rather than one
// per request, and is then rendered afresh.
const DEGRADED_TTL_S = 6 * 60 * 60;
interface PdfMeta {
  degraded?: boolean;
}

async function getPdf(env: Env, ctx: ExecutionContext, t: EmbeddedTheme): Promise<RenderedPdf> {
  const key = `pdf:${await contentHash(t)}`;
  const cached = await env.PDF_CACHE.getWithMetadata<PdfMeta>(key, "arrayBuffer");
  if (cached.value) return { pdf: new Uint8Array(cached.value), degraded: cached.metadata?.degraded === true };

  const rendered = await renderPdf(env, t);
  // Persist without blocking the response.
  ctx.waitUntil(
    rendered.degraded
      ? env.PDF_CACHE.put(key, rendered.pdf, { expirationTtl: DEGRADED_TTL_S, metadata: { degraded: true } satisfies PdfMeta })
      : env.PDF_CACHE.put(key, rendered.pdf),
  );
  return rendered;
}

const REVALIDATE = "public, max-age=60, must-revalidate";

// Does the request's If-None-Match cover `etag`? The header is a list, may be
// "*", and intermediaries (Cloudflare's compression among them) hand our tags
// back in weak form — W/"…" — so an exact string compare misses most real
// revalidations. If-None-Match uses weak comparison (RFC 9110 §13.1.2).
function etagMatches(request: Request, etag: string): boolean {
  const header = request.headers.get("if-none-match");
  if (!header) return false;
  return header.split(",").some((raw) => {
    const tag = raw.trim();
    return tag === "*" || tag === etag || tag === `W/${etag}`;
  });
}

function notModified(etag: string): Response {
  return new Response(null, { status: 304, headers: { etag, "cache-control": REVALIDATE } });
}

// Resolve a request path to (theme, kind). Returns null for anything that is
// not a theme route.
function route(path: string): { theme: EmbeddedTheme; kind: "page" | "pdf" } | null {
  if (path === "/" || path === "/index.html") return { theme: DEFAULT_THEME, kind: "page" };
  if (path === `/${PDF_FILENAME}`) return { theme: DEFAULT_THEME, kind: "pdf" };

  if (!path.startsWith(`${THEMES_PREFIX}/`)) return null;
  const rest = path.slice(THEMES_PREFIX.length + 1).replace(/\/$/, "");
  const [id, file, ...extra] = rest.split("/");
  if (extra.length) return null;
  const theme = THEME_BY_ID.get(id);
  if (!theme) return null;
  if (file === undefined || file === "") return { theme, kind: "page" };
  if (file === PDF_FILENAME) return { theme, kind: "pdf" };
  return null;
}

// Sent on every response. The site is static and takes no input, so this is
// defence in depth: no MIME sniffing, no full URLs in cross-site referrers, no
// device APIs, and only aswincloud.com sites may frame it (clickjacking).
const FRAME_ANCESTORS = "frame-ancestors 'self' https://aswincloud.com https://*.aswincloud.com";
const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
  "content-security-policy": FRAME_ANCESTORS,
};
// HTML documents additionally refuse <base> hijacking, plugins and form posts
// elsewhere. Scripts and styles are deliberately not restricted here: the pages
// rely on inline ones (ours, each theme's, and Cloudflare's own injections).
const HTML_CSP = `base-uri 'self'; form-action 'self'; object-src 'none'; ${FRAME_ANCESTORS}`;

function htmlResponse(body: string, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(body, {
    status: init.status,
    headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": HTML_CSP, ...init.headers },
  });
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const response = await routes.fetch(request, env, ctx);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      if (!response.headers.has(name)) response.headers.set(name, value);
    }
    return response;
  },
} satisfies ExportedHandler<Env>;

const routes = {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    }

    // The photo, for the web pages. The hash in the path is the cache key, so
    // it can be cached forever; a new photo gets a new URL.
    if (path.startsWith(ASSETS_PREFIX)) {
      const asset = await photoAsset();
      if (path !== asset.path) return notFound();
      return new Response(asset.bytes, {
        headers: { "content-type": asset.mime, "cache-control": "public, max-age=31536000, immutable" },
      });
    }

    // Favicon (also referenced inline in the page <head>). Served as SVG.
    if (path === "/favicon.ico" || path === "/favicon.svg") {
      return new Response(FAVICON_SVG, {
        headers: {
          "content-type": "image/svg+xml",
          "cache-control": "public, max-age=86400",
        },
      });
    }

    // Index of every theme, with links to the page and PDF of each.
    if (path === THEMES_PREFIX || path === `${THEMES_PREFIX}/`) {
      return htmlResponse(galleryPage(), { headers: { "cache-control": REVALIDATE } });
    }

    const r = route(path);
    if (!r) return notFound();

    // The resume itself, served as a real HTML page (same source the PDF is
    // rendered from → identical look, but selectable text + SEO + responsive).
    if (r.kind === "page") {
      // The tag is a hash of the bytes actually sent, so it covers the web
      // chrome (top bar, theme list, injected scripts) as well as the theme: a
      // change to either invalidates cached copies.
      // ?preview is the bare sheet the /themes gallery frames as a thumbnail.
      const photoSrc = (await photoAsset()).path;
      const body = url.searchParams.has(PREVIEW_PARAM)
        ? previewPage(r.theme, url.origin, photoSrc)
        : webPage(r.theme, url.origin, photoSrc);
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
      const etag = `"web-${hex(digest, 8)}"`;
      if (etagMatches(request, etag)) return notModified(etag);
      return htmlResponse(body, { headers: { etag, "cache-control": REVALIDATE } });
    }

    // The PDF: view inline (default) or force download (?download).
    // ETag is the content hash: when the theme's HTML changes the hash changes,
    // so caches revalidate and pick up the new render immediately instead of
    // serving a stale copy for the full max-age. A client that already holds
    // this version is answered before KV or Browser Run are touched.
    const hash = await contentHash(r.theme);
    const etag = `"${hash}"`;
    if (etagMatches(request, etag)) return notModified(etag);

    let pdf: Uint8Array;
    let degraded: boolean;
    try {
      ({ pdf, degraded } = await getPdf(env, ctx, r.theme));
    } catch (err) {
      // Include the account's Browser Run limits so a refused launch is
      // diagnosable from the log alone.
      const limits = await puppeteer.limits(env.BROWSER).catch(() => undefined);
      console.log(JSON.stringify({ msg: "pdf render failed", theme: r.theme.id, err: String(err), limits }));
      const busy = err instanceof BrowserUnavailable;
      const status = busy ? 503 : 502;
      const headers: Record<string, string> = { "cache-control": "no-store" };
      if (busy) headers["retry-after"] = String(err.retryAfter);
      const text = busy
        ? "PDF rendering is temporarily unavailable: the site's daily rendering budget is in use. " +
          "Please try again in a little while, or view the resume in the browser instead."
        : "Failed to render PDF.";
      // Someone who clicked "PDF" in a browser gets a page with a way forward;
      // scripts and other clients keep the plain-text body.
      if ((request.headers.get("accept") ?? "").includes("text/html")) {
        return messagePage({
          status,
          headers,
          title: "PDF not available right now",
          text: busy
            ? "The PDF for this theme has not been generated yet and the site's rendering budget is in use. " +
              "Please try again in a little while."
            : "Something went wrong while generating this PDF. Please try again in a little while.",
          hint: "In the meantime, open the resume and use your browser's Print → Save as PDF: the page is laid out for A4.",
          links: [
            { href: pagePath(r.theme), label: "View the resume" },
            { href: THEMES_PREFIX, label: "Browse themes" },
          ],
        });
      }
      return new Response(text, { status, headers });
    }

    const disposition = url.searchParams.has("download")
      ? `attachment; filename="${PDF_FILENAME}"`
      : `inline; filename="${PDF_FILENAME}"`;
    const headers: Record<string, string> = { "content-type": "application/pdf", "content-disposition": disposition };
    if (degraded) {
      // A stand-in until a clean render replaces it: no validator, no caching,
      // or clients would keep revalidating their way back to this copy.
      headers["cache-control"] = "no-store";
    } else {
      headers.etag = etag;
      // Short TTL + revalidation: fast repeat loads, but an edit is visible
      // within ~a minute rather than pinned for an hour.
      headers["cache-control"] = REVALIDATE;
    }
    return new Response(pdf, { headers });
  },
} satisfies ExportedHandler<Env>;

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Shared look of the fixed top bar. Neutral dark slate rather than the default
// theme's navy so it sits acceptably over all twenty-one palettes.
const TOPBAR_CSS = `
    #topbar { position:fixed; top:0; left:0; right:0; z-index:100;
      display:flex; align-items:center; justify-content:space-between; gap:12px;
      background:#151a26; color:#fff; padding:0 16px; height:52px;
      font-family:Arial,Helvetica,sans-serif; font-size:14px;
      box-shadow:0 2px 10px rgba(0,0,0,.35); box-sizing:border-box; }
    #topbar a { color:inherit; text-decoration:none; }
    #topbar .who { font-weight:700; letter-spacing:.5px; white-space:nowrap; }
    #topbar .who span { color:#c9a86b; margin-left:8px; font-weight:400;
      letter-spacing:2px; font-size:11px; text-transform:uppercase; }
    #topbar .pick { display:flex; align-items:center; gap:8px; min-width:0; flex:1;
      justify-content:center; }
    #topbar .pick label { color:#aab2c5; font-size:12px; text-transform:uppercase;
      letter-spacing:1.5px; white-space:nowrap; }
    #topbar select { background:#232a3a; color:#fff; border:1px solid #3a4358;
      border-radius:7px; padding:7px 10px; font-size:14px; max-width:260px;
      cursor:pointer; }
    #topbar .arrow { color:#aab2c5; font-size:18px; line-height:1; padding:6px 8px;
      border-radius:6px; }
    #topbar .arrow:hover { background:#232a3a; color:#fff; }
    #topbar #dl { background:#c9a86b; color:#151a26; font-weight:700;
      padding:9px 14px; border-radius:7px; white-space:nowrap; }
    #topbar #dl:hover { filter:brightness(1.05); }
    #topbar a:focus-visible, #topbar select:focus-visible { outline:2px solid #fff;
      outline-offset:2px; }
    @media (max-width:720px) {
      #topbar .who span, #topbar .pick label, #topbar .arrow { display:none; }
      #topbar select { max-width:160px; }
      #topbar #dl { padding:9px 10px; }
    }`;

function topBar(current: EmbeddedTheme): string {
  const options = THEMES.map(
    (t) =>
      `<option value="${escapeHtml(pagePath(t))}"${t.id === current.id ? " selected" : ""}>` +
      `${escapeHtml(t.name)}</option>`,
  ).join("");
  const i = THEMES.indexOf(current);
  const prev = THEMES[(i - 1 + THEMES.length) % THEMES.length];
  const next = THEMES[(i + 1) % THEMES.length];
  return (
    `<div id="topbar" role="navigation" aria-label="Resume themes and download">` +
    `<a class="who" href="${THEMES_PREFIX}" title="All themes">Aswin<span>Senior Software Engineer</span></a>` +
    `<div class="pick">` +
    `<a class="arrow" href="${escapeHtml(pagePath(prev))}" title="Previous theme: ${escapeHtml(prev.name)}" aria-label="Previous theme">&#8249;</a>` +
    `<label for="theme">Theme</label>` +
    `<select id="theme" aria-label="Theme" aria-describedby="theme-hint" autocomplete="off">${options}</select>` +
    `<span id="theme-hint" hidden>With the keyboard: choose with the arrow keys, then press Enter to switch.</span>` +
    `<a class="arrow" href="${escapeHtml(pagePath(next))}" title="Next theme: ${escapeHtml(next.name)}" aria-label="Next theme">&#8250;</a>` +
    `</div>` +
    `<a id="dl" href="${escapeHtml(pdfPath(current))}?download" aria-label="Download PDF">&#8595; PDF</a>` +
    `</div>`
  );
}

// schema.org description of the person the resume is about, for search engines.
// The profile links are read from the theme's own contact block, so they cannot
// drift from what the page shows.
function personJsonLd(theme: EmbeddedTheme, origin: string, photoSrc: string): string {
  const sameAs = new Set<string>();
  for (const part of theme.html.split('href="').slice(1)) {
    const href = part.slice(0, part.indexOf('"'));
    if (href.startsWith("https://github.com/") || href.startsWith("https://linkedin.com/in/")) sameAs.add(href);
  }
  const person = {
    "@context": "https://schema.org",
    "@type": "Person",
    name: "Aswin",
    jobTitle: "Senior Software Engineer",
    url: `${origin}/`,
    image: origin + photoSrc,
    sameAs: [...sameAs],
  };
  // "<" never appears literally, so the JSON cannot close the <script> early.
  return JSON.stringify(person).replace(/</g, "\\u003c");
}

// Turn a print-oriented theme into a web page: add page metadata, the fixed
// top bar with the theme picker, and screen-only styling. Everything injected
// is scoped to @media screen, so it can never affect the PDF (which is
// rendered from the untouched theme HTML with print emulation).
function webPage(theme: EmbeddedTheme, origin: string, photoSrc: string): string {
  const title = theme.isDefault ? RESUME_TITLE : `${RESUME_TITLE} (${theme.name})`;

  // The default theme's phone layout reflows its fixed-A4 two-column grid to
  // one readable column. Those rules are tied to its class names and the
  // gradient it paints on <body>, so they apply to that theme only.
  const defaultPhoneCss = `
  @media screen and (max-width:640px) {
    html { background:#fff; }
    body { max-width:none; box-shadow:none; background:#16215a !important; }
    .page { display:block !important; min-height:0 !important; }
    .side { width:100% !important; background:#16215a !important; }
    .main { width:100% !important; background:#fff !important; }
    .name { font-size:30px !important; }
  }`;

  // Every other theme is a fixed 210mm sheet; on narrow screens scale the whole
  // sheet down to fit rather than let it overflow sideways. The factor lives in
  // a CSS variable so the fixed chrome (top bar, chat bubble), which sits inside
  // <body> and would shrink with it, can zoom back out by the inverse.
  const fitScript = `<script>(function(){var W=794;function fit(){var s=Math.min(1,innerWidth/W);` +
    `document.documentElement.style.setProperty("--fit",String(s));}addEventListener("resize",fit);fit();})();</script>`;
  const fitCss = `
  @media screen {
    body { zoom:var(--fit,1); }
    #topbar, .woot-widget-holder, .woot--bubble-holder { zoom:calc(1 / var(--fit,1)); }
  }`;

  const head = `
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" href="data:image/svg+xml,${encodeURIComponent(FAVICON_SVG)}">
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="Aswin — Senior Software Engineer working on next-generation AI accelerator hardware: compute kernels, profiling, and model tracing.">
  <meta property="og:title" content="Aswin — Senior Software Engineer">
  <meta property="og:description" content="Resume — senior AI-accelerator software engineer.">
  <meta property="og:type" content="profile">
  <meta property="og:url" content="${escapeHtml(origin)}/">
  <meta property="og:image" content="${escapeHtml(origin + photoSrc)}">
  <meta property="og:image:alt" content="Portrait of Aswin">
  <meta name="twitter:card" content="summary">
  <script type="application/ld+json">${personJsonLd(theme, origin, photoSrc)}</script>
  <link rel="canonical" href="${escapeHtml(origin)}/">
  <style>
  @media screen {
    html { background:#e9ecf3; width:auto !important; }
    ${TOPBAR_CSS}
    /* Push the whole page down so the fixed bar never overlaps the sheet. */
    html { padding-top:52px; }
    /* Center the A4 sheet under the bar and give it depth on desktop. */
    body { margin:0 auto !important; max-width:210mm; box-shadow:0 6px 30px rgba(22,33,90,.18); }
  }${theme.isDefault ? defaultPhoneCss : fitCss}
  /* Belt-and-suspenders: never show the bar when printing from the browser.
     Same for the support widget — it is a fixed-position overlay, so without
     this it would print on top of the resume. (The downloadable PDF is
     rendered from the untouched theme HTML and never sees any of this.) */
  @media print {
    #topbar, .woot-widget-holder, .woot--bubble-holder { display:none !important; }
  }
  </style>`;

  // Chatwoot support widget. It points at the aswincloud.com inbox on purpose:
  // that inbox's knowledge is already "facts about Aswin" — background, skills,
  // employer, contact — which is exactly what someone reading a resume asks.
  // A separate inbox would duplicate that and add nothing the source-site
  // label does not already give. Deferred to `defer` so it never blocks the
  // resume painting.
  const chatWidget =
    `<script>window.chatwootSettings={position:"right",type:"standard",` +
    `launcherTitle:"Ask about Aswin"};</script>` +
    `<script defer src="${CHATWOOT_BASE_URL}/packs/js/sdk.js" onload=` +
    `'window.chatwootSDK.run({websiteToken:"${CHATWOOT_WEBSITE_TOKEN}",baseUrl:"${CHATWOOT_BASE_URL}"})'></script>`;

  // Left/right arrow keys step through themes. Plain presses only: with a
  // modifier they belong to the browser (Alt+Left is Back, Shift+arrows
  // extend a text selection).
  const i = THEMES.indexOf(theme);
  const prev = pagePath(THEMES[(i - 1 + THEMES.length) % THEMES.length]);
  const next = pagePath(THEMES[(i + 1) % THEMES.length]);
  const keys =
    `<script>addEventListener("keydown",function(e){if(e.defaultPrevented||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return;` +
    `var t=e.target;if(t&&(t.isContentEditable||/^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName)))return;` +
    `if(e.key==="ArrowLeft")location.href=${JSON.stringify(prev)};else if(e.key==="ArrowRight")location.href=${JSON.stringify(next)};});` +
    // The picker. Choosing with the mouse or touch switches at once. From the
    // keyboard a closed <select> fires "change" on every arrow press, which
    // used to load the neighbouring theme (and drop focus) each time, so the
    // list could not be browsed: there, the choice is held until Enter, and
    // put back if focus leaves without it.
    `(function(){var s=document.getElementById("theme"),cur=${JSON.stringify(pagePath(theme))},key=null;` +
    `function go(){if(s.value!==cur)location.href=s.value;}` +
    `s.addEventListener("pointerdown",function(){key=null;});` +
    `s.addEventListener("keydown",function(e){key=e.key;if(key==="Enter")go();});` +
    `s.addEventListener("change",function(){if(key===null||key==="Enter"||key===" ")go();});` +
    `s.addEventListener("blur",function(){key=null;s.value=cur;});` +
    // Coming Back to a page, the browser restores the picker to whatever was
    // last chosen on it — i.e. the theme just left, not the one on screen.
    `addEventListener("pageshow",function(){s.value=cur;});})();</script>`;

  // Order matters: do the <body> injection on the RAW theme first, so the
  // string can only match the real body tag — not a literal "<body>" that
  // appears inside a CSS comment in the head we inject below. (embed.mjs
  // guarantees each theme has exactly one literal <head>, <body>, <style>.)
  let out = splice(theme, photoSrc).replace(
    "<body>",
    `<body>${topBar(theme)}${chatWidget}${keys}${theme.isDefault ? "" : fitScript}`,
  );
  // Then inject metadata + styles right after <head>.
  out = out.replace("<head>", `<head>${head}`);
  return out;
}

// A theme exactly as it prints — no top bar, no chat widget, no scripts — for
// the /themes gallery to show as a live thumbnail (see galleryPage). Not a page
// in its own right: kept out of search indexes and pointed at the real one.
const PREVIEW_PARAM = "preview";
function previewPage(theme: EmbeddedTheme, origin: string, photoSrc: string): string {
  const head =
    `<title>${escapeHtml(theme.name)} — preview</title>` +
    `<meta name="robots" content="noindex">` +
    `<link rel="canonical" href="${escapeHtml(origin + pagePath(theme))}">` +
    // The frame is exactly one A4 sheet; a longer theme is cropped, not scrolled.
    `<style>@media screen { html { overflow:hidden; } }</style>`;
  return splice(theme, photoSrc).replace("<head>", `<head>${head}`);
}

// The sheet every theme is laid out on: A4 at 96 dpi, in CSS pixels.
const SHEET_W = 794;
const SHEET_H = 1123;

// /themes — an index of every theme: a live thumbnail of the first page, with
// links to the theme's page and PDF.
function galleryPage(): string {
  // The thumbnail is the theme's own preview page in a frame the size of an A4
  // sheet, scaled down to the card. It is decoration for the link below it:
  // hidden from assistive tech, out of the tab order, not clickable itself
  // (the card's link is stretched over it), sandboxed, and only loaded as it
  // scrolls into view.
  const cards = THEMES.map(
    (t) =>
      `<li><div class="thumb" aria-hidden="true"><iframe src="${escapeHtml(pagePath(t))}?${PREVIEW_PARAM}"` +
      ` loading="lazy" sandbox tabindex="-1" width="${SHEET_W}" height="${SHEET_H}"></iframe></div>` +
      `<div class="row"><a class="card" href="${escapeHtml(pagePath(t))}">` +
      `<div class="n">${escapeHtml(t.name)}${t.isDefault ? ' <span class="tag">default</span>' : ""}</div>` +
      `<div class="d">${escapeHtml(t.description)}</div></a>` +
      `<a class="pdf" href="${escapeHtml(pdfPath(t))}" aria-label="${escapeHtml(t.name)} PDF">PDF</a></div></li>`,
  ).join("");
  // Scale factor for the thumbnails: card width over sheet width. Every card
  // in the grid is the same width, so one variable on the list covers them all.
  const fit =
    `<script>(function(){var u=document.getElementById("themes");function fit(){var t=u.querySelector(".thumb");` +
    `if(t&&t.clientWidth)u.style.setProperty("--s",String(t.clientWidth/${SHEET_W}));}` +
    `if(window.ResizeObserver)new ResizeObserver(fit).observe(u);addEventListener("resize",fit);fit();})();</script>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" href="data:image/svg+xml,${encodeURIComponent(FAVICON_SVG)}">
  <title>Aswin — Resume themes</title>
  <meta name="robots" content="noindex">
  <style>
    body { margin:0; background:#e9ecf3; color:#1c2333; font-family:Arial,Helvetica,sans-serif; }
    header { background:#151a26; color:#fff; padding:14px 20px; display:flex; align-items:baseline; gap:12px; flex-wrap:wrap; }
    header h1 { margin:0; font-size:18px; }
    header a { color:#c9a86b; text-decoration:none; font-size:14px; }
    main { max-width:960px; margin:0 auto; padding:24px 16px 48px; }
    p.lead { color:#5b6172; margin:0 0 20px; }
    ul { list-style:none; margin:0; padding:0; display:grid; gap:16px; grid-template-columns:repeat(auto-fill,minmax(280px,1fr)); }
    li { position:relative; display:flex; flex-direction:column; background:#fff; border-radius:10px;
      box-shadow:0 2px 10px rgba(22,33,90,.08); overflow:hidden; transition:box-shadow .15s, transform .15s; }
    li:hover { box-shadow:0 8px 24px rgba(22,33,90,.18); transform:translateY(-2px); }
    @media (prefers-reduced-motion:reduce) { li { transition:none; } li:hover { transform:none; } }
    .thumb { position:relative; aspect-ratio:${SHEET_W} / ${SHEET_H}; overflow:hidden; background:#f6f7fb;
      border-bottom:1px solid #e2e5ec; }
    .thumb iframe { position:absolute; top:0; left:0; width:${SHEET_W}px; height:${SHEET_H}px; border:0;
      transform-origin:0 0; transform:scale(var(--s,.38)); pointer-events:none; }
    .row { display:flex; flex:1; }
    .card { flex:1; padding:14px 16px; color:inherit; text-decoration:none; }
    /* The link covers the thumbnail too, so the whole card is one target. */
    .card::after { content:""; position:absolute; inset:0; }
    li:hover .card { background:#f6f7fb; }
    .n { font-weight:700; font-size:15px; }
    .tag { font-size:10px; text-transform:uppercase; letter-spacing:1px; color:#151a26; background:#c9a86b; border-radius:4px; padding:2px 6px; vertical-align:middle; margin-left:6px; }
    .d { color:#5b6172; font-size:13px; line-height:1.45; margin-top:4px; }
    .pdf { position:relative; z-index:1; display:flex; align-items:center; padding:0 14px; color:#16215a; font-weight:700; text-decoration:none; border-left:1px solid #e2e5ec; font-size:13px; }
    .pdf:hover { background:#f6f7fb; }
    a:focus-visible { outline:2px solid #16215a; outline-offset:-2px; }
    .card:focus-visible { outline:none; }
    .card:focus-visible::after { outline:3px solid #16215a; outline-offset:-3px; border-radius:10px; }
    @media (max-width:600px) {
      ul { grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; }
      .row { flex-direction:column; }
      .card { padding:10px 12px; }
      .n { font-size:14px; }
      .d { display:none; }
      .pdf { padding:10px 12px; border-left:0; border-top:1px solid #e2e5ec; justify-content:center; }
    }
    @media print { .thumb { display:none; } }
    header a:focus-visible { outline-color:#fff; outline-offset:2px; }
  </style></head><body>
  <header><h1>Aswin — Resume themes</h1><a href="/">← Back to resume</a></header>
  <main><p class="lead">${THEMES.length} layouts of the same resume. Pick one to view it; every theme has its own PDF.</p>
  <ul id="themes">${cards}</ul></main>${fit}</body></html>`;
}

// Anything that is not a route. A page rather than a bare "Not found" so a
// mistyped or outdated link (a renamed theme, say) still leads somewhere.
function notFound(): Response {
  return messagePage({
    status: 404,
    headers: { "cache-control": "no-store" },
    title: "Page not found",
    text: "There is nothing at this address. The resume and all of its themes are a click away.",
    links: [
      { href: "/", label: "View the resume" },
      { href: THEMES_PREFIX, label: "Browse themes" },
    ],
  });
}

// A small standalone page for errors: what happened and where to go next. All
// text comes from the Worker itself — nothing from the request is echoed.
function messagePage(m: {
  status: number;
  headers: Record<string, string>;
  title: string;
  text: string;
  hint?: string;
  links: { href: string; label: string }[];
}): Response {
  const links = m.links
    .map((l, i) => `<a${i === 0 ? ' class="primary"' : ""} href="${escapeHtml(l.href)}">${escapeHtml(l.label)}</a>`)
    .join("");
  const body = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" href="data:image/svg+xml,${encodeURIComponent(FAVICON_SVG)}">
  <title>${escapeHtml(m.title)} — Aswin</title>
  <meta name="robots" content="noindex">
  <style>
    body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
      background:#e9ecf3; color:#1c2333; font-family:Arial,Helvetica,sans-serif; }
    main { max-width:420px; margin:24px 16px; padding:32px 28px; background:#fff; border-radius:12px;
      box-shadow:0 2px 10px rgba(22,33,90,.08); text-align:center; }
    .code { font-size:13px; font-weight:700; letter-spacing:2px; color:#5b6172; }
    h1 { margin:8px 0 10px; font-size:24px; color:#16215a; }
    p { margin:0 0 14px; color:#5b6172; line-height:1.5; }
    .go { display:flex; gap:10px; justify-content:center; flex-wrap:wrap; margin-top:22px; }
    a { padding:10px 16px; border-radius:7px; font-weight:700; font-size:14px; text-decoration:none;
      color:#16215a; border:1px solid #c5cad8; }
    a.primary { background:#16215a; border-color:#16215a; color:#fff; }
    a:hover { filter:brightness(1.1); }
    a:focus-visible { outline:2px solid #c9a86b; outline-offset:2px; }
  </style></head><body>
  <main><div class="code">${m.status}</div><h1>${escapeHtml(m.title)}</h1>
  <p>${escapeHtml(m.text)}</p>${m.hint ? `<p>${escapeHtml(m.hint)}</p>` : ""}
  <div class="go">${links}</div>
  </main></body></html>`;
  return htmlResponse(body, { status: m.status, headers: m.headers });
}
