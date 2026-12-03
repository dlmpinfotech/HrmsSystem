import { useEffect, useRef } from 'react';

interface SwipeHandlers {
  /** Drawer (menu) state. */
  drawerOpen: boolean;
  onOpenDrawer: () => void;
  onCloseDrawer: () => void;
  /** Swipe in the page: -1 = left (next tab), +1 = right (previous tab / go back). */
  onPageSwipe: (direction: -1 | 1) => void;
}

const EDGE = 32; // px from the left edge that opens the menu
const MIN_DISTANCE = 64;
const MAX_MS = 700;

/** True when the touch began inside something that scrolls sideways or takes drags (tables, sliders, inputs). */
function startedInSideScroller(el: Element | null): boolean {
  for (let node: Element | null = el; node && node !== document.body; node = node.parentElement) {
    const tag = node.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || node.getAttribute('role') === 'slider') return true;
    if (node.hasAttribute('data-no-swipe')) return true;
    const overflowX = getComputedStyle(node).overflowX;
    if ((overflowX === 'auto' || overflowX === 'scroll') && node.scrollWidth > node.clientWidth + 1) return true;
  }
  return false;
}

/**
 * Phone gestures: swipe from the left edge opens the menu, swipe left closes it, and swipes in the
 * page move between tabs (left = next, right = previous / back). Touch screens narrower than 1024px only.
 */
export function useSwipeNav(handlers: SwipeHandlers) {
  const ref = useRef(handlers);
  ref.current = handlers;

  useEffect(() => {
    if (typeof window === 'undefined' || !('ontouchstart' in window)) return;
    let start: { x: number; y: number; t: number; edge: boolean; blocked: boolean } | null = null;

    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1 || window.innerWidth >= 1024) {
        start = null;
        return;
      }
      const touch = e.touches[0]!;
      const otherDialog = !ref.current.drawerOpen && Boolean(document.querySelector('[role="dialog"], [role="alertdialog"]'));
      start = {
        x: touch.clientX,
        y: touch.clientY,
        t: Date.now(),
        edge: touch.clientX <= EDGE,
        blocked: otherDialog || (!ref.current.drawerOpen && startedInSideScroller(e.target as Element)),
      };
    };

    const onEnd = (e: TouchEvent) => {
      const s = start;
      start = null;
      if (!s || s.blocked) return;
      const touch = e.changedTouches[0];
      if (!touch) return;
      const dx = touch.clientX - s.x;
      const dy = touch.clientY - s.y;
      if (Date.now() - s.t > MAX_MS || Math.abs(dx) < MIN_DISTANCE || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      const h = ref.current;
      if (h.drawerOpen) {
        if (dx < 0) h.onCloseDrawer();
        return;
      }
      if (s.edge && dx > 0) h.onOpenDrawer();
      else h.onPageSwipe(dx < 0 ? -1 : 1);
    };

    document.addEventListener('touchstart', onStart, { passive: true });
    document.addEventListener('touchend', onEnd, { passive: true });
    return () => {
      document.removeEventListener('touchstart', onStart);
      document.removeEventListener('touchend', onEnd);
    };
  }, []);
}
