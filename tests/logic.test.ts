import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { clampSeekTime, isEditableTarget, selectActiveCandidate } from "../src/content/logic";
import {
  extractPosterIdentity,
  extractShortcodeFromPath,
  isAllowedInstagramMediaUrl,
  isAllowedInstagramPageUrl,
  parseDashRepresentations,
  sanitizeReelFilename,
  selectBestReelMediaCandidate,
  shortcodeToMediaId,
} from "../src/shared/reel-download";
import {
  extractReelRecordsFromHtml,
  extractReelRecordsFromPayload,
  matchReelRecord,
} from "../src/shared/reel-payload";
import { normalizePatch, normalizeSettings } from "../src/shared/settings";

test("active selection prefers the largest visible video, not the latest observer entry", () => {
  const active = { id: "active" };
  const preload = { id: "preload" };
  const selected = selectActiveCandidate([
    {
      value: active,
      connected: true,
      intersectionRatio: 0.82,
      visibleArea: 410_000,
      centerDistance: 0.08,
      playing: true,
    },
    {
      value: preload,
      connected: true,
      intersectionRatio: 0.62,
      visibleArea: 285_000,
      centerDistance: 0.31,
      playing: false,
    },
  ], active);
  assert.equal(selected, active);
});

test("active selection switches when the next video is materially more visible", () => {
  const previous = { id: "previous" };
  const next = { id: "next" };
  const selected = selectActiveCandidate([
    {
      value: previous,
      connected: true,
      intersectionRatio: 0.24,
      visibleArea: 95_000,
      centerDistance: 0.42,
      playing: false,
    },
    {
      value: next,
      connected: true,
      intersectionRatio: 0.86,
      visibleArea: 430_000,
      centerDistance: 0.05,
      playing: true,
    },
  ], previous);
  assert.equal(selected, next);
});

test("detached and nearly hidden videos are never selected", () => {
  const selected = selectActiveCandidate([
    {
      value: "detached",
      connected: false,
      intersectionRatio: 1,
      visibleArea: 500_000,
      centerDistance: 0,
      playing: true,
    },
    {
      value: "hidden",
      connected: true,
      intersectionRatio: 0.05,
      visibleArea: 20_000,
      centerDistance: 0,
      playing: false,
    },
  ], null);
  assert.equal(selected, null);
});

test("seek values reject non-finite input and clamp to media bounds", () => {
  assert.equal(clampSeekTime(Number.NaN, 100), null);
  assert.equal(clampSeekTime(-5, 100), 0);
  assert.equal(clampSeekTime(120, 100), 100);
  assert.equal(clampSeekTime(35, Number.POSITIVE_INFINITY, 80), 35);
  assert.equal(clampSeekTime(90, Number.POSITIVE_INFINITY, 80), 80);
});

test("hotkey target detection protects form and editable elements", () => {
  assert.equal(isEditableTarget({ tagName: "INPUT" } as unknown as EventTarget), true);
  assert.equal(isEditableTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget), true);
  assert.equal(isEditableTarget({ tagName: "DIV", closest: () => null } as unknown as EventTarget), false);
});

test("settings normalization rejects corrupt storage values and clamps ranges", () => {
  const settings = normalizeSettings({
    autoScroll: "yes",
    hudEnabled: false,
    defaultSpeed: 9,
    defaultVolume: -2,
  });
  assert.equal(settings.autoScroll, true);
  assert.equal(settings.hudEnabled, false);
  assert.equal(settings.defaultSpeed, 2);
  assert.equal(settings.defaultVolume, 0);
  assert.deepEqual(normalizePatch({ defaultSpeed: 3 }), { defaultSpeed: 2 });
});

test("media URL validation restricts downloads to HTTPS Instagram CDN hosts", () => {
  assert.equal(isAllowedInstagramMediaUrl("https://scontent-ord5-2.cdninstagram.com/v/reel.mp4"), true);
  assert.equal(isAllowedInstagramMediaUrl("https://video-lax3-1.xx.fbcdn.net/v/t50/video.mp4"), true);
  assert.equal(isAllowedInstagramMediaUrl("https://www.instagram.com/reel/C123/"), true);

  assert.equal(isAllowedInstagramMediaUrl("http://scontent.cdninstagram.com/reel.mp4"), false);
  assert.equal(isAllowedInstagramMediaUrl("javascript:alert(1)"), false);
  assert.equal(isAllowedInstagramMediaUrl("data:video/mp4;base64,AAAA"), false);
  assert.equal(isAllowedInstagramMediaUrl("blob:https://www.instagram.com/uuid"), false);
  assert.equal(isAllowedInstagramMediaUrl("https://user:pass@scontent.cdninstagram.com/reel.mp4"), false);
  assert.equal(isAllowedInstagramMediaUrl("https://127.0.0.1/reel.mp4"), false);
  assert.equal(isAllowedInstagramMediaUrl("https://cdninstagram.com.evil.example/reel.mp4"), false);
  assert.equal(isAllowedInstagramMediaUrl("https://evil-fbcdn.net/reel.mp4"), false);
});

test("page origin validation accepts only HTTPS instagram.com origins", () => {
  assert.equal(isAllowedInstagramPageUrl("https://www.instagram.com/reels/C8abc123/"), true);
  assert.equal(isAllowedInstagramPageUrl("https://instagram.com/p/C8abc123/"), true);
  assert.equal(isAllowedInstagramPageUrl("http://www.instagram.com/reels/C8abc123/"), false);
  assert.equal(isAllowedInstagramPageUrl("https://instagram.com.attacker.test/"), false);
});

test("shortcode extraction and numeric media ID conversion handle reels and private suffixes", () => {
  assert.equal(extractShortcodeFromPath("/reels/Chunk8-jurw/"), "Chunk8-jurw");
  assert.equal(extractShortcodeFromPath("/reel/Chunk8-jurw/"), "Chunk8-jurw");
  assert.equal(extractShortcodeFromPath("/voxelepic/reel/Chunk8-jurw/"), "Chunk8-jurw");
  assert.equal(extractShortcodeFromPath("/p/aye83DjauH/"), "aye83DjauH");
  assert.equal(extractShortcodeFromPath("/reels/audio/12345/"), null);
  assert.equal(extractShortcodeFromPath("/reels/"), null);

  assert.equal(shortcodeToMediaId("aye83DjauH"), "482584233761418119");
  // Private long shortcode appends 28 characters after the base64 media ID.
  assert.equal(shortcodeToMediaId("aye83DjauH" + "A".repeat(28)), "482584233761418119");
});

test("filename sanitization blocks path traversal and reserved Windows names", () => {
  const sanitized = sanitizeReelFilename({
    username: "../evil/user",
    shortcode: "Chunk8-jurw",
    takenAt: 1700000000,
  });
  assert.equal(sanitized, "ig_reel_evil_user_Chunk8-jurw_2023-11-14.mp4");
  assert.equal(sanitized.includes(".."), false);
  assert.equal(sanitizeReelFilename({ username: "CON", shortcode: "" }), "instagram_media.mp4");
  assert.equal(sanitizeReelFilename({}), "instagram_media.mp4");
});

test("candidate selection picks highest-resolution MP4 and enforces audio availability", () => {
  const best = selectBestReelMediaCandidate({
    code: "Chunk8-jurw",
    pk: "2913264587344526064",
    username: "instagram",
    takenAt: 1661529231,
    hasAudio: true,
    videoVersions: [
      { url: "https://evil.example/fake.mp4", width: 4000, height: 4000, type: 101 },
      { url: "https://scontent.cdninstagram.com/low.mp4", width: 480, height: 854, type: 102 },
      { url: "https://video-ord5-2.xx.fbcdn.net/hd.mp4", width: 1080, height: 1920, type: 101 },
    ],
  });
  assert.equal(best?.url, "https://video-ord5-2.xx.fbcdn.net/hd.mp4");
  assert.equal(best?.hasAudio, true);
  assert.equal(best?.width, 1080);

  // Split video-only + audio-only DASH without progressive video_versions must not
  // silently download a video-only track when hasAudio is true.
  const dashOnlyWithAudio = `
    <MPD>
      <Period>
        <AdaptationSet mimeType="video/mp4">
          <Representation width="1080" height="1920" codecs="avc1.64002a">
            <BaseURL>https://scontent.cdninstagram.com/video-only.mp4</BaseURL>
          </Representation>
        </AdaptationSet>
        <AdaptationSet mimeType="audio/mp4">
          <Representation codecs="mp4a.40.2">
            <BaseURL>https://scontent.cdninstagram.com/audio-only.mp4</BaseURL>
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>
  `;
  assert.equal(parseDashRepresentations(dashOnlyWithAudio).length, 2);
  assert.equal(
    selectBestReelMediaCandidate({ hasAudio: true, dashManifest: dashOnlyWithAudio }),
    null,
  );

  // Silent Reel (hasAudio === false) may safely download video-only DASH MP4.
  const silentDash = selectBestReelMediaCandidate({
    hasAudio: false,
    dashManifest: dashOnlyWithAudio,
  });
  assert.equal(silentDash?.url, "https://scontent.cdninstagram.com/video-only.mp4");
  assert.equal(silentDash?.hasAudio, false);
});

test("payload extraction and poster matching bind strictly to the target Reel", () => {
  const posterCacheKey = Buffer.from("2913264587344526064").toString("base64");
  const payload = {
    data: {
      xdt_api__v1__clips__home__connection_v2: {
        edges: [
          {
            node: {
              media: {
                pk: "1111111111111",
                code: "FIRST_REEL",
                user: { username: "first" },
                video_versions: [
                  { url: "https://scontent.cdninstagram.com/first.mp4", width: 720, height: 1280 },
                ],
                image_versions2: {
                  candidates: [{ url: "https://scontent.cdninstagram.com/p/first.jpg?ig_cache_key=MTExMTExMTExMTExMQ%3D%3D" }],
                },
              },
            },
          },
          {
            node: {
              media: {
                pk: "2913264587344526064",
                code: "SECOND_REEL",
                user: { username: "second" },
                video_versions: [
                  { url: "https://scontent.cdninstagram.com/second.mp4", width: 1080, height: 1920 },
                ],
                image_versions2: {
                  candidates: [{ url: `https://scontent.cdninstagram.com/p/second.jpg?ig_cache_key=${encodeURIComponent(posterCacheKey)}` }],
                },
              },
            },
          },
        ],
      },
    },
  };

  const records = extractReelRecordsFromPayload(payload);
  assert.equal(records.length, 2);

  // Even if URL shortcode lags behind during rapid scrolling, poster cache ID selects SECOND_REEL.
  const matched = matchReelRecord(records, {
    shortcode: "FIRST_REEL",
    posterUrl: `https://scontent.cdninstagram.com/different-host/second.jpg?ig_cache_key=${encodeURIComponent(posterCacheKey)}`,
  });
  assert.equal(matched?.code, "SECOND_REEL");
  assert.equal(extractPosterIdentity(`https://scontent.cdninstagram.com/a.jpg?ig_cache_key=${encodeURIComponent(posterCacheKey)}`).cacheId, "2913264587344526064");

  const htmlRecords = extractReelRecordsFromHtml(
    `<html><script type="application/json" data-sjs>${JSON.stringify(payload)}</script></html>`,
  );
  assert.equal(htmlRecords.length, 2);
});

test("background download handler enforces sender, URL allowlist, filename sanitization, and failure reporting", async () => {
  const source = fs.readFileSync(path.resolve("public", "background.js"), "utf8");
  type MessageHandler = (
    message: unknown,
    sender: unknown,
    sendResponse: (resp: unknown) => void,
  ) => boolean;
  type DownloadChangedHandler = (delta: {
    id: number;
    state?: { current?: string };
    error?: { current?: string };
  }) => void;

  const messageListeners: MessageHandler[] = [];
  const changedListeners: DownloadChangedHandler[] = [];
  const downloadCalls: Array<{ url: string; filename: string }> = [];
  let nextDownloadId = 40;
  let nextDownloadBehavior: { error?: string; interruptedError?: string } = {};

  const mockChrome = {
    runtime: {
      id: "ext-id-1",
      lastError: undefined as { message: string } | undefined,
      onMessage: { addListener: (fn: MessageHandler) => messageListeners.push(fn) },
      onInstalled: { addListener: () => undefined },
    },
    tabs: { query: (_q: unknown, cb: (tabs: unknown[]) => void) => cb([]) },
    storage: { local: { get: () => undefined, set: () => undefined } },
    scripting: { executeScript: () => undefined, insertCSS: () => undefined },
    downloads: {
      download(
        opts: { url: string; filename: string },
        cb: (downloadId?: number) => void,
      ) {
        downloadCalls.push({ url: opts.url, filename: opts.filename });
        if (nextDownloadBehavior.error) {
          mockChrome.runtime.lastError = { message: nextDownloadBehavior.error };
          cb(undefined);
          mockChrome.runtime.lastError = undefined;
          return;
        }
        const id = nextDownloadId++;
        cb(id);
        queueMicrotask(() => {
          for (const listener of [...changedListeners]) {
            if (nextDownloadBehavior.interruptedError) {
              listener({
                id,
                state: { current: "interrupted" },
                error: { current: nextDownloadBehavior.interruptedError },
              });
            } else {
              listener({ id, state: { current: "complete" } });
            }
          }
        });
      },
      search: () => undefined,
      onChanged: {
        addListener: (fn: DownloadChangedHandler) => changedListeners.push(fn),
        removeListener: (fn: DownloadChangedHandler) => {
          const idx = changedListeners.indexOf(fn);
          if (idx >= 0) changedListeners.splice(idx, 1);
        },
      },
    },
  };

  vm.runInNewContext(source, {
    chrome: mockChrome,
    URL,
    console,
    setTimeout,
    clearTimeout,
  });

  const handler = messageListeners[0];
  assert.ok(handler, "background.js should register onMessage listener");

  const invoke = (message: unknown, sender: unknown) =>
    new Promise<Record<string, unknown>>((resolve) => {
      handler(message, sender, (resp) => resolve(resp as Record<string, unknown>));
    });

  // 1. Rejects untrusted sender extension ID & non-Instagram origin.
  assert.equal(
    (await invoke(
      { type: "download-reel", url: "https://scontent.cdninstagram.com/v.mp4", filename: "a.mp4" },
      { id: "other-ext", tab: { id: 1 }, url: "https://www.instagram.com/reels/1/" },
    )).ok,
    false,
  );
  assert.equal(
    (await invoke(
      { type: "download-reel", url: "https://scontent.cdninstagram.com/v.mp4", filename: "a.mp4" },
      { id: "ext-id-1", tab: { id: 1 }, url: "https://evil.example/phish" },
    )).ok,
    false,
  );

  // 2. Rejects non-allowlisted media URL.
  assert.equal(
    (await invoke(
      { type: "download-reel", url: "https://evil.example/malware.exe", filename: "a.mp4" },
      { id: "ext-id-1", tab: { id: 1 }, url: "https://www.instagram.com/reels/1/" },
    )).ok,
    false,
  );

  // 3. Sanitizes traversal filenames and Windows reserved stems, completing valid download.
  nextDownloadBehavior = {};
  const okResult = await invoke(
    {
      type: "download-reel",
      url: "https://scontent-ord5-1.cdninstagram.com/reel.mp4",
      filename: "../../../../CON.mp4",
    },
    { id: "ext-id-1", tab: { id: 1 }, url: "https://www.instagram.com/reels/C123/" },
  );
  assert.equal(okResult.ok, true);
  assert.equal(downloadCalls.at(-1)?.filename, "instagram_reel.mp4");
  assert.equal(changedListeners.length, 0);

  // 4. Surfaces interrupted / canceled download errors cleanly.
  nextDownloadBehavior = { interruptedError: "SERVER_FORBIDDEN" };
  const errResult = await invoke(
    {
      type: "download-reel",
      url: "https://video.xx.fbcdn.net/reel.mp4",
      filename: "ig_reel_123.mp4",
    },
    { id: "ext-id-1", tab: { id: 1 }, url: "https://www.instagram.com/reels/C123/" },
  );
  assert.equal(errResult.ok, false);
  assert.match(String(errResult.error), /SERVER_FORBIDDEN/);
  assert.equal(changedListeners.length, 0);
});
