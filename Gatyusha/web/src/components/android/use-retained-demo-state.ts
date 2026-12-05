"use client";

import { useEffect, useState, type Dispatch, type SetStateAction } from "react";

// Keep preview state while navigating inside this tab; no live device commands
// or connection credentials are stored here.
const values = new Map<string, unknown>();

export function useRetainedDemoState<T>(
  scope: string,
  key: string,
  initial: T | (() => T),
): [T, Dispatch<SetStateAction<T>>] {
  const cacheKey = JSON.stringify([scope, key]);
  const [value, setValue] = useState<T>(() => {
    if (values.has(cacheKey)) return values.get(cacheKey) as T;
    return typeof initial === "function" ? (initial as () => T)() : initial;
  });
  useEffect(() => {
    values.set(cacheKey, value);
  }, [cacheKey, value]);
  return [value, setValue];
}
