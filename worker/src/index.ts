import { WorkerEntrypoint, env as runtimeEnv } from "cloudflare:workers";
import {
  badgeFromFullMetrics,
  fallbackBadgeForType,
  fetchFullProfileMetrics,
} from "./github.js";
import { renderActivityCardSvg } from "./renderers/activityCard.js";
import { renderForTheBadgeSvg } from "./renderers/badges.js";
import { renderLanguagesCardSvg } from "./renderers/languagesCard.js";
import { renderStatsCardSvg } from "./renderers/statsCard.js";
import { renderStreakCardSvg } from "./renderers/streakCard.js";
import { getTodayIsoInOffset } from "./streak.js";
import { jsonResponse, renderErrorCard, svgResponse } from "./svgUtils.js";
import type { BadgeType, CommitsScope, FullProfileMetrics } from "./types.js";

const USERNAME_RE = /^[a-zA-Z0-9-]{1,39}$/;

const BADGE_ROUTES = new Map<string, BadgeType>([
  ["/badge/followers", "followers"],
  ["/badge/repos", "repos"],
  ["/badge/starred", "starred"],
  ["/badge/repo-stars", "repo-stars"],
]);

function parseUsername(url: URL, defaultUsername: string): string {
  const raw = url.searchParams.get("user")?.trim() || defaultUsername;
  if (!USERNAME_RE.test(raw)) {
    throw new Error("Invalid GitHub username parameter");
  }
  return raw;
}

function parseCommitsScope(url: URL, defaultScope: string): CommitsScope {
  const raw = url.searchParams.get("scope") || defaultScope;
  return raw === "last_year" ? "last_year" : "all_time";
}

function parseOffsetMinutes(url: URL, defaultMinutes: string): number {
  const raw = url.searchParams.get("tz") ?? defaultMinutes;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < -720 || parsed > 840) {
    return 480;
  }
  return Math.trunc(parsed);
}

function shouldBypassCache(url: URL): boolean {
  const flag = url.searchParams.get("nocache")?.toLowerCase();
  return flag === "1" || flag === "true";
}

/**
 * Internal cached snapshot entrypoint coalescing all 8 README badge/card routes
 * onto a single cached GitHub profile payload via Cloudflare Workers Caching.
 */
export class ProfileSnapshot extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const username = parseUsername(url, this.env.GITHUB_USERNAME || "willygailo");
    const scope = parseCommitsScope(url, this.env.COMMITS_SCOPE || "all_time");
    const offsetMinutes = parseOffsetMinutes(url, this.env.TIMEZONE_OFFSET_MINUTES || "480");
    const token = this.env.GH_TOKEN || undefined;

    if (!token) {
      console.warn(
        JSON.stringify({
          level: "warn",
          message: "GH_TOKEN not set; using REST/HTML fallback",
          username,
        })
      );
    }

    const metrics = await fetchFullProfileMetrics(
      username,
      token,
      scope,
      offsetMinutes,
      fetch,
      new Date(),
      this.env.FALLBACK_SNAPSHOT_URL
    );
    return jsonResponse(metrics, 200, true);
  }
}

async function resolveProfileMetrics(
  username: string,
  scope: CommitsScope,
  offsetMinutes: number,
  env: Env,
  ctx: ExecutionContext,
  bypassCache: boolean
): Promise<FullProfileMetrics> {
  const canUseLoopback =
    !bypassCache &&
    Boolean(ctx.exports?.ProfileSnapshot) &&
    env.GH_TOKEN === (runtimeEnv as Env).GH_TOKEN;

  if (canUseLoopback) {
    const snapshotUrl = new URL("https://snapshot.internal/metrics");
    snapshotUrl.searchParams.set("user", username);
    snapshotUrl.searchParams.set("scope", scope);
    snapshotUrl.searchParams.set("tz", String(offsetMinutes));

    const res = await ctx.exports.ProfileSnapshot.fetch(snapshotUrl.toString());
    if (res.ok) {
      return (await res.json()) as FullProfileMetrics;
    }
    const text = await res.text();
    throw new Error(text || `ProfileSnapshot returned HTTP ${res.status}`);
  }

  const token = env.GH_TOKEN || undefined;
  if (!token) {
    console.warn(
      JSON.stringify({
        level: "warn",
        message: "GH_TOKEN not set; using REST/HTML fallback",
        username,
      })
    );
  }

  return fetchFullProfileMetrics(
    username,
    token,
    scope,
    offsetMinutes,
    fetch,
    new Date(),
    env.FALLBACK_SNAPSHOT_URL
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (path === "/") {
      return jsonResponse({
        service: "willygailo-profile-stats",
        live: true,
        cacheEnabled: true,
        endpoints: [
          "/badge/followers",
          "/badge/repos",
          "/badge/starred",
          "/badge/repo-stars",
          "/card/stats",
          "/card/streak",
          "/card/languages",
          "/card/activity",
          "/health",
        ],
      });
    }

    if (path === "/health") {
      return jsonResponse({
        ok: true,
        username: env.GITHUB_USERNAME,
        hasToken: Boolean(env.GH_TOKEN),
        cacheEnabled: true,
        timestamp: new Date().toISOString(),
      });
    }

    const badgeType = BADGE_ROUTES.get(path);
    const isSupportedCard =
      path === "/card/languages" ||
      path === "/card/stats" ||
      path === "/card/streak" ||
      path === "/card/activity";

    if (!badgeType && !isSupportedCard) {
      return jsonResponse({ error: "Not found", path }, 404);
    }

    const bypassCache = shouldBypassCache(url);
    const cacheable = !bypassCache;

    try {
      const username = parseUsername(url, env.GITHUB_USERNAME || "willygailo");
      const scope = parseCommitsScope(url, env.COMMITS_SCOPE || "all_time");
      const offsetMinutes = parseOffsetMinutes(url, env.TIMEZONE_OFFSET_MINUTES || "480");

      const metrics = await resolveProfileMetrics(
        username,
        scope,
        offsetMinutes,
        env,
        ctx,
        bypassCache
      );

      if (badgeType) {
        const badge = badgeFromFullMetrics(metrics, badgeType);
        console.log(
          JSON.stringify({
            message: "rendered badge",
            path,
            username,
            value: badge.value,
            source: metrics.source,
          })
        );
        return svgResponse(renderForTheBadgeSvg(badge), 200, cacheable);
      }

      if (path === "/card/languages") {
        console.log(
          JSON.stringify({
            message: "rendered languages card",
            username,
            languageCount: metrics.languages.length,
            source: metrics.source,
          })
        );
        return svgResponse(renderLanguagesCardSvg(metrics.languages), 200, cacheable);
      }

      const currentYear = Number(getTodayIsoInOffset(offsetMinutes).slice(0, 4));

      console.log(
        JSON.stringify({
          message: "rendered profile card",
          path,
          username,
          source: metrics.source,
          repoStars: metrics.repoStarsReceived,
          repos: metrics.publicRepos,
          followers: metrics.followers,
          totalCommits: metrics.totalCommits,
        })
      );

      if (path === "/card/stats") {
        return svgResponse(renderStatsCardSvg(metrics), 200, cacheable);
      }
      if (path === "/card/streak") {
        return svgResponse(renderStreakCardSvg(metrics.streak, currentYear), 200, cacheable);
      }
      return svgResponse(renderActivityCardSvg(metrics.name, metrics.recentDays), 200, cacheable);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Unknown error";
      console.error(
        JSON.stringify({
          message: "request failed",
          path,
          error: detail,
        })
      );

      // Never return an oversized 380x120 error box for a 28px hero badge.
      if (badgeType) {
        return svgResponse(renderForTheBadgeSvg(fallbackBadgeForType(badgeType)), 200, false);
      }
      return svgResponse(renderErrorCard("GitHub Stats Unavailable", detail), 502, false);
    }
  },
} satisfies ExportedHandler<Env>;
