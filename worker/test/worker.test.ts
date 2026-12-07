import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";

const EDGE_CACHE_CONTROL =
  "public, max-age=900, stale-while-revalidate=3600, stale-if-error=86400";
const NO_STORE_CACHE_CONTROL = "no-cache, no-store, must-revalidate, max-age=0";

const MOCK_GRAPHQL_USER = {
  data: {
    user: {
      name: "PENTESTER",
      login: "willygailo",
      pronouns: "he/him",
      followers: { totalCount: 15 },
      starredRepositories: { totalCount: 100 },
      repositories: {
        totalCount: 88,
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          { stargazerCount: 40, primaryLanguage: { name: "Python", color: "#3572A5" } },
          { stargazerCount: 31, primaryLanguage: { name: "Kotlin", color: "#A97BFF" } },
        ],
      },
      contributionsCollection: {
        totalCommitContributions: 85,
        restrictedContributionsCount: 5,
        contributionYears: [2026],
        contributionCalendar: {
          totalContributions: 175,
          weeks: [
            {
              contributionDays: [
                { date: "2026-11-21", contributionCount: 2 },
                { date: "2026-11-22", contributionCount: 5 },
              ],
            },
          ],
        },
      },
    },
  },
};

describe("Worker HTTP endpoints", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns service index and health metadata with no-store headers", async () => {
    const rootRes = await exports.default.fetch("https://example.com/");
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("cache-control")).toBe(NO_STORE_CACHE_CONTROL);
    const rootJson = (await rootRes.json()) as {
      live: boolean;
      cacheEnabled: boolean;
      endpoints: string[];
    };
    expect(rootJson.live).toBe(true);
    expect(rootJson.cacheEnabled).toBe(true);
    expect(rootJson.endpoints).toContain("/badge/repo-stars");

    const healthRes = await exports.default.fetch("https://example.com/health");
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("cache-control")).toBe(NO_STORE_CACHE_CONTROL);
    const healthJson = (await healthRes.json()) as { ok: boolean; username: string };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.username).toBe("willygailo");
  });

  it("rejects non-GET requests and unknown paths cleanly", async () => {
    const postRes = await exports.default.fetch("https://example.com/card/stats", {
      method: "POST",
    });
    expect(postRes.status).toBe(405);

    const notFound = await exports.default.fetch("https://example.com/unknown");
    expect(notFound.status).toBe(404);
  });

  it("serves badge SVGs via Tier-3 fallback with edge cache headers when REST returns 403", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://api.github.com/")) {
        return new Response("Rate limit exceeded", { status: 403 });
      }
      if (url.endsWith("/profile-snapshot.json")) {
        return Response.json({
          name: "PENTESTER",
          login: "willygailo",
          publicRepos: 88,
          starredRepos: 100,
          repoStarsReceived: 71,
          followers: 15,
        });
      }
      return new Response("", { status: 404 });
    });

    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request("https://example.com/badge/repo-stars?nocache=0"),
      env,
      ctx
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe(EDGE_CACHE_CONTROL);
    const svg = await res.text();
    expect(svg).toContain("REPO STARS");
    expect(svg).toContain(">71<");
  });

  it("supports ?nocache=1 bypass header on SVG endpoints", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/profile-snapshot.json")) {
        return Response.json({ followers: 18 });
      }
      return new Response("", { status: 403 });
    });

    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request("https://example.com/badge/followers?nocache=1"),
      env,
      ctx
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe(NO_STORE_CACHE_CONTROL);
    const svg = await res.text();
    expect(svg).toContain("FOLLOWERS");
    expect(svg).toContain(">18<");
  });

  it("serves all live cards and badges from GraphQL when GH_TOKEN is configured", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
      if (parsed.query?.includes("y0:")) {
        return Response.json({
          data: {
            user: {
              y0: {
                totalCommitContributions: 85,
                restrictedContributionsCount: 5,
                contributionCalendar: {
                  weeks: [
                    {
                      contributionDays: [
                        { date: "2026-11-21", contributionCount: 2 },
                        { date: "2026-11-22", contributionCount: 5 },
                      ],
                    },
                  ],
                },
              },
            },
          },
        });
      }
      return Response.json(MOCK_GRAPHQL_USER);
    });

    const authedEnv: Env = { ...env, GH_TOKEN: "ghp_mock_secret_token" };

    for (const [path, expectedSnippet] of [
      ["/badge/followers", ">15<"],
      ["/badge/repos", ">88<"],
      ["/badge/starred", ">100<"],
      ["/badge/repo-stars", ">71<"],
      ["/card/stats", "88"],
      ["/card/streak", "Current Streak"],
      ["/card/languages", "Top Languages by Repo"],
      ["/card/activity", "PENTESTER&#39;s Contribution Graph"],
    ] as const) {
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request(`https://example.com${path}`), authedEnv, ctx);
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe(EDGE_CACHE_CONTROL);
      const svg = await res.text();
      expect(svg).toContain(expectedSnippet);
    }
  });

  it("returns compact 28px fallback badge on total upstream failure instead of 380x120 error card", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Total network outage"));

    const ctx = createExecutionContext();
    const badgeRes = await worker.fetch(
      new Request("https://example.com/badge/followers?nocache=1"),
      env,
      ctx
    );
    await waitOnExecutionContext(ctx);

    expect(badgeRes.status).toBe(200);
    expect(badgeRes.headers.get("cache-control")).toBe(NO_STORE_CACHE_CONTROL);
    const badgeSvg = await badgeRes.text();
    expect(badgeSvg).toContain('height="28"');
    expect(badgeSvg).toContain("FOLLOWERS");
    expect(badgeSvg).toContain(">N/A<");
    expect(badgeSvg).not.toContain("GitHub Stats Unavailable");
  });

  it("returns 502 error SVG with no-store headers on card routes when all upstream tiers fail", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("GitHub timeout"));

    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request("https://example.com/card/stats?nocache=1"),
      env,
      ctx
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(502);
    expect(res.headers.get("cache-control")).toBe(NO_STORE_CACHE_CONTROL);
    const svg = await res.text();
    expect(svg).toContain("GitHub Stats Unavailable");
  });
});
