import { describe, expect, it } from "vitest";
import {
  fetchBadgeMetric,
  fetchFullProfileMetrics,
  parsePublicContributionsHtml,
  parsePublicProfileHtml,
} from "../src/github.js";

describe("GitHub client, pagination, and multi-tier fallbacks", () => {
  it("paginates GraphQL repositories to compute accurate Repo Stars", async () => {
    let callCount = 0;
    const mockFetch: typeof fetch = async (_input, init) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        variables?: { after?: string };
      };
      if (!body.variables?.after) {
        return Response.json({
          data: {
            user: {
              repositories: {
                pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
                nodes: [
                  { stargazerCount: 50, primaryLanguage: { name: "Python", color: "#3572A5" } },
                  { stargazerCount: 19, primaryLanguage: { name: "Kotlin", color: "#A97BFF" } },
                ],
              },
            },
          },
        });
      }
      return Response.json({
        data: {
          user: {
            repositories: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                { stargazerCount: 1, primaryLanguage: { name: "TypeScript", color: "#3178c6" } },
              ],
            },
          },
        },
      });
    };

    const badge = await fetchBadgeMetric("willygailo", "repo-stars", "test-token", mockFetch);
    expect(callCount).toBe(2);
    expect(badge).toEqual({ label: "Repo Stars", value: "70", color: "0e75b6" });
  });

  it("aggregates multi-year GraphQL commit contributions and calendar days", async () => {
    let callIndex = 0;
    const mockFetch: typeof fetch = async () => {
      callIndex += 1;
      if (callIndex === 1) {
        return Response.json({
          data: {
            user: {
              name: "PENTESTER",
              login: "willygailo",
              pronouns: "he/him",
              followers: { totalCount: 13 },
              starredRepositories: { totalCount: 99 },
              repositories: {
                totalCount: 87,
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  { stargazerCount: 69, primaryLanguage: { name: "Python", color: "#3572A5" } },
                ],
              },
              contributionsCollection: {
                totalCommitContributions: 85,
                restrictedContributionsCount: 5,
                contributionYears: [2025, 2026],
                contributionCalendar: {
                  totalContributions: 100,
                  weeks: [
                    {
                      contributionDays: [
                        { date: "2026-11-21", contributionCount: 1 },
                        { date: "2026-11-22", contributionCount: 21 },
                      ],
                    },
                  ],
                },
              },
            },
          },
        });
      }
      return Response.json({
        data: {
          user: {
            y0: {
              totalCommitContributions: 40,
              restrictedContributionsCount: 0,
              contributionCalendar: {
                weeks: [
                  {
                    contributionDays: [{ date: "2025-06-15", contributionCount: 3 }],
                  },
                ],
              },
            },
            y1: {
              totalCommitContributions: 85,
              restrictedContributionsCount: 5,
              contributionCalendar: {
                weeks: [
                  {
                    contributionDays: [
                      { date: "2026-11-21", contributionCount: 1 },
                      { date: "2026-11-22", contributionCount: 21 },
                    ],
                  },
                ],
              },
            },
          },
        },
      });
    };

    const metrics = await fetchFullProfileMetrics(
      "willygailo",
      "test-token",
      "all_time",
      480,
      mockFetch,
      new Date("2026-11-22T12:00:00Z")
    );
    expect(metrics.publicRepos).toBe(87);
    expect(metrics.repoStarsReceived).toBe(69);
    expect(metrics.totalCommits).toBe(130);
    expect(metrics.streak.currentStreak).toBe(2);
    expect(metrics.streak.firstContributionDate).toBe("2025-06-15");
    expect(metrics.source).toBe("graphql");
  });

  it("falls back to REST cleanly when GraphQL fails with HTTP 401", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/graphql")) {
        return new Response("Bad credentials", { status: 401 });
      }
      if (url.includes("/users/willygailo/starred")) {
        return Response.json([{}], {
          headers: { link: '<https://api.github.com/user/1/starred?page=101>; rel="last"' },
        });
      }
      if (url.includes("/users/willygailo/repos")) {
        return Response.json([{ stargazers_count: 72, language: "Python" }]);
      }
      if (url.includes("/users/willygailo/contributions")) {
        return new Response(
          '<td id="d1" data-date="2026-12-07"></td><tool-tip for="d1">4 contributions on Dec 7.</tool-tip>'
        );
      }
      if (url.endsWith("/users/willygailo")) {
        return Response.json({ name: "PENTESTER", login: "willygailo", public_repos: 89, followers: 16 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const metrics = await fetchFullProfileMetrics(
      "willygailo",
      "expired-token",
      "all_time",
      480,
      mockFetch,
      new Date("2026-12-07T08:00:00Z")
    );
    expect(metrics.source).toBe("rest_fallback");
    expect(metrics.publicRepos).toBe(89);
    expect(metrics.starredRepos).toBe(101);
    expect(metrics.repoStarsReceived).toBe(72);
    expect(metrics.followers).toBe(16);
  });

  it("falls back to public profile HTML + repo snapshot JSON when REST returns HTTP 403", async () => {
    const sampleProfileHtml = `
      <span class="p-name vcard-fullname d-block overflow-hidden" itemprop="name">PENTESTER</span>
      <span itemprop="pronouns">he/him</span>
      <a href="https://github.com/willygailo?tab=followers">
        <span class="text-bold color-fg-default">17</span> followers
      </a>
      <a data-tab-item="repositories" href="/willygailo?tab=repositories">
        Repositories <span title="90" class="Counter">90</span>
      </a>
      <a data-tab-item="stars" href="/willygailo?tab=stars">
        Stars <span title="104" class="Counter">104</span>
      </a>
    `;

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://api.github.com/")) {
        return new Response("API rate limit exceeded", { status: 403 });
      }
      if (url === "https://github.com/willygailo") {
        return new Response(sampleProfileHtml, { status: 200 });
      }
      if (url.includes("/users/willygailo/contributions")) {
        return new Response(
          '<td id="d1" data-date="2026-12-07"></td><tool-tip for="d1">6 contributions on Dec 7.</tool-tip>'
        );
      }
      if (url.endsWith("/profile-snapshot.json")) {
        return Response.json({
          name: "PENTESTER",
          login: "willygailo",
          pronouns: "he/him",
          publicRepos: 86,
          starredRepos: 99,
          repoStarsReceived: 74,
          followers: 13,
          totalCommits: 140,
          languages: [{ name: "Python", color: "#3572A5", count: 48, percentage: 60 }],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const metrics = await fetchFullProfileMetrics(
      "willygailo",
      undefined,
      "all_time",
      480,
      mockFetch,
      new Date("2026-12-07T08:00:00Z"),
      "https://raw.githubusercontent.com/willygailo/willygailo/main/assets/profile-snapshot.json"
    );

    expect(metrics.source).toBe("html_snapshot_fallback");
    expect(metrics.followers).toBe(17);
    expect(metrics.publicRepos).toBe(90);
    expect(metrics.starredRepos).toBe(104);
    expect(metrics.repoStarsReceived).toBe(74);
    expect(metrics.languages).toHaveLength(1);
    expect(metrics.streak.totalContributions).toBe(6);
  });

  it("parses public GitHub profile HTML counters including compact k notation", () => {
    const html = `
      <span itemprop="name">  PENTESTER  </span>
      <span itemprop="pronouns">he/him</span>
      <a href="/willygailo?tab=followers"><span class="text-bold">1.4k</span></a>
      <a data-tab-item="i1repositories-tab"><span class="Counter" title="1,250">1.2k</span></a>
      <a data-tab-item="i2stars-tab"><span class="Counter">99</span></a>
    `;
    expect(parsePublicProfileHtml(html)).toEqual({
      name: "PENTESTER",
      pronouns: "he/him",
      followers: 1400,
      publicRepos: 1250,
      starredRepos: 99,
    });
  });

  it("parses GitHub public contributions HTML fragment accurately", () => {
    const html = `
      <table>
        <td id="day-1" data-date="2026-11-21" data-level="1"></td>
        <td data-date="2026-11-22" id="day-2" data-level="4"></td>
        <td id="day-3" data-date="2026-11-23" data-level="0"></td>
      </table>
      <tool-tip for="day-1">1 contribution on November 21.</tool-tip>
      <tool-tip for="day-2">21 contributions on November 22.</tool-tip>
      <tool-tip for="day-3">No contributions on November 23.</tool-tip>
    `;
    const parsed = parsePublicContributionsHtml(html);
    expect(parsed).toEqual([
      { date: "2026-11-21", count: 1 },
      { date: "2026-11-22", count: 21 },
      { date: "2026-11-23", count: 0 },
    ]);
  });
});
