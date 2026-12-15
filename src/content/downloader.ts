import {
  buildDownloadRelativePath,
  extractPosterIdentity,
  extractShortcodeFromPath,
  isAllowedInstagramMediaUrl,
  isAllowedInstagramPageUrl,
  sanitizeReelFilename,
  selectBestReelMediaCandidate,
  shortcodeToMediaId,
  type RawReelMediaRecord,
  type SelectedReelMedia,
} from "../shared/reel-download";
import type { DownloadQuality } from "../shared/settings";
import {
  extractReelRecordsFromHtml,
  extractReelRecordsFromPayload,
  matchReelRecord,
  normalizeMediaObject,
} from "../shared/reel-payload";

const BRIDGE_CHANNEL = "instagram-reels-control-bridge-v1";
const PROBE_ATTR = "data-rc-probe-id";
const IG_WEB_APP_ID = "936619743392459";
const BRIDGE_TIMEOUT_MS = 450;

export type DownloadStatus = "idle" | "loading" | "success" | "error";

export type ReelDownloadState = {
  status: DownloadStatus;
  error?: string;
};

type BridgeResolveResult = {
  record: RawReelMediaRecord | null;
  shortcodeHint: string | null;
  mediaIdHint: string | null;
  posterUrl: string | null;
};

type BackgroundDownloadResponse = {
  ok: boolean;
  error?: string;
  canceled?: boolean;
};

const pendingObjectUrlTimers = new Set<number>();

export function cleanupDownloaderResources() {
  for (const timer of pendingObjectUrlTimers) {
    window.clearTimeout(timer);
  }
  pendingObjectUrlTimers.clear();
}

function createRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/[^a-z0-9-]/gi, "");
  }
  return `rc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function findSingleVideoContainer(video: HTMLVideoElement): HTMLElement | null {
  let current: HTMLElement | null = video.parentElement;
  let lastSingle: HTMLElement | null = video.parentElement;
  for (let depth = 0; depth < 14 && current && current !== document.body; depth += 1) {
    if (current.querySelectorAll("video").length > 1) break;
    lastSingle = current;
    current = current.parentElement;
  }
  return lastSingle;
}

function extractShortcodeFromDom(video: HTMLVideoElement): string | null {
  const container = findSingleVideoContainer(video);
  if (container) {
    const links = container.querySelectorAll<HTMLAnchorElement>(
      'a[href*="/reel/"], a[href*="/reels/"], a[href*="/p/"]',
    );
    for (const link of links) {
      const href = link.getAttribute("href");
      if (!href) continue;
      try {
        const parsed = new URL(href, window.location.origin);
        const code = extractShortcodeFromPath(parsed.pathname);
        if (code) return code;
      } catch {
        // Ignore malformed links.
      }
    }
  }
  return extractShortcodeFromPath(window.location.pathname);
}

function sanitizeBridgeRecord(raw: unknown): RawReelMediaRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  const videoVersions = Array.isArray(candidate.videoVersions)
    ? candidate.videoVersions.filter(
        (item): item is { url: string; width?: number; height?: number; type?: number; bandwidth?: number } =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as { url?: unknown }).url === "string" &&
          isAllowedInstagramMediaUrl((item as { url: string }).url),
      )
    : [];

  const videoUrl =
    typeof candidate.videoUrl === "string" && isAllowedInstagramMediaUrl(candidate.videoUrl)
      ? candidate.videoUrl
      : undefined;

  const dashManifest =
    typeof candidate.dashManifest === "string" ? candidate.dashManifest : undefined;

  if (videoVersions.length === 0 && !videoUrl && !dashManifest) return null;

  return {
    code:
      typeof candidate.code === "string" && /^[A-Za-z0-9_-]{4,64}$/.test(candidate.code)
        ? candidate.code
        : undefined,
    pk:
      typeof candidate.pk === "string" && /^\d+$/.test(candidate.pk)
        ? candidate.pk
        : undefined,
    username: typeof candidate.username === "string" ? candidate.username : undefined,
    takenAt:
      typeof candidate.takenAt === "number" && Number.isFinite(candidate.takenAt)
        ? candidate.takenAt
        : undefined,
    hasAudio: typeof candidate.hasAudio === "boolean" ? candidate.hasAudio : undefined,
    posterUrls: Array.isArray(candidate.posterUrls)
      ? candidate.posterUrls.filter(
          (url): url is string => typeof url === "string" && isAllowedInstagramMediaUrl(url),
        )
      : [],
    videoVersions,
    videoUrl,
    dashManifest,
  };
}

function probePageBridge(
  video: HTMLVideoElement,
  signal?: AbortSignal,
): Promise<BridgeResolveResult | null> {
  if (!isAllowedInstagramPageUrl(window.location.href)) {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    const requestId = createRequestId();
    let settled = false;
    let timer = 0;

    const finish = (value: BridgeResolveResult | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      signal?.removeEventListener("abort", onAbort);
      if (video.getAttribute(PROBE_ATTR) === requestId) {
        video.removeAttribute(PROBE_ATTR);
      }
      resolve(value);
    };

    const onAbort = () => finish(null);

    const onMessage = (event: MessageEvent) => {
      if (event.source !== window || event.origin !== window.location.origin) return;
      const data = event.data;
      if (
        !data ||
        typeof data !== "object" ||
        data.channel !== BRIDGE_CHANNEL ||
        data.type !== "resolve-reel-result" ||
        data.requestId !== requestId
      ) {
        return;
      }

      const rawResult = data.result;
      if (!rawResult || typeof rawResult !== "object") {
        finish(null);
        return;
      }
      const res = rawResult as Record<string, unknown>;
      finish({
        record: sanitizeBridgeRecord(res.record),
        shortcodeHint:
          typeof res.shortcodeHint === "string" && /^[A-Za-z0-9_-]{4,64}$/.test(res.shortcodeHint)
            ? res.shortcodeHint
            : null,
        mediaIdHint:
          typeof res.mediaIdHint === "string" && /^\d+$/.test(res.mediaIdHint)
            ? res.mediaIdHint
            : null,
        posterUrl: typeof res.posterUrl === "string" ? res.posterUrl : null,
      });
    };

    if (signal?.aborted) {
      resolve(null);
      return;
    }

    video.setAttribute(PROBE_ATTR, requestId);
    window.addEventListener("message", onMessage);
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = window.setTimeout(() => finish(null), BRIDGE_TIMEOUT_MS);

    window.postMessage(
      {
        channel: BRIDGE_CHANNEL,
        type: "resolve-reel",
        requestId,
      },
      window.location.origin,
    );
  });
}

function resolveFromDomScripts(hints: {
  shortcode?: string | null;
  mediaId?: string | null;
  posterUrl?: string | null;
}): RawReelMediaRecord | null {
  const records: RawReelMediaRecord[] = [];
  for (const script of document.scripts) {
    const text = script.textContent;
    if (
      !text ||
      (!text.includes("video_versions") &&
        !text.includes("video_url") &&
        !text.includes("video_dash_manifest"))
    ) {
      continue;
    }
    try {
      records.push(...extractReelRecordsFromPayload(JSON.parse(text)));
    } catch {
      // Ignore executable non-JSON scripts.
    }
  }
  return matchReelRecord(records, hints);
}

async function fetchSameOriginFallbackRecord(
  hints: { shortcode?: string | null; mediaId?: string | null; posterUrl?: string | null },
  signal?: AbortSignal,
): Promise<RawReelMediaRecord | null> {
  if (!isAllowedInstagramPageUrl(window.location.href)) return null;

  const mediaId =
    hints.mediaId ?? (hints.shortcode ? shortcodeToMediaId(hints.shortcode) : null);

  if (mediaId && /^\d+$/.test(mediaId)) {
    try {
      const response = await fetch(
        `${window.location.origin}/api/v1/media/${mediaId}/info/`,
        {
          method: "GET",
          credentials: "same-origin",
          headers: {
            Accept: "*/*",
            "X-IG-App-ID": IG_WEB_APP_ID,
          },
          signal,
        },
      );
      if (response.ok) {
        const json = (await response.json()) as { items?: unknown[] };
        const first = Array.isArray(json?.items) ? normalizeMediaObject(json.items[0]) : null;
        if (first) return first;
      }
    } catch {
      if (signal?.aborted) return null;
    }
  }

  if (hints.shortcode) {
    for (const candidatePath of [
      `/reel/${encodeURIComponent(hints.shortcode)}/`,
      `/p/${encodeURIComponent(hints.shortcode)}/embed/captioned/`,
    ]) {
      try {
        const response = await fetch(`${window.location.origin}${candidatePath}`, {
          method: "GET",
          credentials: "same-origin",
          signal,
        });
        if (!response.ok) continue;
        const html = await response.text();
        const records = extractReelRecordsFromHtml(html);
        const matched = matchReelRecord(records, hints) ?? records[0] ?? null;
        if (matched) return matched;
      } catch {
        if (signal?.aborted) return null;
      }
    }
  }

  return null;
}

function triggerAnchorBlobDownload(blob: Blob, filename: string) {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = "noopener noreferrer";
  anchor.style.display = "none";
  (document.body ?? document.documentElement).appendChild(anchor);
  anchor.click();
  anchor.remove();

  const timer = window.setTimeout(() => {
    pendingObjectUrlTimers.delete(timer);
    URL.revokeObjectURL(objectUrl);
  }, 60_000);
  pendingObjectUrlTimers.add(timer);
}

async function downloadViaBackground(
  url: string,
  filename: string,
): Promise<BackgroundDownloadResponse> {
  if (
    typeof chrome === "undefined" ||
    !chrome.runtime?.id ||
    typeof chrome.runtime.sendMessage !== "function"
  ) {
    return { ok: false, error: "Extension messaging unavailable" };
  }

  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(
        { type: "download-reel", url, filename },
        (response?: BackgroundDownloadResponse) => {
          const runtimeErr = chrome.runtime?.lastError?.message;
          if (runtimeErr) {
            resolve({ ok: false, error: runtimeErr });
            return;
          }
          if (!response || typeof response.ok !== "boolean") {
            resolve({ ok: false, error: "Invalid download response" });
            return;
          }
          resolve(response);
        },
      );
    } catch (error) {
      resolve({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

async function downloadViaSameOriginFetchFallback(
  url: string,
  filename: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!isAllowedInstagramMediaUrl(url)) {
    throw new Error("Blocked media URL");
  }
  const response = await fetch(url, {
    method: "GET",
    mode: "cors",
    credentials: "omit",
    referrerPolicy: "strict-origin-when-cross-origin",
    signal,
  });
  if (!response.ok) {
    throw new Error(`Media download failed (${response.status})`);
  }
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (
    contentType &&
    !contentType.startsWith("video/") &&
    contentType !== "application/octet-stream"
  ) {
    throw new Error(`Unexpected media content type (${contentType})`);
  }
  const blob = await response.blob();
  if (blob.size === 0) {
    throw new Error("Downloaded media file was empty");
  }
  triggerAnchorBlobDownload(blob, filename);
}

function inferVideoCategory(): "reels" | "stories" | "posts" {
  const path = window.location.pathname;
  if (path.startsWith("/stories/")) return "stories";
  if (path.startsWith("/p/")) return "posts";
  return "reels";
}

function inferImageCategory(img: HTMLImageElement): "stories" | "pfp" | "posts" {
  const path = window.location.pathname;
  if (path.startsWith("/stories/")) return "stories";
  if (img.closest("header")) return "pfp";
  return "posts";
}
export type DownloadOptions = {
  quality?: DownloadQuality;
  downloadPath?: string;
  separateByType?: boolean;
};

/**
 * Resolves and downloads the active Reel bound to the provided HTMLVideoElement.
 * Captures element-local hints immediately so rapid scrolling cannot target another Reel.
 */
export async function downloadActiveReelVideo(
  video: HTMLVideoElement,
  signal?: AbortSignal,
  options: DownloadOptions = {},
): Promise<{ filename: string; media: SelectedReelMedia | null }> {
  const initialSrc = video.currentSrc || video.src || "";
  const initialPoster = video.poster || "";
  const initialShortcode = extractShortcodeFromDom(video);

  const bridgeResult = await probePageBridge(video, signal);
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

  const shortcodeHint = bridgeResult?.shortcodeHint ?? initialShortcode;
  const posterHint = bridgeResult?.posterUrl ?? (initialPoster || null);
  const mediaIdHint =
    bridgeResult?.mediaIdHint ??
    (posterHint ? extractPosterIdentity(posterHint).cacheId : null) ??
    (shortcodeHint ? shortcodeToMediaId(shortcodeHint) : null);

  let record = bridgeResult?.record ?? null;

  if (!record) {
    record = resolveFromDomScripts({
      shortcode: shortcodeHint,
      mediaId: mediaIdHint,
      posterUrl: posterHint,
    });
  }

  if (!record && (shortcodeHint || mediaIdHint)) {
    record = await fetchSameOriginFallbackRecord(
      { shortcode: shortcodeHint, mediaId: mediaIdHint, posterUrl: posterHint },
      signal,
    );
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  }

  let selected: SelectedReelMedia | null = record
    ? selectBestReelMediaCandidate(record, options.quality ?? "highest")
    : null;

  if (!selected && isAllowedInstagramMediaUrl(initialSrc)) {
    selected = {
      url: initialSrc,
      width: video.videoWidth || 0,
      height: video.videoHeight || 0,
      hasAudio: true,
      source: "direct_src",
      shortcode: shortcodeHint ?? undefined,
      mediaId: mediaIdHint ?? undefined,
      username: record?.username,
      takenAt: record?.takenAt,
    };
  }

  if (selected) {
    const baseFilename = sanitizeReelFilename({
      username: selected.username,
      shortcode: selected.shortcode ?? shortcodeHint ?? undefined,
      mediaId: selected.mediaId ?? mediaIdHint ?? undefined,
      takenAt: selected.takenAt,
    });
    const filename = buildDownloadRelativePath({
      filename: baseFilename,
      mediaType: inferVideoCategory(),
      downloadPath: options.downloadPath,
      separateByType: options.separateByType,
    });

    const bgResult = await downloadViaBackground(selected.url, filename);
    if (bgResult.ok) {
      return { filename, media: selected };
    }
    if (bgResult.canceled) {
      throw new Error("Download canceled");
    }

    // Fallback to CORS fetch -> Blob download when background download is rejected
    // by CDN headers or when running in an environment without chrome.downloads.
    await downloadViaSameOriginFetchFallback(selected.url, filename, signal);
    return { filename, media: selected };
  }

  // Non-MSE blob URL fallback (fails cleanly for MediaSource MSE streams).
  if (initialSrc.startsWith("blob:")) {
    let blob: Blob;
    try {
      const response = await fetch(initialSrc, { signal });
      if (!response.ok) {
        throw new Error(`Blob fetch failed (${response.status})`);
      }
      blob = await response.blob();
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      throw new Error("No downloadable MP4 stream found for this Reel");
    }

    const mime = blob.type.toLowerCase();
    if (
      blob.size === 0 ||
      (mime && !mime.startsWith("video/") && mime !== "application/octet-stream")
    ) {
      throw new Error("Active video blob is not a valid video stream");
    }

    const filename = sanitizeReelFilename({
      shortcode: shortcodeHint ?? undefined,
      mediaId: mediaIdHint ?? undefined,
    });
    triggerAnchorBlobDownload(blob, filename);
    return { filename, media: null };
  }

  throw new Error("No downloadable Reel video URL found");
}

function inferImageExtension(url: string): "jpg" | "png" | "webp" {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (pathname.endsWith(".png")) return "png";
    if (pathname.endsWith(".webp")) return "webp";
  } catch {
    // Ignore malformed URLs.
  }
  return "jpg";
}

function isMultiImagePost(img: HTMLImageElement): boolean {
  const container = img.closest('[role="dialog"], article, main');
  if (!container) return false;
  if (img.closest("ul") && container.querySelectorAll("ul > li").length > 1) return true;
  if (container.querySelector('button[aria-label="Next"], button[aria-label="Go Back"]')) {
    return true;
  }
  return false;
}

/**
 * Downloads the currently displayed post image (single post or active carousel slide).
 */
export async function downloadActivePostImage(
  img: HTMLImageElement,
  signal?: AbortSignal,
  options: DownloadOptions = {},
): Promise<{ filename: string }> {
  const imageUrl = img.currentSrc || img.src || "";
  if (!isAllowedInstagramMediaUrl(imageUrl)) {
    throw new Error("No downloadable Instagram image URL found");
  }

  const shortcode = extractShortcodeFromPath(window.location.pathname) ?? undefined;
  const baseFilename = sanitizeReelFilename({
    shortcode,
    extension: inferImageExtension(imageUrl),
  });
  const postFolder =
    isMultiImagePost(img) && shortcode ? `post_${shortcode}` : undefined;
  const filename = buildDownloadRelativePath({
    filename: baseFilename,
    mediaType: inferImageCategory(img),
    downloadPath: options.downloadPath,
    separateByType: options.separateByType,
    postFolder,
  });

  const bgResult = await downloadViaBackground(imageUrl, filename);
  if (bgResult.ok) {
    return { filename };
  }
  if (bgResult.canceled) {
    throw new Error("Download canceled");
  }

  const response = await fetch(imageUrl, {
    method: "GET",
    mode: "cors",
    credentials: "omit",
    referrerPolicy: "strict-origin-when-cross-origin",
    signal,
  });
  if (!response.ok) {
    throw new Error(`Image download failed (${response.status})`);
  }
  const blob = await response.blob();
  if (blob.size === 0) {
    throw new Error("Downloaded image file was empty");
  }
  triggerAnchorBlobDownload(blob, filename);
  return { filename };
}
