"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { HUB_URL, NOTRACK_MAX_AGE, VISITOR_COOKIE, hasNotrackCookie } from "./cookie.js";

export { HUB_URL, hasNotrackCookie } from "./cookie.js";

/** Same-origin relay (createTrackHandler in @qviks/track/server). The browser never calls Qviks. */
const ENDPOINT = "/api/track";

// Module-level dedupe cache: catches StrictMode double-mount AND remounts
// triggered by Provider tree changes (theme/locale switch, layout swap).
// Keyed by `site|pathname`; entries auto-expire after DEDUPE_WINDOW_MS.
const recentTracks = new Map<string, number>();
const DEDUPE_WINDOW_MS = 5_000;
// `site|pathname` -> the recentTracks timestamp of the pageview whose `engaged`
// was already sent, so a remount listens again but never sends it twice.
const engagedFor = new Map<string, number>();

// Engagement = the human signal. A pageview is recorded for everyone (bots that
// run JS included); `engaged` follows only once the page was VISIBLE for a while
// AND got a real input (scroll, wheel, pointer, touch, key). Most bots load and
// leave within a second or never touch the page, so "has engaged" is what the
// report counts as a human visit. Not proof: a scripted headless browser can
// fake it, but that is rare at our volumes and the signals are kept in meta.
const ENGAGE_MIN_VISIBLE_MS = 3_000;
// Visible this long with no input at all still counts (reading a short page on a
// phone without touching it), flagged as via "time" so it can be told apart.
const ENGAGE_TIME_ONLY_MS = 30_000;
const ENGAGE_INPUTS = ["scroll", "wheel", "pointerdown", "pointermove", "touchstart", "keydown"] as const;

export function getOrCreateVisitorId(): string {
  // Fallback for non-secure contexts (http on LAN, older Safari)
  const newId = crypto.randomUUID?.() ?? `${Math.random().toString(36).slice(2)}${Date.now()}`;
  let id: string = newId;
  try {
    const stored = localStorage.getItem("qviks-vid");
    if (stored) id = stored;
    else localStorage.setItem("qviks-vid", newId);
  } catch {
    // localStorage blocked (private mode, storage full, etc.)
  }
  // Mirror for the server side (lead form -> the visit it came from), refreshed on every call.
  try {
    const secure = location.protocol === "https:" ? "; Secure" : "";
    document.cookie = `${VISITOR_COOKIE}=${id}; Path=/; Max-Age=${NOTRACK_MAX_AGE}; SameSite=Lax${secure}`;
  } catch {
    // no document (not in a browser)
  }
  return id;
}

// sendBeacon survives unload and doesn't open a fetch lifecycle:
// ~half the client overhead vs. fetch() for fire-and-forget.
function sendTrack(payload: Record<string, unknown>) {
  const body = JSON.stringify(payload);
  if (navigator.sendBeacon) {
    navigator.sendBeacon(ENDPOINT, new Blob([body], { type: "application/json" }));
    return;
  }
  fetch(ENDPOINT, {
    method: "POST",
    keepalive: true,
    headers: { "Content-Type": "application/json" },
    body,
  }).catch(() => {});
}

/**
 * Only the red "back" button, for sites that track nothing (e.g. a child's static page).
 * useTrack already includes it.
 */
export function useBackButton() {
  useEffect(showBackButton, []);
}

/**
 * Tracks pageviews (+ one `engaged` per page) of the page/layout it is in.
 * @param site  Analytics surface name stored in Qviks ("mikistec", "joymeseci", ...).
 *
 * Deliberately NOT using useSearchParams(): that hook opts the entire subtree into
 * dynamic rendering. UTM params are read from window.location.search inside the effect.
 */
export function useTrack(site: string) {
  const pathname = usePathname();

  // Before the opt-out check: the owner clicks through his portfolio too.
  useEffect(showBackButton, []);

  useEffect(() => {
    // Owner opt-out: the relay drops these beacons anyway, skipping saves the
    // requests. ?notrack=1|0 is handled server-side (notrackRedirect).
    if (hasNotrackCookie(document.cookie)) return;

    const key = `${site}|${pathname}`;
    const now = Date.now();
    const last = recentTracks.get(key);
    const isDuplicate = !!last && now - last < DEDUPE_WINDOW_MS;
    if (!isDuplicate) recentTracks.set(key, now);
    const pageviewAt = isDuplicate ? last : now;

    const visitorId = getOrCreateVisitorId();
    const sp = new URLSearchParams(window.location.search);
    // ?p= : per-recipient token on prospect demo links (/demo/<slug>?p=<contact id>).
    // Kept in meta so a visit can be tied back to the contact who was mailed the
    // link. No token = the visit is recorded but belongs to nobody.
    const p = sp.get("p");
    // Ad click ids: FB in-app browser often drops the referrer, fbclid survives.
    const click = sp.has("fbclid") ? "fb" : sp.has("gclid") ? "google" : undefined;
    const meta = p || click ? { p: p ?? undefined, click } : undefined;
    if (!isDuplicate) sendTrack({
      site,
      path: pathname,
      referrer: document.referrer || undefined,
      utm_source: sp.get("utm_source") ?? undefined,
      utm_medium: sp.get("utm_medium") ?? undefined,
      utm_campaign: sp.get("utm_campaign") ?? undefined,
      visitor_id: visitorId,
      event: "pageview",
      meta,
      wd: navigator.webdriver || undefined,
    });

    const stopClicks = trackClicks(site, pathname, visitorId);
    const stopDepth = trackDepth(site, pathname, visitorId);
    const stopEngaged = trackEngaged();
    return () => {
      stopClicks();
      stopDepth();
      stopEngaged?.();
    };

    // ─── Engagement ─────────────────────────────────────────────────────────
    function trackEngaged(): (() => void) | undefined {
      if (engagedFor.get(key) === pageviewAt) return;
      const start = Date.now();
      let visibleMs = 0;
      let visibleSince: number | null = document.visibilityState === "visible" ? start : null;
      let input: string | null = null;
      let done = false;

      const elapsedVisible = () => visibleMs + (visibleSince ? Date.now() - visibleSince : 0);
      const check = () => {
        if (done) return;
        const ms = elapsedVisible();
        const via = input && ms >= ENGAGE_MIN_VISIBLE_MS ? input : ms >= ENGAGE_TIME_ONLY_MS ? "time" : null;
        if (!via) return;
        done = true;
        engagedFor.set(key, pageviewAt!);
        cleanup();
        sendTrack({
          site,
          path: pathname,
          visitor_id: visitorId,
          event: "engaged",
          meta: { via, ms: Math.round(ms), p: p ?? undefined },
          wd: navigator.webdriver || undefined,
        });
      };
      const onInput = (e: Event) => {
        // isTrusted = generated by the user agent, not dispatchEvent() from a script.
        if (!e.isTrusted || input) return;
        input = e.type === "pointerdown" || e.type === "pointermove" ? "pointer" : e.type === "touchstart" ? "touch" : e.type;
        check();
      };
      const onVisibility = () => {
        if (document.visibilityState === "visible") visibleSince ??= Date.now();
        else if (visibleSince) {
          visibleMs += Date.now() - visibleSince;
          visibleSince = null;
        }
      };
      const timer = window.setInterval(check, 1_000);
      const cleanup = () => {
        window.clearInterval(timer);
        for (const t of ENGAGE_INPUTS) window.removeEventListener(t, onInput, { capture: true });
        document.removeEventListener("visibilitychange", onVisibility);
      };
      // capture: `scroll` doesn't bubble, and many pages scroll an inner
      // overflow container (window.scrollY stays 0), so listen on the way down.
      for (const t of ENGAGE_INPUTS) window.addEventListener(t, onInput, { passive: true, capture: true });
      document.addEventListener("visibilitychange", onVisibility);
      return cleanup;
    }
  }, [pathname, site]);
}

// ─── Back button ────────────────────────────────────────────────────────────
// Portfolio links on our own sites end with ?from=<key> (or ?from=<key>/<lang>, or
// ?from=<key>/<lang>/<page> to return to that page instead of the portfolio).
// The visitor then sees a red "back" button on every page of this site for the
// rest of the tab session. Only the keys below are accepted (no open redirect).
const BACK_TARGETS: Record<string, { url: string; label: string }> = {
  mikistec: { url: "https://mikistec.com", label: "mikistec.com" },
};
const BACK_STORAGE = "qviks-back";
const BACK_ID = "qviks-back";

function backHref(from: string): string | null {
  const [key, lang, page] = from.split("/");
  const target = BACK_TARGETS[key];
  if (!target) return null;
  // Local testing: came from localhost, go back there.
  let origin = target.url;
  try {
    const ref = new URL(document.referrer);
    if (ref.hostname === "localhost") origin = ref.origin;
  } catch {
    // no referrer
  }
  const path = lang && /^[a-z]{2}$/.test(lang) ? `/${lang}` : "";
  // A page slug (letters, digits, dashes only) returns there; otherwise the portfolio.
  if (page && /^[a-z0-9-]+$/.test(page)) return `${origin}${path}/${page}`;
  return `${origin}${path}#work`;
}

// Runs once per full page load, so the referrer is the page before this load.
function sameOriginReferrer(): boolean {
  try {
    return new URL(document.referrer).origin === window.location.origin;
  } catch {
    return false;
  }
}

function showBackButton() {
  if (document.getElementById(BACK_ID)) return;
  let from = new URLSearchParams(window.location.search).get("from");
  try {
    if (from && backHref(from)) sessionStorage.setItem(BACK_STORAGE, from);
    else if (!sameOriginReferrer()) {
      // Fresh entry (typed URL, bookmark, search): the portfolio visit is over.
      sessionStorage.removeItem(BACK_STORAGE);
      from = null;
    } else from = sessionStorage.getItem(BACK_STORAGE);
  } catch {
    // sessionStorage blocked: show it only on the landing page
  }
  if (!from) return;
  const href = backHref(from);
  const target = BACK_TARGETS[from.split("/")[0]];
  if (!href || !target) return;

  // The visitor's language on the site they came from (html lang is unreliable here).
  const lang = from.split("/")[1];
  const word = lang === "sk" ? "Späť na" : lang === "cs" ? "Zpět na" : "Back to";
  const a = document.createElement("a");
  a.id = BACK_ID;
  a.href = href;
  a.textContent = `← ${word} ${target.label}`;
  // Inline styles: no Tailwind scan of node_modules.
  Object.assign(a.style, {
    position: "fixed",
    // Bottom left: the top is every site's header, bottom right its chat buttons.
    bottom: "16px",
    left: "16px",
    zIndex: "2147483646",
    padding: "10px 18px",
    borderRadius: "9999px",
    background: "#dc2626",
    color: "#fff",
    font: "600 15px/1.2 system-ui, -apple-system, sans-serif",
    textDecoration: "none",
    whiteSpace: "nowrap",
    boxShadow: "0 4px 14px rgba(0,0,0,0.25)",
  });
  document.body.appendChild(a);
}

// ─── Read depth ─────────────────────────────────────────────────────────────
// How far down the page the visitor got (max % of the page height seen), how long
// the page was visible, and which sections (`section[id]`, else any `[id]` block)
// came into view, in order. Kept in memory and sent as ONE `experience` event
// (meta.x = "page") when the page is hidden or left, only if something changed
// since the last send. Reuses an event Qviks already accepts: no Qviks change.
const DEPTH_MAX_SECTIONS = 30;

function trackDepth(site: string, path: string, visitorId: string): () => void {
  let visibleMs = 0;
  let visibleSince: number | null = document.visibilityState === "visible" ? Date.now() : null;
  let maxPct = 0;
  const seen: string[] = [];
  let lastSent = "";

  const measure = () => {
    const doc = document.documentElement;
    const h = Math.max(doc.scrollHeight, document.body?.scrollHeight ?? 0);
    if (!h) return;
    const pct = Math.min(100, Math.round(((window.scrollY + window.innerHeight) / h) * 100));
    if (pct > maxPct) maxPct = pct;
  };
  let raf = 0;
  const onScroll = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      measure();
    });
  };

  let io: IntersectionObserver | null = null;
  const watchSections = () => {
    if (typeof IntersectionObserver === "undefined") return;
    let els = Array.from(document.querySelectorAll("section[id]"));
    if (!els.length) els = Array.from(document.querySelectorAll("main [id], body > div [id]")).filter((e) => e.clientHeight > 200);
    if (!els.length) return;
    io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const id = (e.target as HTMLElement).id.slice(0, 24);
          if (!seen.includes(id) && seen.length < DEPTH_MAX_SECTIONS) seen.push(id);
        }
      },
      { threshold: 0.3 },
    );
    els.forEach((el) => io!.observe(el));
  };

  const flush = () => {
    if (hasNotrackCookie(document.cookie)) return;
    const ms = visibleMs + (visibleSince ? Date.now() - visibleSince : 0);
    const meta = { x: "page", d: maxPct, ms: Math.round(ms), s: seen };
    const key = `${maxPct}|${seen.length}|${Math.round(ms / 5000)}`;
    if (key === lastSent || ms < 500) return;
    lastSent = key;
    sendTrack({ site, path, visitor_id: visitorId, event: "experience", meta, wd: navigator.webdriver || undefined });
  };
  const onVisibility = () => {
    if (document.visibilityState === "visible") visibleSince ??= Date.now();
    else {
      if (visibleSince) visibleMs += Date.now() - visibleSince;
      visibleSince = null;
      flush();
    }
  };

  // Hash links (#darcek) scroll after load: measure once things settle.
  const t = setTimeout(() => {
    measure();
    watchSections();
  }, 600);
  window.addEventListener("scroll", onScroll, { passive: true });
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    clearTimeout(t);
    if (raf) cancelAnimationFrame(raf);
    io?.disconnect();
    window.removeEventListener("scroll", onScroll);
    document.removeEventListener("visibilitychange", onVisibility);
    if (visibleSince) visibleMs += Date.now() - visibleSince;
    visibleSince = null;
    flush(); // client-side navigation to another page
  };
}

// ─── Clicks ─────────────────────────────────────────────────────────────────
// Clicks on links and buttons only (never empty space, never what was typed),
// kept in memory and sent as ONE `clicks` event when the page is hidden or left
// (the standard analytics pattern: visibilitychange -> sendBeacon).
const CLICKABLE = "a[href],button,[role=button],input[type=submit],input[type=button]";
const CLICKS_MAX_BYTES = 900; // Qviks drops meta over 1024 bytes

function clickLabel(el: Element): string {
  const raw = el.getAttribute("aria-label") || (el as HTMLElement).innerText || (el as HTMLInputElement).value || el.getAttribute("title") || "";
  return raw.replace(/\s+/g, " ").trim().slice(0, 40);
}

function trackClicks(site: string, path: string, visitorId: string): () => void {
  const start = Date.now();
  let clicks: { l: string; h?: string; s: number }[] = [];
  let total = 0;

  const flush = () => {
    if (!total || hasNotrackCookie(document.cookie)) return;
    // Oldest first; drop the newest ones that don't fit, `n` still counts them all.
    let list = clicks;
    while (list.length && new TextEncoder().encode(JSON.stringify(list)).length > CLICKS_MAX_BYTES) list = list.slice(0, -1);
    sendTrack({ site, path, visitor_id: visitorId, event: "clicks", meta: { n: total, c: list }, wd: navigator.webdriver || undefined });
    clicks = [];
    total = 0;
  };
  const onClick = (e: MouseEvent) => {
    if (!e.isTrusted) return;
    const el = (e.target as Element | null)?.closest?.(CLICKABLE);
    if (!el) return;
    total++;
    const href = el.getAttribute("href") ?? undefined;
    clicks.push({ l: clickLabel(el), h: href?.slice(0, 80), s: Math.round((Date.now() - start) / 1000) });
  };
  const onHide = () => {
    if (document.visibilityState === "hidden") flush();
  };

  document.addEventListener("click", onClick, { capture: true, passive: true });
  document.addEventListener("visibilitychange", onHide);
  return () => {
    document.removeEventListener("click", onClick, { capture: true });
    document.removeEventListener("visibilitychange", onHide);
    flush(); // client-side navigation to another page
  };
}

/**
 * Fire a custom event (CTA click, signup, booking).
 * Uses sendBeacon so the request survives navigations away from the page.
 */
export function trackEvent(site: string, event: "cta_click" | "signup" | "booking", meta?: Record<string, unknown>) {
  if (hasNotrackCookie(document.cookie)) return;
  sendTrack({
    site,
    path: window.location.pathname,
    event,
    meta,
    visitor_id: getOrCreateVisitorId(),
    wd: navigator.webdriver || undefined,
  });
}

/**
 * Green dot, top left, only in a browser that opted out of tracking. Links to
 * the switch for all our sites. Inline styles: no Tailwind scan of node_modules.
 */
export function NotrackDot({ zIndex = 2147483647 }: { zIndex?: number }) {
  const [off, setOff] = useState(false);
  // The cookie exists only in the browser: read after mount, no hydration mismatch.
  useEffect(() => setOff(hasNotrackCookie(document.cookie)), []);
  if (!off) return null;
  return (
    <a
      href={HUB_URL}
      title="Your visits are not counted"
      aria-label="Tracking off for this browser"
      style={{
        position: "fixed",
        left: 6,
        top: 6,
        zIndex,
        width: 10,
        height: 10,
        borderRadius: 9999,
        background: "#10b981",
        boxShadow: "0 0 0 2px rgba(255,255,255,0.8)",
      }}
    />
  );
}

/** One line in a layout: tracking for `site` + the green dot. */
export function QviksTracker({ site, dot = true }: { site: string; dot?: boolean }) {
  useTrack(site);
  return dot ? <NotrackDot /> : null;
}

// ─── Contact forms ──────────────────────────────────────────────────────────

export type LeadFormStatus = "idle" | "sending" | "sent" | "error";

/** Name of the hidden honeypot field; humans never fill it, bots do. */
export const HONEYPOT_FIELD = "hp_url";

const TURNSTILE_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

type TurnstileApi = {
  render: (el: HTMLElement, opts: Record<string, unknown>) => string;
  remove: (id: string) => void;
};

let turnstileLoading: Promise<void> | null = null;

function loadTurnstile(): Promise<void> {
  const w = window as unknown as { turnstile?: TurnstileApi };
  if (w.turnstile) return Promise.resolve();
  turnstileLoading ??= new Promise<void>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = TURNSTILE_SRC;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      turnstileLoading = null;
      reject(new Error("turnstile script"));
    };
    document.head.appendChild(s);
  });
  return turnstileLoading;
}

/**
 * Runs the invisible Cloudflare Turnstile widget once for `siteKey` and returns its
 * token ("" on failure or after 15 s). Loads the script on first use only.
 */
export async function getTurnstileToken(siteKey: string): Promise<string> {
  try {
    await loadTurnstile();
  } catch {
    return "";
  }
  const ts = (window as unknown as { turnstile?: TurnstileApi }).turnstile;
  if (!ts) return "";
  const el = document.createElement("div");
  el.style.cssText = "position:fixed;left:-9999px;top:0";
  document.body.appendChild(el);
  return new Promise<string>((resolve) => {
    let id = "";
    const done = (token: string) => {
      clearTimeout(timer);
      if (id) ts.remove(id);
      el.remove();
      resolve(token);
    };
    const timer = setTimeout(() => done(""), 15_000);
    id = ts.render(el, {
      sitekey: siteKey,
      callback: (token: string) => done(token),
      "error-callback": () => done(""),
      "expired-callback": () => done(""),
    });
  });
}

// Site key from the server's answer, kept per endpoint: only the first submit of a page view
// costs the extra round trip.
const turnstileKeys = new Map<string, string>();

const DEFAULT_HUMAN_ERROR = "We could not verify the form. Please refresh the page and try again.";

/** The site key when the server asks for a Turnstile token (400 { error: "turnstile", turnstile } or 428 { turnstile }). */
async function askedTurnstile(res: Response): Promise<string | null> {
  if (res.status !== 400 && res.status !== 428) return null;
  const data = (await res.clone().json().catch(() => null)) as { error?: string; turnstile?: string } | null;
  if (res.status === 428) return typeof data?.turnstile === "string" ? data.turnstile : null;
  return data?.error === "turnstile" ? data.turnstile || "" : null;
}

export type PostLeadOptions = {
  /** Default "/api/lead". */
  endpoint?: string;
  /** performance.now() when the form became fillable; elapsedMs counts from it. Default: page load. */
  startedAt?: number;
  /** Error when the human check still fails after a fresh token. */
  humanError?: string;
};

/**
 * Drop-in for fetch(endpoint, { method: "POST", body: JSON.stringify(body) }) to a
 * createLeadHandler route: adds `elapsedMs` (fill time) and an invisible Turnstile token
 * when the server asks for one (its answer carries the site key, cached), with one retry
 * on a failed or expired token. If the human check still fails, the Response is
 * 400 { error: humanError }, so forms that show data.error stay readable.
 */
export async function postLead(body: Record<string, unknown>, opts: PostLeadOptions = {}): Promise<Response> {
  const endpoint = opts.endpoint ?? "/api/lead";
  // Ties the lead to the visits before it (cookie qviks_vid), unless tracking is off.
  if (!hasNotrackCookie(document.cookie)) getOrCreateVisitorId();
  const send = (turnstile?: string) =>
    fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, turnstile, elapsedMs: Math.round(performance.now() - (opts.startedAt ?? 0)) }),
    });
  const cached = turnstileKeys.get(endpoint);
  let res = await send(cached ? await getTurnstileToken(cached) : undefined);
  const key = await askedTurnstile(res);
  if (key === null) return res;
  if (key) {
    turnstileKeys.set(endpoint, key);
    const token = await getTurnstileToken(key);
    if (token) {
      res = await send(token);
      if ((await askedTurnstile(res)) === null) return res;
    }
  }
  return Response.json({ error: opts.humanError ?? DEFAULT_HUMAN_ERROR }, { status: 400 });
}

export type LeadFormOptions = {
  endpoint?: string;
  /** Server-side form key (createLeadHandler `forms`). */
  form?: string;
  /** Shown when the server sent no message, or the network failed. */
  fallbackError?: string;
  /** Network failure (offline). Default: fallbackError. */
  offlineError?: string;
  /** 429 (too many tries). Default: the server's message. */
  tooManyError?: string;
  /** The human check failed even with a fresh token. */
  humanError?: string;
  /** More fields for every send (page language, UTM tags...). */
  extra?: () => Record<string, unknown>;
  /** Clear the form after a successful send. Default true. */
  resetOnSent?: boolean;
};

/**
 * Headless contact form: the site keeps its own markup and copy, this posts it.
 *   const { status, error, onSubmit } = useLeadForm({ fallbackError: "..." });
 *   <form onSubmit={onSubmit}><input name="name" /><input name="email" type="email" />
 *     <textarea name="message" /><LeadHoneypot /><button disabled={status === "sending"}>...</button></form>
 * Every named field is sent as JSON through postLead() (fill time from mount + Turnstile)
 * to `endpoint` (createLeadHandler in @qviks/track/server); `form` picks the server-side
 * form entry. `error` is the server's message whatever the status (never hidden),
 * else `fallbackError`. `send(fields)` posts fields from a widget without a <form>.
 * `data` is the last JSON answer.
 */
export function useLeadForm({
  endpoint = "/api/lead",
  form,
  fallbackError = "Could not send. Please try again.",
  offlineError,
  tooManyError,
  humanError,
  extra,
  resetOnSent = true,
}: LeadFormOptions = {}) {
  const [status, setStatus] = useState<LeadFormStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [startedAt, setStartedAt] = useState(0);

  useEffect(() => {
    setStartedAt(performance.now());
  }, []);

  /** Posts any fields; returns the status + JSON answer, or null when the network failed or a send is running. */
  async function send(fields: Record<string, unknown>): Promise<{ status: number; data: Record<string, unknown> } | null> {
    if (status === "sending") return null;
    setStatus("sending");
    setError(null);
    try {
      const res = await postLead(
        { ...fields, ...(extra ? extra() : {}), ...(form ? { form } : {}) },
        { endpoint, startedAt, humanError }
      );
      const body = ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown>;
      setData(body);
      if (!res.ok) {
        const msg = typeof body.error === "string" && body.error && body.error !== "turnstile" ? body.error : "";
        setError(res.status === 429 && tooManyError ? tooManyError : msg || fallbackError);
        setStatus("error");
      } else setStatus("sent");
      return { status: res.status, data: body };
    } catch {
      setError(offlineError ?? fallbackError);
      setStatus("error");
      return null;
    }
  }

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const el = e.currentTarget;
    const fields: Record<string, string> = {};
    new FormData(el).forEach((v, k) => {
      if (typeof v === "string") fields[k] = v;
    });
    const r = await send(fields);
    if (r && r.status < 300 && resetOnSent) el.reset();
  }

  return { status, error, data, onSubmit, send, reset: () => setStatus("idle") };
}

/** The honeypot input, hidden from people and screen readers. Inline styles: no Tailwind scan of node_modules. */
export function LeadHoneypot() {
  return (
    <div aria-hidden="true" style={{ position: "absolute", left: "-10000px", width: 1, height: 1, overflow: "hidden" }}>
      <input type="text" name={HONEYPOT_FIELD} tabIndex={-1} autoComplete="off" defaultValue="" />
    </div>
  );
}
