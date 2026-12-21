// Reader ratings for a title, looked up by ISBN: Open Library always (no key needed), and
// Hardcover when HARDCOVER_TOKEN is set (its API wants a personal token from
// hardcover.app/account/api). Each source is best-effort: one that fails or times out is
// left out rather than failing the lookup. Results are cached in memory for a day.

export interface Rating {
  source: "hardcover" | "openlibrary";
  average: number; // out of 5
  count: number;
  url: string;
}

export interface RatingsOptions {
  hardcoverToken?: string;
  fetch?: typeof fetch;
  ttlMs?: number;
  timeoutMs?: number;
}

const ISBN = /^(?:\d{9}[\dX]|\d{13})$/;
export const normalizeIsbn = (s: string) => s.replace(/[\s-]/g, "").toUpperCase();
export const isIsbn = (s: string) => ISBN.test(normalizeIsbn(s));

const HARDCOVER_QUERY = `query($isbns: [String!]) {
  editions(where: {_or: [{isbn_13: {_in: $isbns}}, {isbn_10: {_in: $isbns}}]}, limit: 1) {
    book { slug rating ratings_count }
  }
}`;

const MAX_CACHE = 1000;

export class Ratings {
  private readonly opts: Required<Omit<RatingsOptions, "hardcoverToken">> & { hardcoverToken?: string };
  private readonly cache = new Map<string, { at: number; value: Promise<Rating[]> }>();

  constructor(opts: RatingsOptions = {}) {
    this.opts = { fetch: globalThis.fetch, ttlMs: 86_400_000, timeoutMs: 5000, ...opts };
  }

  get sources(): Rating["source"][] {
    return this.opts.hardcoverToken ? ["hardcover", "openlibrary"] : ["openlibrary"];
  }

  // isbns are all the ISBNs of one edition (Vega lists the 13 and the 10 separately).
  lookup(isbns: string[]): Promise<Rating[]> {
    const ids = [...new Set(isbns.map(normalizeIsbn).filter((s) => ISBN.test(s)))].sort();
    if (!ids.length) return Promise.resolve([]);
    const key = ids.join(",");
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.opts.ttlMs) return hit.value;
    // fetchAll never rejects: a failing source is logged and left out.
    const value = this.fetchAll(ids);
    this.cache.delete(key);
    this.cache.set(key, { at: Date.now(), value });
    if (this.cache.size > MAX_CACHE) this.cache.delete(this.cache.keys().next().value!);
    return value;
  }

  private async fetchAll(isbns: string[]): Promise<Rating[]> {
    const lookups = [this.hardcover(isbns), this.openLibrary(isbns)];
    const settled = await Promise.allSettled(lookups);
    return settled.flatMap((r) => {
      if (r.status === "rejected") {
        console.error("ratings lookup failed:", r.reason instanceof Error ? r.reason.message : r.reason);
        return [];
      }
      return r.value ? [r.value] : [];
    });
  }

  private async getJson(url: string, init: RequestInit = {}): Promise<unknown> {
    const res = await this.opts.fetch(url, { ...init, signal: AbortSignal.timeout(this.opts.timeoutMs) });
    if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
    return res.json();
  }

  private async hardcover(isbns: string[]): Promise<Rating | undefined> {
    const token = this.opts.hardcoverToken;
    if (!token) return undefined;
    const body = (await this.getJson("https://api.hardcover.app/v1/graphql", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // Hardcover's docs give the token with its "Bearer " prefix; accept it either way.
        Authorization: /^bearer\s/i.test(token) ? token : `Bearer ${token}`,
      },
      body: JSON.stringify({ query: HARDCOVER_QUERY, variables: { isbns } }),
    })) as { data?: { editions?: { book?: { slug?: string; rating?: number | null; ratings_count?: number } }[] }; errors?: { message: string }[] };
    if (body.errors?.length) throw new Error(`hardcover: ${body.errors[0].message}`);
    const book = body.data?.editions?.[0]?.book;
    if (!book?.slug || !book.ratings_count || book.rating == null) return undefined;
    return { source: "hardcover", average: book.rating, count: book.ratings_count, url: `https://hardcover.app/books/${encodeURIComponent(book.slug)}` };
  }

  private async openLibrary(isbns: string[]): Promise<Rating | undefined> {
    const url = new URL("https://openlibrary.org/search.json");
    url.searchParams.set("q", isbns.map((i) => `isbn:${i}`).join(" OR "));
    url.searchParams.set("fields", "key,ratings_average,ratings_count");
    url.searchParams.set("limit", "1");
    const body = (await this.getJson(url.href)) as { docs?: { key?: string; ratings_average?: number; ratings_count?: number }[] };
    const doc = body.docs?.[0];
    if (!doc?.key || !doc.ratings_count || doc.ratings_average == null) return undefined;
    return { source: "openlibrary", average: doc.ratings_average, count: doc.ratings_count, url: `https://openlibrary.org${doc.key}` };
  }
}
