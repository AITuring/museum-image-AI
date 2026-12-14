import test from "node:test";
import assert from "node:assert/strict";
import { extractMedia, isAllowedImageUrl, normalizeStatus, plainText } from "../src/weibo.js";

const uid = "7734200964";
const photo = "https://wx3.sinaimg.cn/large/picture.jpg";

test("keeps full text and the original order of a multi-image post", () => {
  const post = normalizeStatus({
    idstr: "5357835627004524", mblogid: "Rogzgtocc", user: { idstr: uid },
    created_at: "Sun Oct 25 09:17:00 +0800 2026", isLongText: true,
    longText: { longTextContent: "南宋·林椿《果熟来禽图》<br>绢本设色" },
    pic_num: 2, pic_ids: ["second", "first"],
    pic_infos: {
      first: { largest: { url: "https://wx4.sinaimg.cn/large/first.jpg" } },
      second: { largest: { url: photo } },
    },
  }, uid);
  assert.equal(post.text, "南宋·林椿《果熟来禽图》\n绢本设色");
  assert.deepEqual(post.media.map(({ mediaId }) => mediaId), ["second", "first"]);
  assert.deepEqual(post.media.map(({ sourceQuality }) => sourceQuality), ["largest", "largest"]);
  assert.equal(post.permalink, `https://weibo.com/${uid}/Rogzgtocc`);
});

test("fails closed when a long post or one of its pictures is missing", () => {
  const base = { idstr: "123", created_at: "2026-10-25T01:17:00Z", text: "...", isLongText: true,
    pic_urls: [{ thumbnail_pic: photo }], pic_num: 1 };
  assert.throws(() => normalizeStatus(base, uid), /long_text_unavailable/);
  assert.throws(() => extractMedia({ pic_num: 2, pic_urls: [{ url: photo }] }), /picture_metadata_incomplete/);
  assert.equal(extractMedia({ pic_num: "1", pic_urls: [{ thumbnail_pic: photo }] })[0].sourceQuality, "thumbnail");
  assert.deepEqual(extractMedia({ pic_ids: ["stable-id"], pic_urls: [{ thumbnail_pic: photo }] })
    .map((item) => item.mediaId), ["stable-id"]);
});

test("never fetches an image from a non-Weibo host or a redirect URL", () => {
  assert.equal(isAllowedImageUrl(photo), true);
  assert.equal(isAllowedImageUrl("https://wx3.sinaimg.cn.evil.example/p.jpg"), false);
  assert.equal(isAllowedImageUrl("http://wx3.sinaimg.cn/p.jpg"), false);
  assert.throws(() => extractMedia({ pic_urls: [{ url: "https://127.0.0.1/internal" }] }), /picture_url_unavailable/);
});

test("filters reposts and non-public posts before importing", () => {
  const base = { idstr: "123", created_at: "2026-10-25T01:17:00Z", text: "正文", original_pic: photo };
  assert.equal(normalizeStatus({ ...base, retweeted_status: {} }, uid), null);
  assert.equal(normalizeStatus({ ...base, visible: { type: 1 } }, uid), null);
});

test("HTML text is converted to visible plain text", () => {
  assert.equal(plainText("甲&amp;乙<br/>丙&#x1f426;<script>bad</script>"), "甲&乙\n丙🐦");
});
