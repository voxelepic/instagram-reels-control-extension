const ALLOWED_MEDIA_HOST_SUFFIXES = [
  "cdninstagram.com",
  "fbcdn.net",
  "instagram.com",
] as const;

const ALLOWED_PAGE_HOST_SUFFIXES = ["instagram.com"] as const;

const RESERVED_SHORTCODES = new Set([
  "audio",
  "comments",
  "explore",
  "feed",
  "liked_by",
  "reels",
  "stories",
]);

const WINDOWS_RESERVED_NAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

const IG_SHORTCODE_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export type RawVideoVersion = {
  url: string;
  width?: number;
  height?: number;
  type?: number;
  bandwidth?: number;
  id?: string;
};

export type RawReelMediaRecord = {
  code?: string;
  pk?: string;
  username?: string;
  takenAt?: number;
  hasAudio?: boolean;
  posterUrls?: string[];
  videoVersions?: RawVideoVersion[];
  videoUrl?: string;
  dashManifest?: string;
};

export type DashRepresentation = {
  url: string;
  mimeType: string;
  codecs: string;
  width: number;
  height: number;
  bandwidth: number;
};

export type SelectedReelMedia = {
  url: string;
  width: number;
  height: number;
  hasAudio: boolean;
  source: "video_versions" | "video_url" | "dash_muxed" | "dash_silent" | "direct_src";
  shortcode?: string;
  mediaId?: string;
  username?: string;
  takenAt?: number;
};

function isIpLiteralHostname(hostname: string): boolean {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return true;
  if (hostname.includes(":") || (hostname.startsWith("[") && hostname.endsWith("]"))) {
    return true;
  }
  return false;
}

function matchesDomainSuffix(
  hostname: string,
  allowedSuffixes: readonly string[],
): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/, "");
  if (!normalized || isIpLiteralHostname(normalized)) return false;
  return allowedSuffixes.some(
    (suffix) => normalized === suffix || normalized.endsWith(`.${suffix}`),
  );
}

/**
 * Validates that a URL is an HTTPS URL pointing to a legitimate Instagram media CDN host
 * with no embedded credentials or excessive length.
 */
export function isAllowedInstagramMediaUrl(value: string): boolean {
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

/**
 * Validates that a page or sender URL belongs to https://*.instagram.com.
 */
export function isAllowedInstagramPageUrl(value: string): boolean {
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

/**
 * Extracts a validated Instagram post/reel shortcode from a URL pathname.
 */
export function extractShortcodeFromPath(pathname: string): string | null {
  if (typeof pathname !== "string") return null;
  const match = pathname.match(
    /(?:^|\/)(?:reels?|p|tv)\/([A-Za-z0-9_-]{4,64})(?:\/|$)/,
  );
  if (!match) return null;
  const candidate = match[1];
  if (RESERVED_SHORTCODES.has(candidate.toLowerCase())) return null;
  return candidate;
}

/**
 * Decodes an Instagram base64 shortcode into a numeric media primary key.
 * Strips the 28-character private-media suffix when present (matching yt-dlp).
 */
export function shortcodeToMediaId(shortcode: string): string | null {
  if (typeof shortcode !== "string" || !/^[A-Za-z0-9_-]{4,64}$/.test(shortcode)) {
    return null;
  }
  const normalized = shortcode.length > 28 ? shortcode.slice(0, -28) : shortcode;
  let id = BigInt(0);
  for (let i = 0; i < normalized.length; i += 1) {
    const index = IG_SHORTCODE_ALPHABET.indexOf(normalized[i]);
    if (index < 0) return null;
    id = id * BigInt(64) + BigInt(index);
  }
  return id > BigInt(0) ? id.toString(10) : null;
}

/**
 * Extracts Instagram's media cache key or normalized URL pathname for poster matching.
 */
export function extractPosterIdentity(posterUrl: string): {
  cacheId: string | null;
  pathname: string | null;
} {
  if (typeof posterUrl !== "string" || !posterUrl || posterUrl.startsWith("blob:")) {
    return { cacheId: null, pathname: null };
  }
  try {
    const parsed = new URL(posterUrl);
    if (parsed.protocol !== "https:") return { cacheId: null, pathname: null };
    let cacheId: string | null = null;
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
        // Ignore malformed cache keys.
      }
    }
    return {
      cacheId,
      pathname: parsed.pathname || null,
    };
  } catch {
    return { cacheId: null, pathname: null };
  }
}

function sanitizeSegment(value: string | undefined, maxLength: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>:"/\\|?*]+/g, "_")
    .replace(/\.+/g, ".")
    .replace(/^[\s._-]+|[\s._-]+$/g, "")
    .slice(0, maxLength);
  if (!cleaned || WINDOWS_RESERVED_NAMES.has(cleaned.toLowerCase())) {
    return "";
  }
  return cleaned;
}

/**
 * Builds a deterministic, filesystem-safe media filename without path traversal.
 */
export function sanitizeReelFilename(input: {
  username?: string;
  shortcode?: string;
  mediaId?: string;
  takenAt?: number;
  extension?: "mp4" | "jpg" | "png" | "webp";
}): string {
  const userPart = sanitizeSegment(input.username, 32);
  const idPart =
    sanitizeSegment(input.shortcode, 32) || sanitizeSegment(input.mediaId, 32);

  const parts: string[] = [];
  if (userPart) parts.push(userPart);
  if (idPart) parts.push(idPart);
  if (
    typeof input.takenAt === "number" &&
    Number.isFinite(input.takenAt) &&
    input.takenAt > 0
  ) {
    const date = new Date(input.takenAt * 1000);
    if (!Number.isNaN(date.getTime())) {
      parts.push(date.toISOString().slice(0, 10));
    }
  }

  const ext = input.extension ?? "mp4";
  const prefix = ext === "mp4" ? "ig_reel_" : "ig_post_";
  let stem = parts.length > 0 ? `${prefix}${parts.join("_")}` : "instagram_media";
  stem = stem.slice(0, 96).replace(/[\s._-]+$/g, "");
  if (!stem || WINDOWS_RESERVED_NAMES.has(stem.toLowerCase())) {
    stem = "instagram_media";
  }
  return `${stem}.${ext}`;
}

function getXmlAttr(tagText: string, name: string): string {
  const match = tagText.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, "i"));
  return match ? match[1] : "";
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/**
 * Parses DASH MPD representations safely using regex/XML inspection (works in both
 * Node tests and DOM environments without requiring DOMParser).
 */
export function parseDashRepresentations(manifestXml: string): DashRepresentation[] {
  if (typeof manifestXml !== "string" || !manifestXml.includes("<Representation")) {
    return [];
  }

  const results: DashRepresentation[] = [];
  const adaptationPattern =
    /<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi;

  for (const adaptationMatch of manifestXml.matchAll(adaptationPattern)) {
    const adaptationAttrs = adaptationMatch[1] ?? "";
    const adaptationBody = adaptationMatch[2] ?? "";
    const parentMime = getXmlAttr(adaptationAttrs, "mimeType");
    const parentContentType = getXmlAttr(adaptationAttrs, "contentType");
    const parentWidth = Number(getXmlAttr(adaptationAttrs, "width") || 0);
    const parentHeight = Number(getXmlAttr(adaptationAttrs, "height") || 0);

    const repPattern = /<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/gi;
    for (const repMatch of adaptationBody.matchAll(repPattern)) {
      const repAttrs = repMatch[1] ?? "";
      const repBody = repMatch[2] ?? "";
      const baseUrlMatch = repBody.match(/<BaseURL\b[^>]*>([\s\S]*?)<\/BaseURL>/i);
      const rawUrl = baseUrlMatch ? decodeXmlEntities(baseUrlMatch[1].trim()) : "";
      if (!isAllowedInstagramMediaUrl(rawUrl)) continue;

      const mimeType =
        getXmlAttr(repAttrs, "mimeType") ||
        parentMime ||
        (parentContentType ? `${parentContentType}/mp4` : "");
      const codecs = getXmlAttr(repAttrs, "codecs");
      const width = Number(getXmlAttr(repAttrs, "width") || parentWidth || 0);
      const height = Number(getXmlAttr(repAttrs, "height") || parentHeight || 0);
      const bandwidth = Number(
        getXmlAttr(repAttrs, "bandwidth") ||
          getXmlAttr(repAttrs, "FBAvgBitrate") ||
          0,
      );

      results.push({
        url: rawUrl,
        mimeType: mimeType.toLowerCase(),
        codecs: codecs.toLowerCase(),
        width: Number.isFinite(width) ? width : 0,
        height: Number.isFinite(height) ? height : 0,
        bandwidth: Number.isFinite(bandwidth) ? bandwidth : 0,
      });
    }
  }

  return results;
}

function isMp4Url(url: string): boolean {
  try {
    return /\.mp4$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

function scoreProgressiveCandidate(candidate: RawVideoVersion): number {
  const width =
    typeof candidate.width === "number" && Number.isFinite(candidate.width)
      ? Math.max(0, candidate.width)
      : 0;
  const height =
    typeof candidate.height === "number" && Number.isFinite(candidate.height)
      ? Math.max(0, candidate.height)
      : 0;
  const area = width * height;
  const mp4Bonus = isMp4Url(candidate.url) ? 1 : 0;
  const bandwidth =
    typeof candidate.bandwidth === "number" && Number.isFinite(candidate.bandwidth)
      ? Math.max(0, candidate.bandwidth)
      : 0;
  const typeScore =
    typeof candidate.type === "number" && Number.isFinite(candidate.type)
      ? candidate.type
      : 0;

  return area * 1_000_000 + mp4Bonus * 100_000 + Math.min(99_999, bandwidth / 1000) + typeScore;
}

function hasBothVideoAndAudioCodecs(codecs: string): boolean {
  const hasVideo = /(avc1|h264|vp0?9|av01|hev1|hvc1)/.test(codecs);
  const hasAudio = /(mp4a|opus|aac|ac-3|ec-3)/.test(codecs);
  return hasVideo && hasAudio;
}

/**
 * Sanitizes a relative download subfolder path (no traversal, no drive letters).
 */
export function sanitizeDownloadSubpath(rawPath: string | undefined): string {
  if (typeof rawPath !== "string") return "";
  return rawPath
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "")
    .replace(/\\+/g, "/")
    .split("/")
    .map((seg) => sanitizeSegment(seg, 32))
    .filter((seg) => seg.length > 0)
    .slice(0, 4)
    .join("/");
}

/**
 * Builds a relative Chrome download path:
 * <downloadPath>/<reels|posts|stories|pfp|video|img>/<post_shortcode?>/<filename>
 */
export function buildDownloadRelativePath(options: {
  filename: string;
  mediaType: "video" | "img" | "reels" | "posts" | "stories" | "pfp";
  downloadPath?: string;
  separateByType?: boolean;
  postFolder?: string;
}): string {
  const parts: string[] = [];
  const base = sanitizeDownloadSubpath(options.downloadPath);
  if (base) {
    parts.push(base);
    if (options.separateByType !== false) {
      parts.push(options.mediaType);
    }
  }
  const postSeg = sanitizeSegment(options.postFolder, 40);
  if (postSeg) {
    parts.push(postSeg);
  }
  parts.push(options.filename);
  return parts.join("/");
}

/**
 * Selects the best practical MP4 URL with audio from a Reel record.
 * Rejects unvalidated hosts and refuses video-only DASH streams when audio is expected.
 */
export function selectBestReelMediaCandidate(
  record: RawReelMediaRecord,
  quality: "highest" | "balanced" | "compact" = "highest",
): SelectedReelMedia | null {
  const hasAudio = record.hasAudio !== false;

  const validVersions = (record.videoVersions ?? []).filter(
    (version) => version && isAllowedInstagramMediaUrl(version.url),
  );

  if (validVersions.length > 0) {
    const sorted = [...validVersions].sort(
      (a, b) => scoreProgressiveCandidate(b) - scoreProgressiveCandidate(a),
    );
    let best = sorted[0];
    if (quality === "compact") {
      best = sorted[sorted.length - 1];
    } else if (quality === "balanced") {
      const mid = sorted.find((v) => {
        const w = Number(v.width) || 0;
        const h = Number(v.height) || 0;
        return w > 0 && h > 0 && Math.min(w, h) <= 720;
      });
      best = mid ?? sorted[Math.min(1, sorted.length - 1)];
    }
    return {
      url: best.url,
      width: Number(best.width) || 0,
      height: Number(best.height) || 0,
      hasAudio,
      source: "video_versions",
      shortcode: record.code,
      mediaId: record.pk,
      username: record.username,
      takenAt: record.takenAt,
    };
  }

  if (record.videoUrl && isAllowedInstagramMediaUrl(record.videoUrl)) {
    return {
      url: record.videoUrl,
      width: 0,
      height: 0,
      hasAudio,
      source: "video_url",
      shortcode: record.code,
      mediaId: record.pk,
      username: record.username,
      takenAt: record.takenAt,
    };
  }

  if (record.dashManifest) {
    const reps = parseDashRepresentations(record.dashManifest);
    const muxedRep = reps
      .filter(
        (rep) =>
          rep.mimeType.startsWith("video/") &&
          hasBothVideoAndAudioCodecs(rep.codecs),
      )
      .sort((a, b) => b.width * b.height - a.width * a.height || b.bandwidth - a.bandwidth)[0];

    if (muxedRep) {
      return {
        url: muxedRep.url,
        width: muxedRep.width,
        height: muxedRep.height,
        hasAudio: true,
        source: "dash_muxed",
        shortcode: record.code,
        mediaId: record.pk,
        username: record.username,
        takenAt: record.takenAt,
      };
    }

    if (!hasAudio) {
      const silentVideoRep = reps
        .filter((rep) => rep.mimeType === "video/mp4")
        .sort((a, b) => b.width * b.height - a.width * a.height || b.bandwidth - a.bandwidth)[0];
      if (silentVideoRep) {
        return {
          url: silentVideoRep.url,
          width: silentVideoRep.width,
          height: silentVideoRep.height,
          hasAudio: false,
          source: "dash_silent",
          shortcode: record.code,
          mediaId: record.pk,
          username: record.username,
          takenAt: record.takenAt,
        };
      }
    }
  }

  return null;
}
