"use client";

import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { CollectionView } from "@/components/collection-view";
import { collections } from "@/lib/marketplace-collections";
import type { CollectionPayload } from "@/lib/collection-data-types";

type Target = { slug: string; page: number };
type Progress = { target: Target; phase: "loading" | "timeout" | "not-found" | "failed" };
const DEADLINE_MS = 12000;
const MAX_BODY_BYTES = 1_000_000;

function targetFromHash(hash: string): Target | null {
  const query = new URLSearchParams(hash.replace(/^#/, ""));
  const slug = query.get("collection");
  if (!slug || !collections.some(item => item.slug === slug)) return null;
  const raw = Number(query.get("page") || 1);
  return { slug, page: Number.isSafeInteger(raw) && raw >= 1 && raw <= 10000 ? raw : 1 };
}
function hashFor(target: Target) {
  return `#collection=${encodeURIComponent(target.slug)}${target.page > 1 ? `&page=${target.page}` : ""}`;
}
function validPayload(value: unknown, target: Target): value is CollectionPayload {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  if (data.version !== 1 || data.slug !== target.slug || data.page !== target.page) return false;
  if (data.result === null) return true;
  if (!data.result || typeof data.result !== "object") return false;
  const result = data.result as Record<string, unknown>;
  if (typeof result.hasMore !== "boolean" || !Array.isArray(result.items) || result.items.length > 12) return false;
  return result.items.every((p: unknown) => {
    if (!p || typeof p !== "object") return false;
    const item = p as Record<string, unknown>;
    const cat = item.category as Record<string, unknown> | null;
    const price = item.price as Record<string, unknown> | null;
    return typeof item.id === "string" && typeof item.name === "string" && typeof item.baseUnit === "string" &&
      (item.packDescription === null || typeof item.packDescription === "string") && !!cat && typeof cat === "object" &&
      typeof cat.name === "string" && typeof cat.slug === "string" && !!price && typeof price === "object" &&
      typeof price.unitPrice === "string" && typeof price.currency === "string" && typeof price.minimumQty === "string";
  });
}
async function readPayload(response: Response): Promise<unknown> {
  if (!response.body) throw new Error("Missing response body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0, text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) { await reader.cancel(); throw new Error("Collection response too large"); }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text);
  } finally { reader.releaseLock(); }
}

/** Enhanced browsing uses one bounded JSON request. Direct collection URLs remain real documents. */
export function CollectionNavigation({ children }: { children: ReactNode }) {
  const [progress, setProgress] = useState<Progress | null>(null);
  const [view, setView] = useState<CollectionPayload | null>(null);
  const current = useRef<{ controller: AbortController; timer: ReturnType<typeof setTimeout> } | null>(null);
  const viewRef = useRef<CollectionPayload | null>(null);
  const desired = useRef<string | null>(null);
  const originFocus = useRef<HTMLElement | null>(null);
  const lastLocation = useRef<string | null>(null);
  const requestFocus = useRef<HTMLElement | null>(null);
  const progressRoot = useRef<HTMLDivElement | null>(null);
  const nextProgressFocus = useRef<"cancel" | "retry" | null>(null);

  // Only relocate focus if a disappearing control currently owns it.
  function focusProgressOnChange(next: "cancel" | "retry") {
    if (progressRoot.current?.contains(document.activeElement)) nextProgressFocus.current = next;
  }
  function dismissProgress() {
    const wasFocused = progressRoot.current?.contains(document.activeElement);
    nextProgressFocus.current = null;
    cancel(); setProgress(null);
    if (wasFocused) requestAnimationFrame(() => requestFocus.current?.focus());
  }
  useEffect(() => {
    if (!progress || !nextProgressFocus.current) return;
    const target = nextProgressFocus.current;
    nextProgressFocus.current = null;
    progressRoot.current?.querySelector<HTMLButtonElement>(`[data-progress-focus="${target}"]`)?.focus();
  }, [progress]);
  // Focus only after React has committed the new collection heading to the DOM.
  useEffect(() => {
    if (!view) return;
    window.scrollTo(0, 0);
    document.getElementById("collection-heading")?.focus();
  }, [view]);

  function cancel() {
    const request = current.current;
    current.current = null;
    if (request) { clearTimeout(request.timer); request.controller.abort(); }
  }
  function begin(target: Target, push: boolean) {
    cancel();
    const key = hashFor(target);
    desired.current = key;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      if (current.current?.controller !== controller) return;
      current.current = null;
      controller.abort();
      focusProgressOnChange("retry");
      setProgress({ target, phase: "timeout" });
    }, DEADLINE_MS);
    current.current = { controller, timer };
    setProgress({ target, phase: "loading" });
    const path = `/api/collections/${encodeURIComponent(target.slug)}?page=${target.page}`;
    void (async () => {
      try {
        const response = await fetch(path, { signal: controller.signal, cache: "no-store", redirect: "error", headers: { Accept: "application/json" } });
        if (current.current?.controller !== controller) return;
        if (!response.ok) {
          const phase = response.status === 404 ? "not-found" : "failed";
          focusProgressOnChange("retry"); cancel(); setProgress({ target, phase }); return;
        }
        if (!response.headers.get("content-type")?.toLowerCase().startsWith("application/json")) throw new Error("Unexpected response type");
        const payload = await readPayload(response);
        if (current.current?.controller !== controller) return;
        if (!validPayload(payload, target)) throw new Error("Invalid collection response");
        cancel();
        if (push) {
          // Same-document hash represents the enhanced view, not a fabricated document response.
          history.pushState(null, "", `${location.pathname}${location.search}${key}`);
          lastLocation.current = location.href;
        }
        nextProgressFocus.current = null;
        viewRef.current = payload; setView(payload); setProgress(null);
        document.title = `${collections.find(c => c.slug === target.slug)?.name} | JATA FOODS`;
      } catch {
        if (current.current?.controller !== controller) return;
        focusProgressOnChange("retry"); cancel(); setProgress({ target, phase: "failed" });
      }
    })();
  }
  function restoreHome(focus: boolean) {
    cancel(); nextProgressFocus.current = null; desired.current = null; viewRef.current = null; setView(null); setProgress(null);
    document.title = "JATA FOODS | Your Kitchen. Our Supply.";
    if (focus) requestAnimationFrame(() => originFocus.current?.focus());
  }
  useEffect(() => {
    function locationChanged() {
      if (lastLocation.current === location.href) return;
      lastLocation.current = location.href;
      const target = targetFromHash(location.hash);
      if (!target) { restoreHome(true); return; }
      const key = hashFor(target);
      if (viewRef.current && hashFor(viewRef.current) === key) return;
      if (current.current && desired.current === key) return;
      // Do not leave an older collection visible while a history entry is loading.
      viewRef.current = null; setView(null); begin(target, false);
    }
    lastLocation.current = null;
    locationChanged();
    window.addEventListener("popstate", locationChanged);
    window.addEventListener("hashchange", locationChanged);
    return () => { cancel(); window.removeEventListener("popstate", locationChanged); window.removeEventListener("hashchange", locationChanged); };
  // This lifecycle is installed once; refs prevent stale request and history races.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function onClick(event: ReactMouseEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || !(event.target instanceof Element)) return;
    const anchor = event.target.closest("a");
    if (!anchor || anchor.target || anchor.hasAttribute("download")) return;
    const url = new URL(anchor.href);
    if (url.origin !== location.origin) { cancel(); return; }
    if (viewRef.current && url.pathname === location.pathname && (url.hash === "#collection-listings" || url.hash === "#collection-heading")) {
      event.preventDefault();
      const listings = document.getElementById(url.hash.slice(1));
      listings?.scrollIntoView();
      listings?.focus({ preventScroll: true });
      return;
    }
    const match = /^\/collections\/([^/]+)$/.exec(url.pathname);
    if (match && collections.some(item => item.slug === match[1])) {
      event.preventDefault();
      if (!viewRef.current) originFocus.current = anchor;
      requestFocus.current = anchor;
      const raw = Number(url.searchParams.get("page") || 1);
      begin({ slug: match[1], page: Number.isSafeInteger(raw) && raw >= 1 && raw <= 10000 ? raw : 1 }, true);
    } else if (viewRef.current && url.pathname === "/" && (!url.search || url.search === location.search)) {
      event.preventDefault();
      history.pushState(null, "", `${url.pathname}${url.search}${url.hash || "#collections"}`);
      lastLocation.current = location.href;
      restoreHome(false);
      requestAnimationFrame(() => { const id = url.hash.slice(1) || "collections"; document.getElementById(id)?.scrollIntoView(); originFocus.current?.focus({ preventScroll: true }); });
    } else { cancel(); setProgress(null); }
  }
  return <div onClickCapture={onClick} onSubmitCapture={() => { cancel(); setProgress(null); }}>
    <div ref={progressRoot} className="collection-progress">
      {progress && (progress.phase === "loading" ? <div><span role="status">Loading collection… You can choose another collection while you wait.</span> <button type="button" data-progress-focus="cancel" onClick={dismissProgress}>Cancel loading</button></div> : <div><span role="alert"><strong>{progress.phase === "timeout" ? "That collection is taking too long." : progress.phase === "not-found" ? "That collection could not be found." : "We couldn't load that collection."}</strong> Please check your connection and</span> <button type="button" data-progress-focus="retry" onClick={() => { focusProgressOnChange("cancel"); begin(progress.target, location.hash !== hashFor(progress.target)); }}>Try again</button> <button type="button" onClick={dismissProgress}>Dismiss</button></div>)}
    </div>
    <div hidden={!!view}>{children}</div>
    {view && <CollectionView slug={view.slug} page={view.page} result={view.result} />}
  </div>;
}
