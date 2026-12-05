"use client";
import * as React from "react";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";

function scrollParent(element: HTMLElement | null): HTMLElement | null {
  for (let parent = element?.parentElement; parent; parent = parent.parentElement) {
    if (
      parent.matches('[data-slot="scroll-area-viewport"]') ||
      /(auto|scroll)/.test(getComputedStyle(parent).overflowY)
    )
      return parent;
  }
  return null;
}
/** Dynamic-height rows share the existing transcript viewport; no nested scrollbar. */
export function VirtualRows<T>({
  items,
  itemKey,
  renderItem,
  estimate = 120,
  focusIndex = -1,
  focusKey,
  focusAlign = "center",
  followEnd = false,
}: {
  items: readonly T[];
  itemKey: (item: T) => string | number;
  renderItem: (item: T, index: number) => React.ReactNode;
  estimate?: number;
  focusIndex?: number;
  focusKey?: unknown;
  focusAlign?: "start" | "center";
  followEnd?: boolean;
}) {
  "use no memo";
  const root = React.useRef<HTMLDivElement>(null);
  const [margin, setMargin] = React.useState(0);
  const getScrollElement = React.useCallback(() => scrollParent(root.current), []);
  const virtual = useVirtualizer({
    count: items.length,
    getScrollElement,
    estimateSize: () => estimate,
    getItemKey: (index) => itemKey(items[index]),
    overscan: 5,
    gap: 4,
    scrollMargin: margin,
    initialRect: { height: 700, width: 800 },
    useAnimationFrameWithResizeObserver: true,
    anchorTo: followEnd ? "end" : "start",
    followOnAppend: followEnd,
    scrollEndThreshold: 4,
    rangeExtractor: (range) => {
      const indices = defaultRangeExtractor(range);
      if (focusIndex >= 0 && focusIndex < items.length && !indices.includes(focusIndex)) indices.push(focusIndex);
      return indices.sort((a, b) => a - b);
    },
  });
  const measureMargin = React.useCallback(() => {
    const element = root.current,
      viewport = getScrollElement();
    if (!element || !viewport) return;
    const value = element.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop;
    setMargin((previous) => (Math.abs(previous - value) > 0.5 ? value : previous));
  }, [getScrollElement]);
  React.useLayoutEffect(measureMargin);
  React.useEffect(() => {
    const viewport = getScrollElement();
    if (!viewport) return;
    const observer = new ResizeObserver(measureMargin);
    observer.observe(viewport);
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild);
    return () => observer.disconnect();
  }, [getScrollElement, measureMargin]);
  React.useLayoutEffect(() => {
    if (focusIndex < 0 || focusIndex >= items.length) return;
    const frame = requestAnimationFrame(() => virtual.scrollToIndex(focusIndex, { align: focusAlign }));
    return () => cancelAnimationFrame(frame);
  }, [focusIndex, focusKey, focusAlign]);
  return (
    <div
      ref={root}
      role="list"
      data-virtual-total={items.length}
      style={{ height: virtual.getTotalSize(), width: "100%", position: "relative", overflowAnchor: "none" }}
    >
      {virtual.getVirtualItems().map((row) => (
        <div
          key={row.key}
          ref={virtual.measureElement}
          data-index={row.index}
          data-virtual-row
          role="listitem"
          aria-posinset={row.index + 1}
          aria-setsize={items.length}
          style={{
            position: "absolute",
            top: 0,
            insetInlineStart: 0,
            width: "100%",
            transform: `translateY(${row.start - margin}px)`,
          }}
        >
          {renderItem(items[row.index], row.index)}
        </div>
      ))}
    </div>
  );
}
