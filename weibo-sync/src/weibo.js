const IMAGE_HOST = /^(?:wx|wxt|tvax)\d*\.sinaimg\.cn$/i;
const POST_ID = /^\d{1,24}$/;

export function isAllowedImageUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && IMAGE_HOST.test(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

function decodeEntities(value) {
  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos|nbsp);/gi, (match, entity) => {
    const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
    if (entity.startsWith("#")) {
      const hex = entity[1]?.toLowerCase() === "x";
      const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return named[entity.toLowerCase()] ?? match;
  });
}

export function plainText(value) {
  return decodeEntities(String(value ?? "")
    .replace(/<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>/gi, "")
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<\/(?:p|div|li)>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/\r\n?/g, "\n"))
    .trim();
}

function pickText(status) {
  const full = status.longText?.longTextContent ?? status.longTextContent ?? status.long_text?.long_text_content ?? status.text_raw;
  if (status.isLongText && !full) throw new Error("long_text_unavailable");
  const result = plainText(full ?? status.text);
  if (!result) throw new Error("empty_post_text");
  return result;
}

function extractPictureId(item, fallback) {
  const id = item?.pic_id ?? item?.pid ?? item?.id ?? fallback;
  return String(id ?? "").trim();
}

function candidateUrl(item) {
  if (!item || typeof item !== "object") return null;
  for (const [candidate, quality] of [
    [item.original?.url, "original"], [item.largest?.url, "largest"],
    [item.large?.url, "large"], [item.bmiddle?.url, "medium"],
    [item.url, "unknown"], [item.thumbnail?.url, "thumbnail"],
    [item.thumbnail_pic, "thumbnail"],
  ]) {
    if (typeof candidate === "string" && isAllowedImageUrl(candidate)) return { url: candidate, quality };
  }
  return null;
}

export function extractMedia(status) {
  const infos = status.pic_infos && typeof status.pic_infos === "object" ? status.pic_infos : null;
  const ids = Array.isArray(status.pic_ids) && status.pic_ids.length ? status.pic_ids : infos ? Object.keys(infos) : [];
  let entries;
  if (ids.length) {
    entries = ids.map((id, index) => ({
      id: String(id),
      data: infos?.[id] ?? status.pics?.[index] ?? status.pic_urls?.[index],
    }));
    if (entries.some((entry) => !entry.data)) throw new Error("picture_metadata_incomplete");
  } else if (Array.isArray(status.pics) && status.pics.length) {
    entries = status.pics.map((pic, index) => ({ id: extractPictureId(pic, index + 1), data: pic }));
  } else if (Array.isArray(status.pic_urls) && status.pic_urls.length) {
    entries = status.pic_urls.map((pic, index) => ({ id: extractPictureId(pic, index + 1), data: pic }));
  } else if (status.original_pic) {
    entries = [{ id: String(status.pid ?? "1"), data: { url: status.original_pic } }];
  } else {
    entries = [];
  }

  if (entries.length > 18) throw new Error("too_many_pictures");
  const expectedCount = Number(status.pic_num);
  if (Number.isInteger(expectedCount) && expectedCount > entries.length) throw new Error("picture_metadata_incomplete");
  const seen = new Set();
  return entries.map((entry, index) => {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(entry.id) || seen.has(entry.id)) throw new Error("invalid_or_duplicate_picture_id");
    seen.add(entry.id);
    const source = candidateUrl(entry.data);
    if (!source) throw new Error("picture_url_unavailable");
    return { mediaId: entry.id, position: index + 1, sourceUrl: source.url, sourceQuality: source.quality };
  });
}

export function normalizeStatus(status, accountUid) {
  if (!status || typeof status !== "object") throw new Error("invalid_status");
  const postId = String(status.idstr ?? status.id ?? "");
  if (!POST_ID.test(postId)) throw new Error("invalid_post_id");
  const author = status.user?.idstr ?? status.user?.id;
  if (author != null && String(author) !== accountUid) throw new Error("author_mismatch");
  if (status.retweeted_status || status.visible?.type > 0) return null;
  const text = pickText(status);
  const published = status.created_at ? new Date(status.created_at) : new Date(Number.NaN);
  if (Number.isNaN(published.getTime())) throw new Error("invalid_post_date");
  const media = extractMedia(status);
  if (!media.length) return null;
  const screenId = String(status.mblogid ?? postId);
  if (!/^[A-Za-z0-9]{1,32}$/.test(screenId)) throw new Error("invalid_permalink_id");
  return {
    postId,
    accountUid,
    permalink: `https://weibo.com/${accountUid}/${screenId}`,
    publishedAt: published.toISOString(),
    text,
    media,
  };
}

export function extractTimeline(payload) {
  if (!payload || typeof payload !== "object" || payload.error || !Array.isArray(payload.statuses)) {
    throw new Error(`weibo_timeline_unavailable${payload?.error_code ? `_${payload.error_code}` : ""}`);
  }
  return payload.statuses;
}
