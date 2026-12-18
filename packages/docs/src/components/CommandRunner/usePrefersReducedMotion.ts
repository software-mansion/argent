import React from "react";

function subscribe(onChange: () => void): () => void {
  const query = window.matchMedia("(prefers-reduced-motion: reduce)");
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

function readPreference(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function readServerPreference(): boolean {
  return false;
}

export default function usePrefersReducedMotion(): boolean {
  return React.useSyncExternalStore(subscribe, readPreference, readServerPreference);
}
