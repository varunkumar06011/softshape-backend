// ─────────────────────────────────────────────────────────────────────────────
// googleReview.ts — the outlet's Google review link (customer review QR page)
// ─────────────────────────────────────────────────────────────────────────────
// Each outlet can save the review link Google gives it (Business Profile →
// "Ask for reviews"). It is stored in Outlet.enabledModules.googleReview as
// { url, enabled } — no extra column. The public review page sends customers
// to this link, so only https links on Google's own hosts are accepted: the
// page can never be used to redirect people to another site.
// ─────────────────────────────────────────────────────────────────────────────

/** Hosts Google uses for review / Business Profile links. */
export const GOOGLE_REVIEW_HOSTS = new Set([
  "g.page",
  "search.google.com",
  "google.com",
  "www.google.com",
  "maps.google.com",
  "maps.app.goo.gl",
  "goo.gl",
]);

const MAX_URL_LENGTH = 500;

export interface GoogleReviewSetting {
  url: string | null;
  enabled: boolean;
}

/**
 * Returns the cleaned link, or null when the input is empty.
 * Throws an Error with a message for the owner when the link is not usable.
 */
export function normalizeGoogleReviewUrl(raw: unknown): string | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  if (text.length > MAX_URL_LENGTH) throw new Error("Google review link is too long");
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("Enter the full Google review link, starting with https://");
  }
  if (url.protocol !== "https:") throw new Error("The Google review link must start with https://");
  if (!GOOGLE_REVIEW_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error("Use the review link from your Google Business Profile (for example https://g.page/r/…/review)");
  }
  if (url.username || url.password) throw new Error("Google review link is not valid");
  return url.toString();
}

/**
 * Validates the `googleReview` value sent from Admin settings.
 * Returns the value to store, or throws an Error with a message for the owner.
 * Turning it on needs a link; an empty link turns it off.
 */
export function parseGoogleReviewSetting(input: unknown): GoogleReviewSetting {
  if (!input || typeof input !== "object") throw new Error("googleReview must be an object");
  const body = input as { url?: unknown; enabled?: unknown };
  const url = normalizeGoogleReviewUrl(body.url);
  const enabled = Boolean(body.enabled) && url !== null;
  if (Boolean(body.enabled) && url === null) throw new Error("Add your Google review link before turning this on");
  return { url, enabled };
}

/** Reads the saved setting from an outlet's enabledModules JSON (never throws). */
export function readGoogleReviewSetting(enabledModules: unknown): GoogleReviewSetting {
  const saved = (enabledModules as Record<string, any> | null | undefined)?.googleReview;
  if (!saved || typeof saved !== "object") return { url: null, enabled: false };
  let url: string | null = null;
  try { url = normalizeGoogleReviewUrl(saved.url); } catch { url = null; }
  return { url, enabled: Boolean(saved.enabled) && url !== null };
}
