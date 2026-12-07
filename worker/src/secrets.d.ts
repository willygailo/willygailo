// Runtime secret injected via `wrangler secret put GH_TOKEN` (not stored in wrangler.jsonc).
declare namespace Cloudflare {
  interface Env {
    readonly GH_TOKEN?: string;
    readonly FALLBACK_SNAPSHOT_URL?: string;
  }
}

interface Env {
  readonly GH_TOKEN?: string;
  readonly FALLBACK_SNAPSHOT_URL?: string;
}
