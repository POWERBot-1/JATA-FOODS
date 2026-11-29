"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

type State = { href: string; phase: "loading" | "timeout" | "failed" };

/** Bound the complete probe stream, then use a native document navigation to preserve HTTP status.
 * The separate document request is controlled by the browser and is not bounded here. */
export function CollectionNavigation({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State | null>(null);
  const current = useRef<{ controller: AbortController; timer: ReturnType<typeof setTimeout> } | null>(null);
  function cancel() {
    const request = current.current;
    current.current = null;
    if (request) { clearTimeout(request.timer); request.controller.abort(); }
  }
  function begin(href: string) {
    cancel();
    const controller = new AbortController();
    const timer = setTimeout(() => {
      if (current.current?.controller !== controller) return;
      current.current = null;
      controller.abort();
      setState({ href, phase: "timeout" });
    }, 12000);
    current.current = { controller, timer };
    setState({ href, phase: "loading" });
    void fetch(href, { signal: controller.signal, cache: "no-store" }).then(async (response) => {
      if (current.current?.controller !== controller) return;
      if (!response.ok) { cancel(); setState({ href, phase: "failed" }); return; }
      // Headers do not mean that the body completed. Discard incrementally while the
      // timeout remains armed; do not buffer a potentially large response in memory.
      const reader = response.body?.getReader();
      if (reader) {
        try { while (!(await reader.read()).done) { /* drain */ } }
        finally { reader.releaseLock(); }
      }
      if (current.current?.controller !== controller) return;
      cancel();
      // Re-request as a real document so a changed response can still be a real 404 or 500.
      window.location.assign(href);
    }).catch(() => {
      if (current.current?.controller !== controller) return;
      cancel();
      setState({ href, phase: "failed" });
    });
  }
  useEffect(() => {
    const clear = () => { cancel(); setState(null); };
    const outsideNavigation = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || !(event.target instanceof Element)) return;
      const anchor = event.target.closest("a");
      if (!anchor || anchor.target || anchor.hasAttribute("download")) return;
      const destination = new URL(anchor.href);
      if (destination.origin !== location.origin || !destination.pathname.startsWith("/collections/")) clear();
    };
    document.addEventListener("click", outsideNavigation, true);
    document.addEventListener("submit", clear, true);
    window.addEventListener("popstate", clear);
    return () => { cancel(); document.removeEventListener("click", outsideNavigation, true); document.removeEventListener("submit", clear, true); window.removeEventListener("popstate", clear); };
  }, []);
  return <div onClickCapture={(event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const anchor = (event.target as Element).closest("a");
    if (!anchor || anchor.target || anchor.hasAttribute("download")) return;
    const url = new URL(anchor.href);
    if (url.origin === location.origin && url.pathname.startsWith("/collections/")) {
      event.preventDefault();
      begin(url.href);
    } else { cancel(); setState(null); }
  }}>
    <div className="collection-progress" aria-live="polite" aria-atomic="true">
      {state && (state.phase === "loading" ? <p role="status">Loading collection… You can choose another collection while you wait.</p> : <div role="alert"><strong>{state.phase === "timeout" ? "That collection is taking too long." : "We couldn't load that collection."}</strong> Please check your connection and <a href={state.href}>try again</a>. <button type="button" onClick={() => { cancel(); setState(null); }}>Dismiss</button></div>)}
    </div>
    {children}
  </div>;
}
