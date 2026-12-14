import {
  extractPosterIdentity,
  extractShortcodeFromPath,
  isAllowedInstagramPageUrl,
  type RawReelMediaRecord,
} from "../shared/reel-download";
import {
  extractReelRecordsFromPayload,
  matchReelRecord,
  normalizeMediaObject,
} from "../shared/reel-payload";

declare global {
  interface Window {
    __instagramReelsControlBridgeCleanup__?: () => void;
  }
}

const BRIDGE_CHANNEL = "instagram-reels-control-bridge-v1";
const PROBE_ATTR = "data-rc-probe-id";
const MAX_CACHE_ENTRIES = 150;

const recordCache = new Map<string, RawReelMediaRecord>();
const parsedScripts = new WeakSet<HTMLScriptElement>();

function cacheRecord(record: RawReelMediaRecord) {
  const key =
    record.pk ??
    record.code ??
    record.videoVersions?.[0]?.url ??
    record.videoUrl;
  if (!key) return;
  if (recordCache.has(key)) recordCache.delete(key);
  recordCache.set(key, record);
  while (recordCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = recordCache.keys().next().value;
    if (oldestKey === undefined) break;
    recordCache.delete(oldestKey);
  }
}

function ingestPayload(payload: unknown) {
  const records = extractReelRecordsFromPayload(payload);
  for (const record of records) {
    cacheRecord(record);
  }
}

function ingestResponseText(rawText: string) {
  if (!rawText || rawText.length > 8_000_000) return;
  if (
    !rawText.includes("video_versions") &&
    !rawText.includes("video_url") &&
    !rawText.includes("video_dash_manifest")
  ) {
    return;
  }
  const cleaned = rawText.replace(/^\s*for\s*\(;;\);\s*/, "");
  try {
    ingestPayload(JSON.parse(cleaned));
  } catch {
    // Ignore non-JSON responses.
  }
}

function isObservedInstagramApiUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl, window.location.origin);
    if (parsed.origin !== window.location.origin) return false;
    return (
      parsed.pathname.startsWith("/graphql/query") ||
      parsed.pathname.startsWith("/api/graphql") ||
      parsed.pathname.startsWith("/api/v1/")
    );
  } catch {
    return false;
  }
}

function scanDocumentScripts() {
  for (const script of document.scripts) {
    if (parsedScripts.has(script)) continue;
    const text = script.textContent;
    if (!text) continue;
    if (
      !text.includes("video_versions") &&
      !text.includes("video_url") &&
      !text.includes("video_dash_manifest")
    ) {
      parsedScripts.add(script);
      continue;
    }
    parsedScripts.add(script);
    try {
      ingestPayload(JSON.parse(text));
    } catch {
      // Non-JSON executable scripts are ignored.
    }
  }
}

function findSingleVideoContainer(video: HTMLVideoElement): HTMLElement | null {
  let current: HTMLElement | null = video.parentElement;
  let lastSingle: HTMLElement | null = video.parentElement;
  for (let depth = 0; depth < 14 && current && current !== document.body; depth += 1) {
    if (current.querySelectorAll("video").length > 1) {
      break;
    }
    lastSingle = current;
    current = current.parentElement;
  }
  return lastSingle;
}

function extractShortcodeFromContainer(container: HTMLElement | null): string | null {
  if (!container) return null;
  const links = container.querySelectorAll<HTMLAnchorElement>(
    'a[href*="/reel/"], a[href*="/reels/"], a[href*="/p/"]',
  );
  for (const link of links) {
    const href = link.getAttribute("href");
    if (!href) continue;
    try {
      const url = new URL(href, window.location.origin);
      const code = extractShortcodeFromPath(url.pathname);
      if (code) return code;
    } catch {
      // Ignore malformed hrefs.
    }
  }
  return null;
}

function inspectFiberNode(
  rootObj: unknown,
  records: RawReelMediaRecord[],
  hints: { shortcode?: string; mediaId?: string },
) {
  if (typeof rootObj !== "object" || rootObj === null) return;
  const visited = new WeakSet<object>();
  const queue: Array<{ value: unknown; depth: number }> = [{ value: rootObj, depth: 0 }];
  let inspected = 0;

  while (queue.length > 0 && inspected < 600) {
    const entry = queue.shift();
    if (!entry) break;
    const { value, depth } = entry;
    if (typeof value !== "object" || value === null || depth > 8) continue;
    if (visited.has(value)) continue;
    visited.add(value);
    inspected += 1;

    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "object" && item !== null) {
          queue.push({ value: item, depth: depth + 1 });
        }
      }
      continue;
    }

    const obj = value as Record<string, unknown>;
    const normalized = normalizeMediaObject(obj);
    if (normalized) {
      records.push(normalized);
      cacheRecord(normalized);
      if (!hints.shortcode && normalized.code) hints.shortcode = normalized.code;
      if (!hints.mediaId && normalized.pk) hints.mediaId = normalized.pk;
    }

    const identifier = obj.PolarisClipsViewer_media_identifier;
    if (typeof identifier === "object" && identifier !== null) {
      const idRec = identifier as Record<string, unknown>;
      if (!hints.shortcode && typeof idRec.code === "string") {
        hints.shortcode = idRec.code;
      }
      if (!hints.mediaId && (typeof idRec.pk === "string" || typeof idRec.pk === "number")) {
        hints.mediaId = String(idRec.pk);
      }
    }

    if (!hints.shortcode && typeof obj.shortcode === "string" && /^[A-Za-z0-9_-]{4,64}$/.test(obj.shortcode)) {
      hints.shortcode = obj.shortcode;
    }
    if (!hints.shortcode && typeof obj.code === "string" && /^[A-Za-z0-9_-]{4,64}$/.test(obj.code)) {
      hints.shortcode = obj.code;
    }
    if (
      !hints.mediaId &&
      typeof obj.mediaId === "string" &&
      /^\d+$/.test(obj.mediaId.split("_")[0])
    ) {
      hints.mediaId = obj.mediaId.split("_")[0];
    }

    for (const [key, child] of Object.entries(obj)) {
      if (key === "stateNode" || key === "child" || key === "sibling" || key === "alternate") {
        continue;
      }
      if (typeof child === "object" && child !== null) {
        queue.push({ value: child, depth: depth + 1 });
      }
    }
  }
}

function resolveFromVideoFiber(video: HTMLVideoElement): {
  records: RawReelMediaRecord[];
  shortcodeHint?: string;
  mediaIdHint?: string;
} {
  const records: RawReelMediaRecord[] = [];
  const hints: { shortcode?: string; mediaId?: string } = {};

  let current: HTMLElement | null = video;
  for (let depth = 0; depth < 12 && current && current !== document.body; depth += 1) {
    if (depth > 0 && current.querySelectorAll("video").length > 1) break;
    const recordObj = current as unknown as Record<string, unknown>;
    for (const key of Object.keys(recordObj)) {
      if (!key.startsWith("__reactFiber$") && !key.startsWith("__reactProps$")) {
        continue;
      }
      const rootVal = recordObj[key];
      if (key.startsWith("__reactProps$")) {
        inspectFiberNode(rootVal, records, hints);
      } else if (typeof rootVal === "object" && rootVal !== null) {
        let fiber: Record<string, unknown> | null = rootVal as Record<string, unknown>;
        for (let hop = 0; hop < 6 && fiber; hop += 1) {
          inspectFiberNode(fiber.memoizedProps, records, hints);
          inspectFiberNode(fiber.pendingProps, records, hints);
          inspectFiberNode(fiber.memoizedState, records, hints);
          fiber =
            typeof fiber.return === "object" && fiber.return !== null
              ? (fiber.return as Record<string, unknown>)
              : null;
        }
      }
    }
    current = current.parentElement;
  }

  return {
    records,
    shortcodeHint: hints.shortcode,
    mediaIdHint: hints.mediaId,
  };
}

function resolveReelForVideo(requestId: string) {
  if (!/^[a-z0-9-]{4,64}$/i.test(requestId)) return null;
  const video = document.querySelector<HTMLVideoElement>(`video[${PROBE_ATTR}="${requestId}"]`);
  if (!video) return null;

  scanDocumentScripts();

  const container = findSingleVideoContainer(video);
  const containerShortcode = extractShortcodeFromContainer(container);
  const routeShortcode = extractShortcodeFromPath(window.location.pathname);
  const posterUrl = video.poster || undefined;
  const fiberResult = resolveFromVideoFiber(video);

  const shortcodeHint =
    fiberResult.shortcodeHint ?? containerShortcode ?? routeShortcode ?? undefined;
  const mediaIdHint =
    fiberResult.mediaIdHint ??
    (posterUrl ? extractPosterIdentity(posterUrl).cacheId ?? undefined : undefined);

  const hints = {
    shortcode: shortcodeHint ?? null,
    mediaId: mediaIdHint ?? null,
    posterUrl: posterUrl ?? null,
  };

  let matched = matchReelRecord(fiberResult.records, hints);
  if (!matched) {
    matched = matchReelRecord(Array.from(recordCache.values()), hints);
  }
  if (!matched && fiberResult.records.length === 1 && !hints.shortcode && !hints.posterUrl) {
    matched = fiberResult.records[0];
  }

  return {
    record: matched,
    shortcodeHint: shortcodeHint ?? null,
    mediaIdHint: mediaIdHint ?? null,
    posterUrl: posterUrl ?? null,
  };
}

function initializeBridge() {
  window.__instagramReelsControlBridgeCleanup__?.();
  if (!isAllowedInstagramPageUrl(window.location.href)) return;

  const originalFetch = window.fetch;
  const originalXhrOpen = window.XMLHttpRequest.prototype.open;
  const originalXhrSend = window.XMLHttpRequest.prototype.send;
  const xhrUrls = new WeakMap<XMLHttpRequest, string>();

  const wrappedFetch: typeof window.fetch = function wrappedFetch(
    this: unknown,
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const requestUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;

    const promise = originalFetch.call(this ?? window, input, init);
    if (isObservedInstagramApiUrl(requestUrl)) {
      void promise
        .then((response) => {
          if (!response.ok) return;
          return response.clone().text().then(ingestResponseText);
        })
        .catch(() => undefined);
    }
    return promise;
  };
  window.fetch = wrappedFetch;

  const wrappedOpen = function wrappedOpen(
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null,
  ) {
    const urlStr = typeof url === "string" ? url : url.href;
    if (isObservedInstagramApiUrl(urlStr)) {
      xhrUrls.set(this, urlStr);
    } else {
      xhrUrls.delete(this);
    }
    return originalXhrOpen.call(
      this,
      method,
      url,
      async ?? true,
      username ?? null,
      password ?? null,
    );
  };
  window.XMLHttpRequest.prototype.open = wrappedOpen;

  const wrappedSend = function wrappedSend(
    this: XMLHttpRequest,
    body?: Document | XMLHttpRequestBodyInit | null,
  ) {
    if (xhrUrls.has(this)) {
      this.addEventListener(
        "load",
        () => {
          if (this.status >= 200 && this.status < 300 && typeof this.responseText === "string") {
            ingestResponseText(this.responseText);
          }
        },
        { once: true },
      );
    }
    return originalXhrSend.call(this, body ?? null);
  };
  window.XMLHttpRequest.prototype.send = wrappedSend;

  const handleMessage = (event: MessageEvent) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data;
    if (
      !data ||
      typeof data !== "object" ||
      data.channel !== BRIDGE_CHANNEL ||
      data.type !== "resolve-reel" ||
      typeof data.requestId !== "string"
    ) {
      return;
    }

    const result = resolveReelForVideo(data.requestId);
    window.postMessage(
      {
        channel: BRIDGE_CHANNEL,
        type: "resolve-reel-result",
        requestId: data.requestId,
        result,
      },
      window.location.origin,
    );
  };

  window.addEventListener("message", handleMessage);

  const cleanup = () => {
    window.removeEventListener("message", handleMessage);
    if (window.fetch === wrappedFetch) {
      window.fetch = originalFetch;
    }
    if (window.XMLHttpRequest.prototype.open === wrappedOpen) {
      window.XMLHttpRequest.prototype.open = originalXhrOpen;
    }
    if (window.XMLHttpRequest.prototype.send === wrappedSend) {
      window.XMLHttpRequest.prototype.send = originalXhrSend;
    }
    if (window.__instagramReelsControlBridgeCleanup__ === cleanup) {
      delete window.__instagramReelsControlBridgeCleanup__;
    }
  };

  window.__instagramReelsControlBridgeCleanup__ = cleanup;
}

initializeBridge();
