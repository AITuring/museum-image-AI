import { extractTimeline, normalizeStatus, isAllowedImageUrl } from "./weibo.js";

const TIMELINE_ENDPOINT = "https://api.weibo.com/2/statuses/user_timeline.json";
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_TYPES = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
]);
const QUALITY_RANK = { thumbnail: 1, unknown: 2, medium: 3, large: 4, largest: 5, original: 6 };

function boundedInteger(value, fallback, limit) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, limit) : fallback;
}

function errorCode(error) {
  const code = String(error?.message ?? "sync_failure");
  return /^[a-z0-9_]{1,80}$/i.test(code) ? code : "sync_failure";
}

async function sha256(bytes) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function validImageBytes(bytes, type) {
  if (type === "image/jpeg") return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (type === "image/png") return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  if (type === "image/webp") return String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";
  if (type === "image/gif") return String.fromCharCode(...bytes.slice(0, 3)) === "GIF";
  return false;
}

export async function downloadImage(url, fetcher = fetch) {
  if (!isAllowedImageUrl(url)) throw new Error("picture_url_unavailable");
  const response = await fetcher(url, { redirect: "manual", signal: AbortSignal.timeout(20000) });
  if (!response.ok || response.status >= 300) throw new Error("picture_download_failed");
  const type = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  const ext = IMAGE_TYPES.get(type);
  if (!ext) throw new Error("picture_format_unsupported");
  const length = Number(response.headers.get("content-length"));
  if (length > MAX_IMAGE_BYTES) throw new Error("picture_too_large");
  if (!response.body) throw new Error("picture_download_failed");
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_IMAGE_BYTES) {
        await reader.cancel();
        throw new Error("picture_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let cursor = 0;
  for (const chunk of chunks) { bytes.set(chunk, cursor); cursor += chunk.byteLength; }
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) throw new Error("picture_too_large");
  if (!validImageBytes(bytes, type)) throw new Error("picture_content_invalid");
  return { bytes, type, ext, sha: await sha256(bytes) };
}

async function fetchTimelinePage(env, page, fetcher) {
  const url = new URL(TIMELINE_ENDPOINT);
  url.searchParams.set("access_token", env.WEIBO_ACCESS_TOKEN);
  url.searchParams.set("uid", env.WEIBO_UID);
  url.searchParams.set("count", "50");
  url.searchParams.set("page", String(page));
  url.searchParams.set("feature", "0");
  const response = await fetcher(url, { redirect: "manual", signal: AbortSignal.timeout(20000) });
  if (!response.ok || response.status >= 300) throw new Error(`weibo_http_${response.status}`);
  const payload = await response.json();
  return extractTimeline(payload);
}

async function acquireLock(db, owner) {
  const now = new Date();
  const until = new Date(now.getTime() + 20 * 60 * 1000).toISOString();
  const row = await db.prepare(
    "UPDATE sync_lock SET owner = ?, lease_until = ? WHERE id = 1 AND lease_until < ? RETURNING owner"
  ).bind(owner, until, now.toISOString()).first();
  return row?.owner === owner;
}

async function releaseLock(db, owner) {
  await db.prepare("UPDATE sync_lock SET owner = NULL, lease_until = ? WHERE id = 1 AND owner = ?")
    .bind("1970-01-01T00:00:00.000Z", owner).run();
}

async function savePost(env, post, fetcher) {
  const old = await env.DB.prepare("SELECT text_hash, media_count FROM posts WHERE post_id = ?")
    .bind(post.postId).first();
  const oldMedia = await env.DB.prepare("SELECT * FROM post_media WHERE post_id = ?")
    .bind(post.postId).all();
  const mediaById = new Map((oldMedia.results ?? []).map((item) => [item.media_id, item]));
  const hash = await sha256(new TextEncoder().encode(post.text));
  const unchanged = old?.text_hash === hash && old?.media_count === post.media.length
    && post.media.every((item) => {
      const previous = mediaById.get(item.mediaId);
      return previous && previous.position === item.position
        && (QUALITY_RANK[previous.source_quality] ?? 0) >= (QUALITY_RANK[item.sourceQuality] ?? 0);
    });
  if (unchanged) return false;

  const savedMedia = [];
  for (const item of post.media) {
    const previous = mediaById.get(item.mediaId);
    if (previous && (QUALITY_RANK[previous.source_quality] ?? 0) >= (QUALITY_RANK[item.sourceQuality] ?? 0)) {
      savedMedia.push({ ...item, objectKey: previous.object_key, type: previous.content_type,
        bytes: previous.byte_count, sha: previous.sha256, sourceQuality: previous.source_quality,
        sourceUrl: previous.source_url });
      continue;
    }
    const image = await downloadImage(item.sourceUrl, fetcher);
    const objectKey = `weibo/${post.accountUid}/${post.postId}/${item.mediaId}/${image.sha}.${image.ext}`;
    await env.MEDIA.put(objectKey, image.bytes, { httpMetadata: { contentType: image.type } });
    savedMedia.push({ ...item, objectKey, type: image.type, bytes: image.bytes.length, sha: image.sha });
  }

  const now = new Date().toISOString();
  const statements = [
    env.DB.prepare(`INSERT INTO posts
      (post_id, account_uid, permalink, published_at, text, text_hash, media_count, created_at, synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(post_id) DO UPDATE SET permalink = excluded.permalink,
        published_at = excluded.published_at, text = excluded.text,
        text_hash = excluded.text_hash, media_count = excluded.media_count,
        synced_at = excluded.synced_at`).bind(
      post.postId, post.accountUid, post.permalink, post.publishedAt,
      post.text, hash, savedMedia.length, now, now
    ),
    env.DB.prepare("INSERT OR IGNORE INTO post_versions (post_id, text_hash, text, observed_at) VALUES (?, ?, ?, ?)")
      .bind(post.postId, hash, post.text, now),
    env.DB.prepare("DELETE FROM post_media WHERE post_id = ?").bind(post.postId),
  ];
  for (const item of savedMedia) {
    statements.push(env.DB.prepare(`INSERT INTO post_media
      (post_id, media_id, position, source_url, source_quality, object_key, content_type, byte_count, sha256)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
      post.postId, item.mediaId, item.position, item.sourceUrl, item.sourceQuality,
      item.objectKey, item.type, item.bytes, item.sha
    ));
  }
  await env.DB.batch(statements);
  return true;
}

export async function syncOnce(env, fetcher = fetch) {
  if (!/^\d{1,24}$/.test(env.WEIBO_UID ?? "")) throw new Error("invalid_account_uid");
  if (!env.WEIBO_ACCESS_TOKEN) throw new Error("weibo_access_not_configured");
  const runId = crypto.randomUUID();
  if (!(await acquireLock(env.DB, runId))) return { status: "busy" };
  const summary = { runId, status: "running", examined: 0, saved: 0, skipped: 0, failed: 0 };
  let lastError = null;
  try {
    await env.DB.prepare("INSERT INTO sync_runs (run_id, started_at, status) VALUES (?, ?, ?)")
      .bind(runId, new Date().toISOString(), "running").run();
    const seen = new Set();
    const maxPages = boundedInteger(env.SYNC_PAGES, 2, 10);
    const maxPosts = boundedInteger(env.SYNC_POST_LIMIT, 20, 100);
    let attempted = 0;
    for (let page = 1; page <= maxPages && attempted < maxPosts; page += 1) {
      const statuses = await fetchTimelinePage(env, page, fetcher);
      for (const raw of statuses) {
        const rawId = String(raw?.idstr ?? raw?.id ?? "");
        if (seen.has(rawId)) continue;
        seen.add(rawId);
        summary.examined += 1;
        try {
          const post = normalizeStatus(raw, env.WEIBO_UID);
          if (!post) { summary.skipped += 1; continue; }
          if (attempted >= maxPosts) break;
          if (await savePost(env, post, fetcher)) {
            attempted += 1;
            summary.saved += 1;
          } else summary.skipped += 1;
        } catch (error) {
          attempted += 1;
          summary.failed += 1;
          const reason = errorCode(error);
          lastError = reason;
          await env.DB.prepare("INSERT INTO sync_failures (run_id, post_id, reason) VALUES (?, ?, ?)")
            .bind(runId, rawId || null, reason).run();
        }
      }
      if (statuses.length < 50) break;
    }
    summary.status = summary.failed ? "partial" : "success";
  } catch (error) {
    summary.status = "failed";
    summary.failed += 1;
    lastError = errorCode(error);
  } finally {
    try {
      await env.DB.prepare(`UPDATE sync_runs SET finished_at = ?, status = ?, examined = ?, saved = ?,
        skipped = ?, failed = ?, error = ? WHERE run_id = ?`).bind(
        new Date().toISOString(), summary.status, summary.examined, summary.saved,
        summary.skipped, summary.failed, lastError, runId
      ).run();
    } finally {
      await releaseLock(env.DB, runId);
    }
  }
  return summary;
}
