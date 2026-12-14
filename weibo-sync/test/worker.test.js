import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { pageHtml } from "../src/page.js";
import { downloadImage } from "../src/sync.js";

test("the private archive never exposes its API without login", async () => {
  const env = { ADMIN_TOKEN: "x".repeat(32) };
  const response = await worker.fetch(new Request("https://archive.example/api/posts"), env);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "login_required" });
});

test("login requires same-origin request and uses an HttpOnly cookie", async () => {
  const env = { ADMIN_TOKEN: "x".repeat(32) };
  const wrongOrigin = await worker.fetch(new Request("https://archive.example/api/session", {
    method: "POST", headers: { origin: "https://other.example" }, body: JSON.stringify({ token: env.ADMIN_TOKEN }),
  }), env);
  assert.equal(wrongOrigin.status, 403);
  const login = await worker.fetch(new Request("https://archive.example/api/session", {
    method: "POST", headers: { origin: "https://archive.example" }, body: JSON.stringify({ token: env.ADMIN_TOKEN }),
  }), env);
  assert.equal(login.status, 200);
  assert.match(login.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Strict/);
  const cookie = login.headers.get("set-cookie").split(";", 1)[0];
  const authenticated = await worker.fetch(new Request("https://archive.example/api/session", {
    headers: { cookie },
  }), env);
  assert.equal(authenticated.status, 200);
});

test("image download rejects redirects, wrong content and oversized files", async () => {
  const url = "https://wx3.sinaimg.cn/large/picture.jpg";
  await assert.rejects(downloadImage(url, async () => new Response(null, { status: 302 })), /picture_download_failed/);
  await assert.rejects(downloadImage(url, async () => new Response("html", { headers: { "content-type": "image/jpeg" } })), /picture_content_invalid/);
  await assert.rejects(downloadImage(url, async () => new Response(null, { headers: { "content-type": "image/jpeg", "content-length": "30000000" } })), /picture_too_large/);
  const chunk = new Uint8Array(10 * 1024 * 1024);
  chunk.set([0xff, 0xd8, 0xff]);
  const oversized = new Response(new ReadableStream({
    start(controller) { controller.enqueue(chunk); controller.enqueue(chunk); controller.enqueue(chunk); controller.close(); },
  }), { headers: { "content-type": "image/jpeg" } });
  await assert.rejects(downloadImage(url, async () => oversized), /picture_too_large/);
});

test("the archive page script parses and inserts post content as text", () => {
  const script = pageHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  assert.doesNotThrow(() => new Function(script));
  assert.match(script, /node\.textContent = content/);
});
