"use strict";
(() => {
  // src/shared/reel-download.ts
  var ALLOWED_MEDIA_HOST_SUFFIXES = [
    "cdninstagram.com",
    "fbcdn.net",
    "instagram.com"
  ];
  var ALLOWED_PAGE_HOST_SUFFIXES = ["instagram.com"];
  var RESERVED_SHORTCODES = /* @__PURE__ */ new Set([
    "audio",
    "comments",
    "explore",
    "feed",
    "liked_by",
    "reels",
    "stories"
  ]);
  function isIpLiteralHostname(hostname) {
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return true;
    if (hostname.includes(":") || hostname.startsWith("[") && hostname.endsWith("]")) {
      return true;
    }
    return false;
  }
  function matchesDomainSuffix(hostname, allowedSuffixes) {
    const normalized = hostname.toLowerCase().replace(/\.+$/, "");
    if (!normalized || isIpLiteralHostname(normalized)) return false;
    return allowedSuffixes.some(
      (suffix) => normalized === suffix || normalized.endsWith(`.${suffix}`)
    );
  }
  function isAllowedInstagramMediaUrl(value) {
    if (typeof value !== "string" || value.length === 0 || value.length > 4096) {
      return false;
    }
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "https:") return false;
      if (parsed.username !== "" || parsed.password !== "") return false;
      return matchesDomainSuffix(parsed.hostname, ALLOWED_MEDIA_HOST_SUFFIXES);
    } catch {
      return false;
    }
  }
  function isAllowedInstagramPageUrl(value) {
    if (typeof value !== "string" || value.length === 0 || value.length > 4096) {
      return false;
    }
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "https:") return false;
      if (parsed.username !== "" || parsed.password !== "") return false;
      return matchesDomainSuffix(parsed.hostname, ALLOWED_PAGE_HOST_SUFFIXES);
    } catch {
      return false;
    }
  }
  function extractShortcodeFromPath(pathname) {
    if (typeof pathname !== "string") return null;
    const match = pathname.match(
      /(?:^|\/)(?:reels?|p|tv)\/([A-Za-z0-9_-]{4,64})(?:\/|$)/
    );
    if (!match) return null;
    const candidate = match[1];
    if (RESERVED_SHORTCODES.has(candidate.toLowerCase())) return null;
    return candidate;
  }
  function extractPosterIdentity(posterUrl) {
    if (typeof posterUrl !== "string" || !posterUrl || posterUrl.startsWith("blob:")) {
      return { cacheId: null, pathname: null };
    }
    try {
      const parsed = new URL(posterUrl);
      if (parsed.protocol !== "https:") return { cacheId: null, pathname: null };
      let cacheId = null;
      const rawKey = parsed.searchParams.get("ig_cache_key");
      if (rawKey && typeof atob === "function") {
        let decoded = rawKey;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            decoded = decodeURIComponent(decoded);
          } catch {
            break;
          }
        }
        try {
          const binary = atob(decoded.split(".")[0]);
          const digits = binary.match(/\d{10,}/)?.[0];
          if (digits) cacheId = digits;
        } catch {
        }
      }
      return {
        cacheId,
        pathname: parsed.pathname || null
      };
    } catch {
      return { cacheId: null, pathname: null };
    }
  }

  // src/shared/reel-payload.ts
  function isObject(value) {
    return typeof value === "object" && value !== null;
  }
  function asString(value) {
    if (typeof value === "string" && value.length > 0) return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    return void 0;
  }
  function asNumber(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : void 0;
  }
  function normalizePk(value) {
    const raw = asString(value);
    if (!raw) return void 0;
    const numeric = raw.split("_")[0];
    return /^\d+$/.test(numeric) ? numeric : void 0;
  }
  function normalizeVideoVersions(raw) {
    if (!Array.isArray(raw)) return [];
    const versions = [];
    for (const item of raw) {
      if (!isObject(item)) continue;
      const url = asString(item.url);
      if (!url || !isAllowedInstagramMediaUrl(url)) continue;
      versions.push({
        url,
        width: asNumber(item.width),
        height: asNumber(item.height),
        type: asNumber(item.type),
        bandwidth: asNumber(item.bandwidth),
        id: asString(item.id)
      });
    }
    return versions;
  }
  function collectPosterUrls(node) {
    const urls = [];
    const imageVersions = node.image_versions2;
    if (isObject(imageVersions) && Array.isArray(imageVersions.candidates)) {
      for (const candidate of imageVersions.candidates) {
        if (!isObject(candidate)) continue;
        const url = asString(candidate.url);
        if (url && isAllowedInstagramMediaUrl(url)) urls.push(url);
      }
    }
    for (const key of ["display_url", "thumbnail_src", "display_src"]) {
      const url = asString(node[key]);
      if (url && isAllowedInstagramMediaUrl(url)) urls.push(url);
    }
    return urls;
  }
  function normalizeMediaObject(node) {
    if (!isObject(node)) return null;
    const videoVersions = normalizeVideoVersions(node.video_versions);
    const rawVideoUrl = asString(node.video_url);
    const videoUrl = rawVideoUrl && isAllowedInstagramMediaUrl(rawVideoUrl) ? rawVideoUrl : void 0;
    const dashInfo = isObject(node.dash_info) ? node.dash_info : null;
    const dashManifest = asString(node.video_dash_manifest) ?? asString(dashInfo?.video_dash_manifest);
    if (videoVersions.length === 0 && !videoUrl && !dashManifest) {
      return null;
    }
    const code = asString(node.code) ?? asString(node.shortcode);
    const pk = normalizePk(node.pk) ?? normalizePk(node.id);
    const userObj = isObject(node.user) ? node.user : isObject(node.owner) ? node.owner : null;
    const username = asString(userObj?.username);
    const takenAt = asNumber(node.taken_at) ?? asNumber(node.taken_at_timestamp);
    const hasAudio = typeof node.has_audio === "boolean" ? node.has_audio : void 0;
    const posterUrls = collectPosterUrls(node);
    return {
      code,
      pk,
      username,
      takenAt,
      hasAudio,
      posterUrls,
      videoVersions,
      videoUrl,
      dashManifest
    };
  }
  function extractReelRecordsFromPayload(root, maxVisited = 5e3) {
    if (!isObject(root) && !Array.isArray(root)) return [];
    const records = [];
    const seenKeys = /* @__PURE__ */ new Set();
    const visited = /* @__PURE__ */ new WeakSet();
    const queue = [root];
    let visitedCount = 0;
    while (queue.length > 0 && visitedCount < maxVisited) {
      const current = queue.shift();
      if (!isObject(current) && !Array.isArray(current)) continue;
      if (visited.has(current)) continue;
      visited.add(current);
      visitedCount += 1;
      if (Array.isArray(current)) {
        for (const item of current) {
          if (isObject(item) || Array.isArray(item)) queue.push(item);
        }
        continue;
      }
      const normalized = normalizeMediaObject(current);
      if (normalized) {
        const dedupeKey = normalized.pk ?? normalized.code ?? normalized.videoVersions?.[0]?.url ?? normalized.videoUrl ?? "";
        if (!dedupeKey || !seenKeys.has(dedupeKey)) {
          if (dedupeKey) seenKeys.add(dedupeKey);
          records.push(normalized);
        }
      }
      for (const value of Object.values(current)) {
        if (isObject(value) || Array.isArray(value)) {
          queue.push(value);
        }
      }
    }
    return records;
  }
  function matchReelRecord(records, hints) {
    if (records.length === 0) return null;
    const posterIdentity = hints.posterUrl ? extractPosterIdentity(hints.posterUrl) : { cacheId: null, pathname: null };
    if (posterIdentity.cacheId || posterIdentity.pathname) {
      for (const record of records) {
        for (const candidatePoster of record.posterUrls ?? []) {
          const candidateIdentity = extractPosterIdentity(candidatePoster);
          if (posterIdentity.cacheId && candidateIdentity.cacheId && posterIdentity.cacheId === candidateIdentity.cacheId) {
            return record;
          }
          if (posterIdentity.pathname && candidateIdentity.pathname && posterIdentity.pathname === candidateIdentity.pathname) {
            return record;
          }
        }
        if (posterIdentity.cacheId && record.pk === posterIdentity.cacheId) {
          return record;
        }
      }
    }
    if (hints.shortcode) {
      const byCode = records.find((record) => record.code === hints.shortcode);
      if (byCode) return byCode;
    }
    if (hints.mediaId) {
      const byPk = records.find((record) => record.pk === hints.mediaId);
      if (byPk) return byPk;
    }
    return null;
  }

  // src/content/page-bridge.ts
  var BRIDGE_CHANNEL = "instagram-reels-control-bridge-v1";
  var PROBE_ATTR = "data-rc-probe-id";
  var MAX_CACHE_ENTRIES = 150;
  var recordCache = /* @__PURE__ */ new Map();
  var parsedScripts = /* @__PURE__ */ new WeakSet();
  function cacheRecord(record) {
    const key = record.pk ?? record.code ?? record.videoVersions?.[0]?.url ?? record.videoUrl;
    if (!key) return;
    if (recordCache.has(key)) recordCache.delete(key);
    recordCache.set(key, record);
    while (recordCache.size > MAX_CACHE_ENTRIES) {
      const oldestKey = recordCache.keys().next().value;
      if (oldestKey === void 0) break;
      recordCache.delete(oldestKey);
    }
  }
  function ingestPayload(payload) {
    const records = extractReelRecordsFromPayload(payload);
    for (const record of records) {
      cacheRecord(record);
    }
  }
  function ingestResponseText(rawText) {
    if (!rawText || rawText.length > 8e6) return;
    if (!rawText.includes("video_versions") && !rawText.includes("video_url") && !rawText.includes("video_dash_manifest")) {
      return;
    }
    const cleaned = rawText.replace(/^\s*for\s*\(;;\);\s*/, "");
    try {
      ingestPayload(JSON.parse(cleaned));
    } catch {
    }
  }
  function isObservedInstagramApiUrl(rawUrl) {
    try {
      const parsed = new URL(rawUrl, window.location.origin);
      if (parsed.origin !== window.location.origin) return false;
      return parsed.pathname.startsWith("/graphql/query") || parsed.pathname.startsWith("/api/graphql") || parsed.pathname.startsWith("/api/v1/");
    } catch {
      return false;
    }
  }
  function scanDocumentScripts() {
    for (const script of document.scripts) {
      if (parsedScripts.has(script)) continue;
      const text = script.textContent;
      if (!text) continue;
      if (!text.includes("video_versions") && !text.includes("video_url") && !text.includes("video_dash_manifest")) {
        parsedScripts.add(script);
        continue;
      }
      parsedScripts.add(script);
      try {
        ingestPayload(JSON.parse(text));
      } catch {
      }
    }
  }
  function findSingleVideoContainer(video) {
    let current = video.parentElement;
    let lastSingle = video.parentElement;
    for (let depth = 0; depth < 14 && current && current !== document.body; depth += 1) {
      if (current.querySelectorAll("video").length > 1) {
        break;
      }
      lastSingle = current;
      current = current.parentElement;
    }
    return lastSingle;
  }
  function extractShortcodeFromContainer(container) {
    if (!container) return null;
    const links = container.querySelectorAll(
      'a[href*="/reel/"], a[href*="/reels/"], a[href*="/p/"]'
    );
    for (const link of links) {
      const href = link.getAttribute("href");
      if (!href) continue;
      try {
        const url = new URL(href, window.location.origin);
        const code = extractShortcodeFromPath(url.pathname);
        if (code) return code;
      } catch {
      }
    }
    return null;
  }
  function inspectFiberNode(rootObj, records, hints) {
    if (typeof rootObj !== "object" || rootObj === null) return;
    const visited = /* @__PURE__ */ new WeakSet();
    const queue = [{ value: rootObj, depth: 0 }];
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
      const obj = value;
      const normalized = normalizeMediaObject(obj);
      if (normalized) {
        records.push(normalized);
        cacheRecord(normalized);
        if (!hints.shortcode && normalized.code) hints.shortcode = normalized.code;
        if (!hints.mediaId && normalized.pk) hints.mediaId = normalized.pk;
      }
      const identifier = obj.PolarisClipsViewer_media_identifier;
      if (typeof identifier === "object" && identifier !== null) {
        const idRec = identifier;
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
      if (!hints.mediaId && typeof obj.mediaId === "string" && /^\d+$/.test(obj.mediaId.split("_")[0])) {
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
  function resolveFromVideoFiber(video) {
    const records = [];
    const hints = {};
    let current = video;
    for (let depth = 0; depth < 12 && current && current !== document.body; depth += 1) {
      if (depth > 0 && current.querySelectorAll("video").length > 1) break;
      const recordObj = current;
      for (const key of Object.keys(recordObj)) {
        if (!key.startsWith("__reactFiber$") && !key.startsWith("__reactProps$")) {
          continue;
        }
        const rootVal = recordObj[key];
        if (key.startsWith("__reactProps$")) {
          inspectFiberNode(rootVal, records, hints);
        } else if (typeof rootVal === "object" && rootVal !== null) {
          let fiber = rootVal;
          for (let hop = 0; hop < 6 && fiber; hop += 1) {
            inspectFiberNode(fiber.memoizedProps, records, hints);
            inspectFiberNode(fiber.pendingProps, records, hints);
            inspectFiberNode(fiber.memoizedState, records, hints);
            fiber = typeof fiber.return === "object" && fiber.return !== null ? fiber.return : null;
          }
        }
      }
      current = current.parentElement;
    }
    return {
      records,
      shortcodeHint: hints.shortcode,
      mediaIdHint: hints.mediaId
    };
  }
  function resolveReelForVideo(requestId) {
    if (!/^[a-z0-9-]{4,64}$/i.test(requestId)) return null;
    const video = document.querySelector(`video[${PROBE_ATTR}="${requestId}"]`);
    if (!video) return null;
    scanDocumentScripts();
    const container = findSingleVideoContainer(video);
    const containerShortcode = extractShortcodeFromContainer(container);
    const routeShortcode = extractShortcodeFromPath(window.location.pathname);
    const posterUrl = video.poster || void 0;
    const fiberResult = resolveFromVideoFiber(video);
    const shortcodeHint = fiberResult.shortcodeHint ?? containerShortcode ?? routeShortcode ?? void 0;
    const mediaIdHint = fiberResult.mediaIdHint ?? (posterUrl ? extractPosterIdentity(posterUrl).cacheId ?? void 0 : void 0);
    const hints = {
      shortcode: shortcodeHint ?? null,
      mediaId: mediaIdHint ?? null,
      posterUrl: posterUrl ?? null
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
      posterUrl: posterUrl ?? null
    };
  }
  function initializeBridge() {
    window.__instagramReelsControlBridgeCleanup__?.();
    if (!isAllowedInstagramPageUrl(window.location.href)) return;
    const originalFetch = window.fetch;
    const originalXhrOpen = window.XMLHttpRequest.prototype.open;
    const originalXhrSend = window.XMLHttpRequest.prototype.send;
    const xhrUrls = /* @__PURE__ */ new WeakMap();
    const wrappedFetch = function wrappedFetch2(input, init) {
      const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const promise = originalFetch.call(this ?? window, input, init);
      if (isObservedInstagramApiUrl(requestUrl)) {
        void promise.then((response) => {
          if (!response.ok) return;
          return response.clone().text().then(ingestResponseText);
        }).catch(() => void 0);
      }
      return promise;
    };
    window.fetch = wrappedFetch;
    const wrappedOpen = function wrappedOpen2(method, url, async, username, password) {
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
        password ?? null
      );
    };
    window.XMLHttpRequest.prototype.open = wrappedOpen;
    const wrappedSend = function wrappedSend2(body) {
      if (xhrUrls.has(this)) {
        this.addEventListener(
          "load",
          () => {
            if (this.status >= 200 && this.status < 300 && typeof this.responseText === "string") {
              ingestResponseText(this.responseText);
            }
          },
          { once: true }
        );
      }
      return originalXhrSend.call(this, body ?? null);
    };
    window.XMLHttpRequest.prototype.send = wrappedSend;
    const handleMessage = (event) => {
      if (event.source !== window || event.origin !== window.location.origin) return;
      const data = event.data;
      if (!data || typeof data !== "object" || data.channel !== BRIDGE_CHANNEL || data.type !== "resolve-reel" || typeof data.requestId !== "string") {
        return;
      }
      const result = resolveReelForVideo(data.requestId);
      window.postMessage(
        {
          channel: BRIDGE_CHANNEL,
          type: "resolve-reel-result",
          requestId: data.requestId,
          result
        },
        window.location.origin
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
})();
