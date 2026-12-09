import express from 'express';
import type { Request, Response } from 'express';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

function resolvePort(): number {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) {
      const parsed = Number(args[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    } else if (args[i].startsWith('--port=')) {
      const parsed = Number(args[i].slice('--port='.length));
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
  }
  return 3000;
}

const PORT = resolvePort();
const UPSTREAM_ORIGIN = 'https://physicswallah.studybeepro.in';
const UPSTREAM_HOST = 'physicswallah.studybeepro.in';

const BRAND_NAME = 'GB STUDY';
const CUSTOM_ICON_URL = 'https://i.ibb.co/Q3g9fGSt/1791541921524.png';
const OLD_ICON_URL = 'https://i.ibb.co/7xJZmBFz/IMG-20261125-235438-530.jpg';
const OLD_ICON_URL_ENCODED = encodeURIComponent(OLD_ICON_URL);
const CUSTOM_ICON_URL_ENCODED = encodeURIComponent(CUSTOM_ICON_URL);

const DEFAULT_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Allowlist safe client request headers so internal Cloud Run / proxy headers are never leaked upstream
const ALLOWED_REQUEST_HEADERS = new Set([
  'accept',
  'accept-language',
  'authorization',
  'cache-control',
  'content-type',
  'cookie',
  'if-modified-since',
  'if-none-match',
  'pragma',
  'range',
  'rsc',
  'next-router-state-tree',
  'next-router-prefetch',
  'next-router-segment-prefetch',
  'next-action',
  'next-url',
  'user-agent',
  'x-requested-with',
]);

// Strip hop-by-hop, upstream infra, and frame-blocking headers from responses
const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'content-encoding',
  'content-length',
  'x-frame-options',
  'content-security-policy',
  'content-security-policy-report-only',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'strict-transport-security',
  'set-cookie',
  'alt-svc',
  'report-to',
  'reporting-endpoints',
  'nel',
  'server',
  'via',
  'cf-ray',
  'cf-cache-status',
  'server-timing',
  'x-powered-by',
]);

// Injected right after <head> on proxied HTML pages so cross-origin preview iframes
// never crash on restricted localStorage/sessionStorage or hide the document root.
const IFRAME_COMPAT_SHIM = `<script>(function(){function makeStore(){var d=Object.create(null);return{get length(){return Object.keys(d).length;},key:function(i){return Object.keys(d)[i]||null;},getItem:function(k){return Object.prototype.hasOwnProperty.call(d,String(k))?d[String(k)]:null;},setItem:function(k,v){d[String(k)]=String(v);},removeItem:function(k){delete d[String(k)];},clear:function(){d=Object.create(null);}};}function ensureStorage(name){try{var s=window[name];var t="__gb_test__";s.setItem(t,"1");s.removeItem(t);}catch(e){try{Object.defineProperty(window,name,{value:makeStore(),configurable:true,writable:true});}catch(_){}}}ensureStorage("localStorage");ensureStorage("sessionStorage");if(document.documentElement&&document.documentElement.style.display==="none"){document.documentElement.style.display="";}})();</script>`;

let cachedIconBuffer: Buffer | null = null;
let cachedIconContentType = 'image/png';

async function getCustomIcon(): Promise<{ buffer: Buffer; contentType: string } | null> {
  if (cachedIconBuffer) {
    return { buffer: cachedIconBuffer, contentType: cachedIconContentType };
  }
  try {
    const res = await fetch(CUSTOM_ICON_URL, {
      headers: { 'user-agent': DEFAULT_BROWSER_UA },
      redirect: 'follow',
    });
    if (!res.ok) return null;
    const arrayBuffer = await res.arrayBuffer();
    cachedIconBuffer = Buffer.from(arrayBuffer);
    cachedIconContentType = res.headers.get('content-type') || 'image/png';
    return { buffer: cachedIconBuffer, contentType: cachedIconContentType };
  } catch {
    return null;
  }
}

function buildSafeUpstreamUrl(originalUrl: string): URL | null {
  // Block protocol-relative or backslash paths to prevent host override / SSRF
  if (
    !originalUrl.startsWith('/') ||
    originalUrl.startsWith('//') ||
    originalUrl.includes('\\') ||
    /[\r\n\0]/.test(originalUrl)
  ) {
    return null;
  }

  let normalizedPath = originalUrl;
  if (
    normalizedPath.startsWith('/_next/image') &&
    (normalizedPath.includes(OLD_ICON_URL_ENCODED) || normalizedPath.includes(OLD_ICON_URL))
  ) {
    normalizedPath = normalizedPath
      .replaceAll(OLD_ICON_URL_ENCODED, CUSTOM_ICON_URL_ENCODED)
      .replaceAll(OLD_ICON_URL, CUSTOM_ICON_URL);
  }

  try {
    const target = new URL(normalizedPath, UPSTREAM_ORIGIN);
    if (target.origin !== UPSTREAM_ORIGIN) {
      return null;
    }
    return target;
  } catch {
    return null;
  }
}

function rewriteBrandAndIcon(body: string, contentType: string): string {
  const ct = contentType.toLowerCase();

  // For Next.js JS chunks, only rewrite exact quoted brand strings and old icon URLs
  if (ct.includes('javascript')) {
    return body
      .replaceAll(OLD_ICON_URL, CUSTOM_ICON_URL)
      .replace(/(["'])Study\s*Bee\s*\1/gi, `$1${BRAND_NAME}$1`);
  }

  let out = body;

  // 1. Replace exact known upstream icon URL (raw and URL-encoded)
  out = out.replaceAll(OLD_ICON_URL, CUSTOM_ICON_URL);
  out = out.replaceAll(OLD_ICON_URL_ENCODED, CUSTOM_ICON_URL_ENCODED);

  // 2. Replace dynamic serverInfo / layout JSON keys (both plain JSON and escaped inside HTML/RSC)
  out = out.replace(
    /("sidebarLogoUrl"\s*:\s*")[^"]*(")/g,
    `$1${CUSTOM_ICON_URL}$2`,
  );
  out = out.replace(
    /(\\"sidebarLogoUrl\\"\s*:\s*\\")[^"\\]*(\\")/g,
    `$1${CUSTOM_ICON_URL}$2`,
  );
  out = out.replace(
    /("webName"\s*:\s*")[^"]*(")/g,
    `$1${BRAND_NAME}$2`,
  );
  out = out.replace(
    /(\\"webName\\"\s*:\s*\\")[^"\\]*(\\")/g,
    `$1${BRAND_NAME}$2`,
  );
  out = out.replace(
    /("sidebarTitle"\s*:\s*")[^"]*(")/g,
    `$1${BRAND_NAME}$2`,
  );
  out = out.replace(
    /(\\"sidebarTitle\\"\s*:\s*\\")[^"\\]*(\\")/g,
    `$1${BRAND_NAME}$2`,
  );

  // 3. Replace visible brand name "Studybee" / "Study Bee" without touching domain "studybeepro"
  out = out.replace(/\bStudy\s*Bee[ \t]*(?=[<"'])/gi, BRAND_NAME);
  out = out.replace(/\bStudy\s*Bee\b(?!pro)/gi, BRAND_NAME);

  // 4. HTML-specific icon link tags & iframe storage/visibility shim
  if (ct.includes('text/html')) {
    out = out.replace(
      /(<link\b[^>]*\brel=["'](?:shortcut\s+)?(?:apple-touch-)?icon["'][^>]*\bhref=["'])[^"']*(["'][^>]*>)/gi,
      `$1${CUSTOM_ICON_URL}$2`,
    );
    out = out.replace(
      /(<link\b[^>]*\bhref=["'])[^"']*(["'][^>]*\brel=["'](?:shortcut\s+)?(?:apple-touch-)?icon["'][^>]*>)/gi,
      `$1${CUSTOM_ICON_URL}$2`,
    );
    out = out.replace(/<head([^>]*)>/i, `<head$1>${IFRAME_COMPAT_SHIM}`);
  }

  // 5. Disable frame-buster in both HTML and RSC payloads while preserving the theme script
  if (ct.includes('text/html') || ct.includes('text/x-component')) {
    out = out.replaceAll(
      'if (window.top !== window.self)',
      'if (false && window.top !== window.self)',
    );
  }

  return out;
}

function shouldRewriteContentType(contentType: string, pathname: string): boolean {
  const ct = contentType.toLowerCase();
  if (ct.includes('text/html')) return true;
  if (ct.includes('text/x-component')) return true;
  if (ct.includes('application/json') && pathname.startsWith('/api/auth/serverInfo')) {
    return true;
  }
  if (ct.includes('javascript') && pathname.startsWith('/_next/static/chunks/')) {
    return true;
  }
  return false;
}

function rewriteSetCookie(cookie: string, isHttps: boolean): string {
  // Remove Domain attribute so cookie binds to the proxy host
  let updated = cookie.replace(/;\s*Domain=[^;]*/gi, '');
  if (isHttps) {
    if (/;\s*SameSite=/i.test(updated)) {
      updated = updated.replace(/;\s*SameSite=[^;]*/gi, '; SameSite=None');
    } else {
      updated += '; SameSite=None';
    }
    if (!/;\s*Secure\b/i.test(updated)) {
      updated += '; Secure';
    }
    if (!/;\s*Partitioned\b/i.test(updated)) {
      updated += '; Partitioned';
    }
  } else {
    updated = updated.replace(/;\s*Secure\b/gi, '');
    updated = updated.replace(/;\s*Partitioned\b/gi, '');
  }
  return updated;
}

function readRawBody(req: Request): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Serve custom GB STUDY icon for /favicon.ico and /__gb_icon
app.get(['/favicon.ico', '/__gb_icon'], async (_req: Request, res: Response) => {
  const icon = await getCustomIcon();
  if (icon) {
    res.setHeader('Content-Type', icon.contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.status(200).send(icon.buffer);
    return;
  }
  res.redirect(302, CUSTOM_ICON_URL);
});

// Serve a fast 200 OK HTML entry on "/" (for non-RSC browser requests) that navigates cleanly
// into /study/batches so preview iframes never stall on an empty 307 response.
app.get('/', (req: Request, res: Response, next) => {
  if (req.headers.rsc || req.headers['next-router-state-tree']) {
    next();
    return;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${BRAND_NAME}</title>
  <link rel="icon" href="${CUSTOM_ICON_URL}" />
  <meta http-equiv="refresh" content="0;url=/study/batches" />
  <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f8fafc;color:#0f172a;font-family:system-ui,-apple-system,sans-serif;}
    .box{display:flex;flex-direction:column;align-items:center;gap:12px;text-align:center;}
    img{width:64px;height:64px;border-radius:14px;object-fit:contain;box-shadow:0 6px 20px rgba(15,23,42,.08);}
    h1{margin:0;font-size:20px;font-weight:700;letter-spacing:-0.01em;}
    a{color:#4f46e5;font-size:13px;font-weight:600;text-decoration:none;}
  </style>
  <script>window.location.replace('/study/batches');</script>
</head>
<body>
  <div class="box">
    <img src="${CUSTOM_ICON_URL}" alt="${BRAND_NAME}" />
    <h1>${BRAND_NAME}</h1>
    <a href="/study/batches">Opening study portal...</a>
  </div>
</body>
</html>`);
});

app.use(async (req: Request, res: Response) => {
  const targetUrl = buildSafeUpstreamUrl(req.originalUrl);
  if (!targetUrl) {
    res.status(400).json({ error: 'Invalid request path' });
    return;
  }

  const forwardedHeaders = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    const lowerKey = key.toLowerCase();
    if (!ALLOWED_REQUEST_HEADERS.has(lowerKey) || value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        forwardedHeaders.append(key, item);
      }
    } else {
      forwardedHeaders.set(key, value);
    }
  }

  // Ensure a standard browser User-Agent if missing
  if (!forwardedHeaders.get('user-agent')) {
    forwardedHeaders.set('user-agent', DEFAULT_BROWSER_UA);
  }

  // Standard reverse-proxy origin/host/referer alignment
  forwardedHeaders.set('host', UPSTREAM_HOST);
  if (req.headers.origin || targetUrl.pathname.startsWith('/api/')) {
    forwardedHeaders.set('origin', UPSTREAM_ORIGIN);
  }

  const incomingReferer = req.headers.referer;
  if (typeof incomingReferer === 'string' && incomingReferer.length > 0) {
    try {
      const refUrl = new URL(incomingReferer);
      if (refUrl.pathname.startsWith('/study') || refUrl.pathname.startsWith('/auth')) {
        forwardedHeaders.set(
          'referer',
          `${UPSTREAM_ORIGIN}${refUrl.pathname}${refUrl.search}`,
        );
      } else {
        forwardedHeaders.set('referer', `${UPSTREAM_ORIGIN}/study/batches`);
      }
    } catch {
      forwardedHeaders.set('referer', `${UPSTREAM_ORIGIN}/study/batches`);
    }
  } else {
    forwardedHeaders.set('referer', `${UPSTREAM_ORIGIN}/study/batches`);
  }

  const method = req.method.toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';
  let requestBody: BodyInit | undefined;

  if (hasBody) {
    const rawBuf = await readRawBody(req);
    if (rawBuf.length > 0) {
      requestBody = new Uint8Array(rawBuf);
    }
  }

  try {
    const upstreamRes = await fetch(targetUrl, {
      method,
      headers: forwardedHeaders,
      body: requestBody,
      redirect: 'manual',
    });

    const contentType = upstreamRes.headers.get('content-type') || '';
    const willRewrite = shouldRewriteContentType(contentType, targetUrl.pathname);
    const isHttps =
      req.secure ||
      req.headers['x-forwarded-proto'] === 'https';

    // Copy safe response headers
    upstreamRes.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (STRIPPED_RESPONSE_HEADERS.has(lower)) {
        return;
      }
      if (willRewrite && (lower === 'etag' || lower === 'last-modified')) {
        return;
      }
      if (lower === 'location') {
        if (value.startsWith(UPSTREAM_ORIGIN)) {
          const relative = value.slice(UPSTREAM_ORIGIN.length) || '/';
          res.setHeader('Location', relative);
        } else {
          res.setHeader('Location', value);
        }
        return;
      }
      res.setHeader(key, value);
    });

    // Forward all Set-Cookie headers cleanly for the proxy domain & preview iframe
    const setCookies = upstreamRes.headers.getSetCookie();
    if (setCookies.length > 0) {
      res.setHeader(
        'Set-Cookie',
        setCookies.map((c) => rewriteSetCookie(c, isHttps)),
      );
    }

    res.status(upstreamRes.status);

    if (method === 'HEAD' || upstreamRes.status === 204 || upstreamRes.status === 304 || !upstreamRes.body) {
      res.end();
      return;
    }

    if (willRewrite) {
      const text = await upstreamRes.text();
      const rewritten = rewriteBrandAndIcon(text, contentType);
      res.send(rewritten);
      return;
    }

    // Stream binary/media/PDF/CSS/API responses directly without buffering
    const nodeStream = Readable.fromWeb(upstreamRes.body as unknown as WebReadableStream);
    nodeStream.on('error', () => {
      if (!res.headersSent) {
        res.status(502).end();
      } else {
        res.end();
      }
    });
    nodeStream.pipe(res);
  } catch (err) {
    console.error('[GB STUDY Proxy Error]', targetUrl.pathname, err);
    if (!res.headersSent) {
      res.status(502).send('Upstream service temporarily unavailable. Please refresh.');
    }
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`GB STUDY proxy running on http://0.0.0.0:${PORT}`);
});
