/**
 * Shared pure DOM layout & responsive audit helpers for Gate 2 Playwright runners.
 * Zero external dependencies so both `apps/sandbox-vps` and `apps/api` can reuse them.
 */

export interface AuditViewport {
  readonly name: "desktop" | "mobile";
  readonly width: number;
  readonly height: number;
}

export const AUDIT_VIEWPORTS: readonly AuditViewport[] = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "mobile", width: 390, height: 844 },
] as const;

export const MAX_SCREENSHOT_ROUTES = 3;
export const MAX_SCREENSHOT_BYTES = 1_500_000;

export const DISABLE_ANIMATIONS_CSS = `
*, *::before, *::after {
  animation-duration: 0s !important;
  animation-delay: 0s !important;
  transition-duration: 0s !important;
  transition-delay: 0s !important;
  scroll-behavior: auto !important;
}
`;

export interface UiLayoutIssue {
  kind: "broken-image" | "overflow" | "overlap";
  detail: string;
}

export interface UiScreenshotRecord {
  route: string;
  viewport: AuditViewport["name"];
  dataBase64: string;
  mimeType: "image/png";
}

export function formatRouteSlug(route: string): string {
  const clean = route.replace(/^\/+|\/+$/g, "").replace(/[^a-zA-Z0-9_-]+/g, "-");
  return clean || "home";
}

/**
 * Self-contained browser evaluation function for `page.evaluate(...)`.
 * IMPORTANT: Must not reference any outer closure variables so Playwright can serialize it.
 */
export function collectUiLayoutIssuesInPage(viewportLabel: string): UiLayoutIssue[] {
  const issues: UiLayoutIssue[] = [];

  const describeEl = (el: Element): string => {
    const tag = el.tagName.toLowerCase();
    const id = el.id ? `#${el.id}` : "";
    const rawClass = typeof (el as HTMLElement).className === "string" ? (el as HTMLElement).className.trim() : "";
    const cls = rawClass
      ? `.${rawClass
          .split(/\s+/)
          .slice(0, 3)
          .join(".")}`
      : "";
    return `<${tag}${id}${cls}>`;
  };

  const isVisible = (el: Element): boolean => {
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  // 1. Broken images
  const images = Array.from(document.querySelectorAll("img"));
  let brokenCount = 0;
  for (const img of images) {
    if (brokenCount >= 5) break;
    const style = window.getComputedStyle(img);
    if (style.display === "none" || style.visibility === "hidden") continue;
    const src = img.getAttribute("src") ?? img.currentSrc ?? "(missing src)";
    if (!img.complete) {
      // Ignore lazy images that are far below the fold and simply haven't started loading yet.
      if (img.loading === "lazy") {
        const rect = img.getBoundingClientRect();
        if (rect.top > window.innerHeight * 1.5) continue;
      }
      issues.push({
        kind: "broken-image",
        detail: `[${viewportLabel}] Image failed to finish loading: ${src.slice(0, 200)}`,
      });
      brokenCount += 1;
      continue;
    }
    if (img.naturalWidth === 0) {
      issues.push({
        kind: "broken-image",
        detail: `[${viewportLabel}] Broken image (naturalWidth=0): ${src.slice(0, 200)}`,
      });
      brokenCount += 1;
    }
  }

  // 2. Horizontal overflow check (catches mobile layout blowouts)
  const docEl = document.documentElement;
  const scrollW = docEl?.scrollWidth ?? 0;
  const clientW = docEl?.clientWidth ?? window.innerWidth;
  if (scrollW > clientW + 2) {
    let culprit = "";
    let worstRight = clientW;
    const candidates = Array.from(document.body?.querySelectorAll("*") ?? []);
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.right > worstRight + 2) {
        const style = window.getComputedStyle(el);
        // Skip intentionally clipped ancestors
        if (style.overflowX === "hidden" || style.overflowX === "clip") continue;
        worstRight = rect.right;
        culprit = describeEl(el);
      }
    }
    const culpritNote = culprit ? `; widest element: ${culprit} (right=${Math.round(worstRight)}px)` : "";
    issues.push({
      kind: "overflow",
      detail: `[${viewportLabel}] Horizontal overflow: scrollWidth=${Math.round(scrollW)}px > clientWidth=${Math.round(clientW)}px${culpritNote}`,
    });
  }

  // 3. Visually obscured interactive controls inside the visible viewport
  const interactive = Array.from(document.querySelectorAll("button, a[href], input, select, textarea"));
  let overlapCount = 0;
  for (const el of interactive) {
    if (overlapCount >= 3) break;
    if ((el as HTMLInputElement).disabled) continue;
    if ((el as HTMLInputElement).type === "hidden") continue;
    if (!isVisible(el)) continue;
    const rect = el.getBoundingClientRect();
    // Only test reasonably sized controls currently visible inside the viewport.
    if (rect.width < 24 || rect.height < 20) continue;
    if (rect.top < 0 || rect.left < 0 || rect.bottom > window.innerHeight || rect.right > window.innerWidth) {
      continue;
    }
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const topEl = document.elementFromPoint(cx, cy);
    if (!topEl || el === topEl || el.contains(topEl) || topEl.contains(el)) continue;
    // Ignore pointer-events: none overlays (elementFromPoint already skips them, guard anyway).
    if (window.getComputedStyle(topEl).pointerEvents === "none") continue;
    // Ignore overlays that share the same label element wrapping an input.
    if (topEl.tagName.toLowerCase() === "label" && el.id && topEl.getAttribute("for") === el.id) continue;

    issues.push({
      kind: "overlap",
      detail: `[${viewportLabel}] Interactive element ${describeEl(el)} is covered at center by ${describeEl(topEl)}`,
    });
    overlapCount += 1;
  }

  return issues;
}
