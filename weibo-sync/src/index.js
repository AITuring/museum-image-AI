import { syncOnce } from "./sync.js";
import { pageHtml } from "./page.js";

const COOKIE_NAME = "museum_weibo_session";
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function encodeBase64Url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64Url(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
  return Uint8Array.from(bytes, (char) => char.charCodeAt(0));
}

async function hmacKey(secret) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function makeCookie(secret) {
  const expiry = String(Date.now() + SESSION_MS);
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret),
    new TextEncoder().encode(expiry));
  return `${COOKIE_NAME}=${expiry}.${encodeBase64Url(signature)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`;
}

async function hasSession(request, secret) {
  const cookie = request.headers.get("cookie")?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE_NAME}=`))?.slice(COOKIE_NAME.length + 1);
  const match = cookie?.match(/^(\d{13})\.([A-Za-z0-9_-]+)$/);
  if (!match) return false;
  const expiry = Number(match[1]);
  if (expiry <= Date.now() || expiry > Date.now() + SESSION_MS + 60_000) return false;
  try {
    return await crypto.subtle.verify("HMAC", await hmacKey(secret),
      decodeBase64Url(match[2]), new TextEncoder().encode(match[1]));
  } catch {
    return false;
  }
}

async function matchesToken(supplied, expected) {
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(supplied)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const a = new Uint8Array(left);
  const b = new Uint8Array(right);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

function sameOrigin(request) {
  return request.headers.get("origin") === new URL(request.url).origin;
}

async function listPosts(env, url) {
  const offset = Math.max(0, Math.min(10000, Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0));
  const posts = await env.DB.prepare(`SELECT post_id, permalink, published_at, text, media_count, synced_at
    FROM posts WHERE account_uid = ? ORDER BY published_at DESC LIMIT 20 OFFSET ?`)
    .bind(env.WEIBO_UID, offset).all();
  const results = [];
  for (const post of posts.results ?? []) {
    const media = await env.DB.prepare(`SELECT media_id, position, source_quality, object_key, content_type,
      byte_count FROM post_media WHERE post_id = ? ORDER BY position`)
      .bind(post.post_id).all();
    results.push({ ...post, media: (media.results ?? []).map((item) => ({
      media_id: item.media_id,
      position: item.position,
      source_quality: item.source_quality,
      url: `/media/${item.object_key}`,
      content_type: item.content_type,
      byte_count: item.byte_count,
    })) });
  }
  return json({ posts: results, nextOffset: results.length === 20 ? offset + 20 : null });
}

async function getStatus(env) {
  const [count, last] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS count FROM posts WHERE account_uid = ?").bind(env.WEIBO_UID).first(),
    env.DB.prepare("SELECT * FROM sync_runs ORDER BY started_at DESC LIMIT 1").first(),
  ]);
  return json({ accountUid: env.WEIBO_UID, displayName: env.WEIBO_DISPLAY_NAME || env.WEIBO_UID,
    configured: Boolean(env.WEIBO_ACCESS_TOKEN), postCount: count?.count ?? 0, lastRun: last });
}

async function serveMedia(env, key) {
  if (!key.startsWith(`weibo/${env.WEIBO_UID}/`) || key.includes("..") || key.includes("\\")) {
    return new Response("Not found", { status: 404 });
  }
  const item = await env.MEDIA.get(key);
  if (!item) return new Response("Not found", { status: 404 });
  const headers = new Headers({
    "content-type": item.httpMetadata?.contentType ?? "application/octet-stream",
    "cache-control": "private, max-age=3600",
    "x-content-type-options": "nosniff",
  });
  if (item.httpEtag) headers.set("etag", item.httpEtag);
  return new Response(item.body, { headers });
}

async function handleRequest(request, env) {
  const url = new URL(request.url);
  if (url.pathname === "/" && request.method === "GET") {
    return new Response(pageHtml, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      },
    });
  }
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 32) return json({ error: "admin_token_not_configured" }, 503);

  if (url.pathname === "/api/session" && request.method === "POST") {
    if (!sameOrigin(request)) return json({ error: "origin_required" }, 403);
    const input = await request.text();
    if (input.length > 4096) return json({ error: "request_too_large" }, 413);
    let token;
    try { token = JSON.parse(input).token; } catch { return json({ error: "invalid_request" }, 400); }
    if (typeof token !== "string" || !(await matchesToken(token, env.ADMIN_TOKEN))) {
      return json({ error: "invalid_token" }, 401);
    }
    return new Response(JSON.stringify({ ok: true }), {
      headers: { "content-type": "application/json", "cache-control": "no-store", "set-cookie": await makeCookie(env.ADMIN_TOKEN) },
    });
  }
  if (!(await hasSession(request, env.ADMIN_TOKEN))) return json({ error: "login_required" }, 401);
  if (url.pathname === "/api/session" && request.method === "GET") return json({ ok: true });
  if (url.pathname === "/api/logout" && request.method === "POST") {
    if (!sameOrigin(request)) return json({ error: "origin_required" }, 403);
    return new Response(JSON.stringify({ ok: true }), {
      headers: { "content-type": "application/json", "cache-control": "no-store",
        "set-cookie": `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0` },
    });
  }
  if (url.pathname === "/api/status" && request.method === "GET") return getStatus(env);
  if (url.pathname === "/api/posts" && request.method === "GET") return listPosts(env, url);
  if (url.pathname === "/api/sync" && request.method === "POST") {
    if (!sameOrigin(request)) return json({ error: "origin_required" }, 403);
    const result = await syncOnce(env);
    return json(result, result.status === "failed" ? 502 : 200);
  }
  if (url.pathname.startsWith("/media/") && request.method === "GET") {
    let key;
    try { key = decodeURIComponent(url.pathname.slice(7)); } catch { return new Response("Not found", { status: 404 }); }
    return serveMedia(env, key);
  }
  return new Response("Not found", { status: 404 });
}

export default {
  async fetch(request, env) {
    try { return await handleRequest(request, env); }
    catch { return json({ error: "internal_error" }, 500); }
  },
  async scheduled(_controller, env) {
    const result = await syncOnce(env);
    if (result.status === "failed" || result.status === "partial") {
      throw new Error(`weibo_sync_${result.status}`);
    }
  },
};
