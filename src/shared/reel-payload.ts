import {
  extractPosterIdentity,
  isAllowedInstagramMediaUrl,
  type RawReelMediaRecord,
  type RawVideoVersion,
} from "./reel-download";

type UnknownRecord = Record<string, unknown>;

function isObject(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null;
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizePk(value: unknown): string | undefined {
  const raw = asString(value);
  if (!raw) return undefined;
  const numeric = raw.split("_")[0];
  return /^\d+$/.test(numeric) ? numeric : undefined;
}

function normalizeVideoVersions(raw: unknown): RawVideoVersion[] {
  if (!Array.isArray(raw)) return [];
  const versions: RawVideoVersion[] = [];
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
      id: asString(item.id),
    });
  }
  return versions;
}

function collectPosterUrls(node: UnknownRecord): string[] {
  const urls: string[] = [];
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

/**
 * Normalizes a single Instagram media-shaped object into a minimal RawReelMediaRecord.
 * Returns null if the object does not carry video media fields.
 */
export function normalizeMediaObject(node: unknown): RawReelMediaRecord | null {
  if (!isObject(node)) return null;

  const videoVersions = normalizeVideoVersions(node.video_versions);
  const rawVideoUrl = asString(node.video_url);
  const videoUrl =
    rawVideoUrl && isAllowedInstagramMediaUrl(rawVideoUrl) ? rawVideoUrl : undefined;
  const dashInfo = isObject(node.dash_info) ? node.dash_info : null;
  const dashManifest =
    asString(node.video_dash_manifest) ?? asString(dashInfo?.video_dash_manifest);

  if (videoVersions.length === 0 && !videoUrl && !dashManifest) {
    return null;
  }

  const code = asString(node.code) ?? asString(node.shortcode);
  const pk = normalizePk(node.pk) ?? normalizePk(node.id);
  const userObj = isObject(node.user)
    ? node.user
    : isObject(node.owner)
      ? node.owner
      : null;
  const username = asString(userObj?.username);
  const takenAt = asNumber(node.taken_at) ?? asNumber(node.taken_at_timestamp);
  const hasAudio = typeof node.has_audio === "boolean" ? node.has_audio : undefined;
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
    dashManifest,
  };
}

/**
 * Extracts normalized Reel/video records from an arbitrary Instagram GraphQL,
 * Relay, or REST JSON payload without overflowing or leaking unrelated data.
 */
export function extractReelRecordsFromPayload(
  root: unknown,
  maxVisited = 5000,
): RawReelMediaRecord[] {
  if (!isObject(root) && !Array.isArray(root)) return [];

  const records: RawReelMediaRecord[] = [];
  const seenKeys = new Set<string>();
  const visited = new WeakSet<object>();
  const queue: unknown[] = [root];
  let visitedCount = 0;

  while (queue.length > 0 && visitedCount < maxVisited) {
    const current = queue.shift();
    if (!isObject(current) && !Array.isArray(current)) continue;
    if (visited.has(current as object)) continue;
    visited.add(current as object);
    visitedCount += 1;

    if (Array.isArray(current)) {
      for (const item of current) {
        if (isObject(item) || Array.isArray(item)) queue.push(item);
      }
      continue;
    }

    const normalized = normalizeMediaObject(current);
    if (normalized) {
      const dedupeKey =
        normalized.pk ??
        normalized.code ??
        normalized.videoVersions?.[0]?.url ??
        normalized.videoUrl ??
        "";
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

/**
 * Scores how strongly a RawReelMediaRecord matches the target video hints.
 */
export function matchReelRecord(
  records: readonly RawReelMediaRecord[],
  hints: {
    shortcode?: string | null;
    mediaId?: string | null;
    posterUrl?: string | null;
  },
): RawReelMediaRecord | null {
  if (records.length === 0) return null;

  const posterIdentity = hints.posterUrl
    ? extractPosterIdentity(hints.posterUrl)
    : { cacheId: null, pathname: null };

  // 1. Exact poster cache ID / pathname match binds tightly to the rendered <video>.
  if (posterIdentity.cacheId || posterIdentity.pathname) {
    for (const record of records) {
      for (const candidatePoster of record.posterUrls ?? []) {
        const candidateIdentity = extractPosterIdentity(candidatePoster);
        if (
          posterIdentity.cacheId &&
          candidateIdentity.cacheId &&
          posterIdentity.cacheId === candidateIdentity.cacheId
        ) {
          return record;
        }
        if (
          posterIdentity.pathname &&
          candidateIdentity.pathname &&
          posterIdentity.pathname === candidateIdentity.pathname
        ) {
          return record;
        }
      }
      if (posterIdentity.cacheId && record.pk === posterIdentity.cacheId) {
        return record;
      }
    }
  }

  // 2. Exact shortcode match.
  if (hints.shortcode) {
    const byCode = records.find((record) => record.code === hints.shortcode);
    if (byCode) return byCode;
  }

  // 3. Exact numeric media ID match.
  if (hints.mediaId) {
    const byPk = records.find((record) => record.pk === hints.mediaId);
    if (byPk) return byPk;
  }

  return null;
}

/**
 * Extracts normalized Reel records from an HTML document's <script> JSON tags.
 */
export function extractReelRecordsFromHtml(html: string): RawReelMediaRecord[] {
  if (typeof html !== "string" || !html) return [];
  const records: RawReelMediaRecord[] = [];
  const scriptPattern = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;

  for (const match of html.matchAll(scriptPattern)) {
    const body = match[1]?.trim();
    if (!body || !body.startsWith("{")) continue;
    if (
      !body.includes("video_versions") &&
      !body.includes("video_url") &&
      !body.includes("video_dash_manifest")
    ) {
      continue;
    }
    try {
      const parsed = JSON.parse(body);
      records.push(...extractReelRecordsFromPayload(parsed));
    } catch {
      // Ignore non-JSON or malformed script payloads.
    }
  }
  return records;
}
