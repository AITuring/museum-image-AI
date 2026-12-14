import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncOnce } from "../src/sync.js";

const PYTHON_SQLITE = `
import json, sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.row_factory = sqlite3.Row
conn.execute('PRAGMA foreign_keys=ON')
payload = json.load(sys.stdin)
if 'schema' in payload:
    conn.executescript(payload['schema'])
    print('{}')
else:
    if len(payload['statements']) > 1:
        conn.execute('BEGIN')
    results = []
    for statement in payload['statements']:
        cursor = conn.execute(statement['sql'], statement['params'])
        results.append({'rows': [dict(row) for row in cursor.fetchall()] if cursor.description else []})
    conn.commit()
    print(json.dumps(results))
`;

class SqliteD1 {
  constructor(file) { this.file = file; }
  query(statements) {
    return JSON.parse(execFileSync("python3", ["-c", PYTHON_SQLITE, this.file], {
      input: JSON.stringify({ statements }), encoding: "utf8",
    }));
  }
  prepare(sql) {
    const make = (params) => ({
      sql, params,
      bind: (...values) => make(values),
      first: async () => this.query([{ sql, params }])[0].rows[0] ?? null,
      all: async () => ({ results: this.query([{ sql, params }])[0].rows }),
      run: async () => this.query([{ sql, params }])[0],
    });
    return make([]);
  }
  async batch(statements) { return this.query(statements); }
}

test("real SQLite transactions keep a post idempotent and preserve old text on media failure", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "weibo-sync-test-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, "archive.sqlite");
  execFileSync("python3", ["-c", PYTHON_SQLITE, file], {
    input: JSON.stringify({ schema: readFileSync(new URL("../migrations/0001_initial.sql", import.meta.url), "utf8") }),
    encoding: "utf8",
  });
  const objects = new Map();
  const env = {
    WEIBO_UID: "7734200964", WEIBO_ACCESS_TOKEN: "test-token", SYNC_PAGES: "1", SYNC_POST_LIMIT: "5",
    DB: new SqliteD1(file),
    MEDIA: { put: async (key, bytes) => objects.set(key, bytes) },
  };
  const pic = (id) => ({ pic_id: id, thumbnail_pic: `https://wx3.sinaimg.cn/thumb/${id}.jpg` });
  let status = {
    idstr: "5357835627004524", mblogid: "Rogzgtocc", user: { idstr: env.WEIBO_UID },
    created_at: "2026-10-25T01:17:00Z", text_raw: "第一版完整正文",
    pic_num: 2, pic_urls: [pic("a"), pic("b")],
  };
  const fetcher = async (input) => {
    const url = new URL(input);
    if (url.hostname === "api.weibo.com") return Response.json({ statuses: [status] });
    if (url.pathname.endsWith("/c.jpg")) return new Response(null, { status: 503 });
    return new Response(Uint8Array.from([0xff, 0xd8, 0xff, 0, 1]), {
      headers: { "content-type": "image/jpeg" },
    });
  };

  const first = await syncOnce(env, fetcher);
  assert.equal(first.status, "success");
  assert.equal(first.saved, 1);
  assert.equal(objects.size, 2);
  const second = await syncOnce(env, fetcher);
  assert.equal(second.skipped, 1);
  assert.equal(objects.size, 2);

  status = { ...status, text_raw: "第二版完整正文", pic_num: 3,
    pic_urls: [pic("a"), pic("b"), pic("c")] };
  const failed = await syncOnce(env, fetcher);
  assert.equal(failed.status, "partial");
  const retained = await env.DB.prepare("SELECT text, media_count FROM posts WHERE post_id = ?")
    .bind(status.idstr).first();
  assert.deepEqual(retained, { text: "第一版完整正文", media_count: 2 });

  status = { ...status, pic_num: 2, pic_urls: [pic("a"), pic("b")] };
  const edited = await syncOnce(env, fetcher);
  assert.equal(edited.saved, 1);
  const versions = await env.DB.prepare("SELECT text FROM post_versions WHERE post_id = ? ORDER BY observed_at")
    .bind(status.idstr).all();
  assert.deepEqual(versions.results.map((row) => row.text).sort(), ["第一版完整正文", "第二版完整正文"]);
});
