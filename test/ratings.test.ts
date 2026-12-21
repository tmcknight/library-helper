import { test } from "node:test";
import assert from "node:assert/strict";
import { Ratings, isIsbn } from "../src/ratings.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const OL = { docs: [{ key: "/works/OL21745884W", ratings_average: 4.54, ratings_count: 211 }] };
const HC = { data: { editions: [{ book: { slug: "project-hail-mary", rating: 4.51, ratings_count: 10149 } }] } };

function fakeFetch(handlers: { hc?: () => Response; ol?: () => Response }) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.startsWith("https://api.hardcover.app/")) return (handlers.hc ?? (() => json(HC)))();
    if (url.startsWith("https://openlibrary.org/")) return (handlers.ol ?? (() => json(OL)))();
    throw new Error(`unexpected ${url}`);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

test("isIsbn: 10 and 13 digit forms, hyphens allowed", () => {
  assert.ok(isIsbn("9780593135204"));
  assert.ok(isIsbn("0-593-13520-2"));
  assert.ok(isIsbn("080442957x"));
  assert.ok(!isIsbn("12345"));
  assert.ok(!isIsbn("abc"));
});

test("without a Hardcover token only Open Library is asked", async () => {
  const { fetch, calls } = fakeFetch({});
  const ratings = await new Ratings({ fetch }).lookup(["9780593135204", "0593135202"]);
  assert.deepEqual(ratings, [{ source: "openlibrary", average: 4.54, count: 211, url: "https://openlibrary.org/works/OL21745884W" }]);
  assert.equal(calls.length, 1);
  const q = new URL(calls[0].url).searchParams.get("q");
  assert.equal(q, "isbn:0593135202 OR isbn:9780593135204");
});

test("with a token Hardcover comes first, sent as a bearer token", async () => {
  const { fetch, calls } = fakeFetch({});
  const ratings = await new Ratings({ fetch, hardcoverToken: "abc" }).lookup(["9780593135204"]);
  assert.deepEqual(ratings.map((r) => [r.source, r.count, r.url]), [
    ["hardcover", 10149, "https://hardcover.app/books/project-hail-mary"],
    ["openlibrary", 211, "https://openlibrary.org/works/OL21745884W"],
  ]);
  const hc = calls.find((c) => c.url.includes("hardcover"))!;
  assert.equal((hc.init?.headers as Record<string, string>).Authorization, "Bearer abc");
  assert.deepEqual(JSON.parse(String(hc.init?.body)).variables, { isbns: ["9780593135204"] });

  const { fetch: f2, calls: c2 } = fakeFetch({});
  await new Ratings({ fetch: f2, hardcoverToken: "Bearer xyz" }).lookup(["9780593135204"]);
  assert.equal((c2.find((c) => c.url.includes("hardcover"))!.init?.headers as Record<string, string>).Authorization, "Bearer xyz");
});

test("a failing or empty source is left out", async () => {
  const { fetch } = fakeFetch({ hc: () => json({ errors: [{ message: "bad token" }] }), ol: () => json({ docs: [] }) });
  const errors: unknown[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void errors.push(a);
  try {
    assert.deepEqual(await new Ratings({ fetch, hardcoverToken: "abc" }).lookup(["9780593135204"]), []);
  } finally {
    console.error = orig;
  }
  assert.equal(errors.length, 1);

  const { fetch: f2 } = fakeFetch({ hc: () => json({}, 500) });
  console.error = () => {};
  try {
    const r = await new Ratings({ fetch: f2, hardcoverToken: "abc" }).lookup(["9780593135204"]);
    assert.deepEqual(r.map((x) => x.source), ["openlibrary"]);
  } finally {
    console.error = orig;
  }
});

test("lookups are cached by ISBN set, until the TTL passes", async () => {
  const { fetch, calls } = fakeFetch({});
  const r = new Ratings({ fetch });
  await r.lookup(["9780593135204", "0593135202"]);
  await r.lookup(["0593135202", "978-0593135204"]);
  assert.equal(calls.length, 1);
  const short = new Ratings({ fetch, ttlMs: -1 });
  await short.lookup(["9780593135204"]);
  await short.lookup(["9780593135204"]);
  assert.equal(calls.length, 3);
});

test("no valid ISBNs means no requests", async () => {
  const { fetch, calls } = fakeFetch({});
  assert.deepEqual(await new Ratings({ fetch }).lookup(["nope"]), []);
  assert.equal(calls.length, 0);
});
