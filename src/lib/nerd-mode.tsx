import { useSyncExternalStore } from "react";

const STORAGE_KEY = "sentinel-nerd-mode";
const listeners = new Set<() => void>();

function readNerdMode(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

let cachedNerdMode = readNerdMode();

function subscribe(callback: () => void): () => void {
  listeners.add(callback);
  const onStorage = (e: StorageEvent) => {
    if (e.key === STORAGE_KEY) {
      cachedNerdMode = readNerdMode();
      callback();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(callback);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

function getSnapshot(): boolean {
  return cachedNerdMode;
}

export function setNerdMode(value: boolean): void {
  cachedNerdMode = value;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, value ? "true" : "false");
    } catch {
      // Ignore storage errors in restricted contexts.
    }
  }
  for (const listener of listeners) {
    listener();
  }
}

export function toggleNerdMode(): void {
  setNerdMode(!cachedNerdMode);
}

export function useNerdMode() {
  const nerdMode = useSyncExternalStore(subscribe, getSnapshot, () => false);
  return {
    nerdMode,
    setNerdMode,
    toggleNerdMode,
  };
}
