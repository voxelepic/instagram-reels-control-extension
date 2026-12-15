import React from "react";
import { createRoot, type Root } from "react-dom/client";
import HUD, { type HudActions } from "./HUD";
import {
  cleanupDownloaderResources,
  downloadActivePostImage,
  downloadActiveReelVideo,
  type ReelDownloadState,
} from "./downloader";
import { clampSeekTime, isEditableTarget, selectActiveCandidate } from "./logic";
import {
  DEFAULT_SETTINGS,
  clamp,
  normalizeSettings,
  type ExtensionSettings,
  type SettingsPatch,
} from "../shared/settings";
import {
  extensionContextAvailable,
  readSettings,
  subscribeToSettings,
  writeSettings,
} from "../shared/storage";

declare global {
  interface Window {
    __instagramReelsControlCleanup__?: () => void;
  }
}

type VideoMetric = {
  intersectionRatio: number;
  visibleArea: number;
  centerDistance: number;
};

const HUD_ATTRIBUTE = "data-instagram-reels-control-root";
const trackedVideos = new Set<HTMLVideoElement>();
const metrics = new Map<HTMLVideoElement, VideoMetric>();
const originalControls = new WeakMap<HTMLVideoElement, boolean>();
const videoIds = new WeakMap<HTMLVideoElement, number>();
const downloadStates = new WeakMap<HTMLVideoElement, ReelDownloadState>();
const downloadResetTimers = new WeakMap<HTMLVideoElement, number>();
const activeDownloadVideos = new WeakSet<HTMLVideoElement>();
const activeDownloadControllers = new Set<AbortController>();
const activeResetTimerIds = new Set<number>();
const IDLE_DOWNLOAD_STATE: ReelDownloadState = { status: "idle" };

let nextVideoId = 1;
let hudPopKey = 0;
let activeVideo: HTMLVideoElement | null = null;
let activeImage: HTMLImageElement | null = null;
let hoveredVideo: HTMLVideoElement | null = null;
let hoveredImage: HTMLImageElement | null = null;
let imageDownloadState: ReelDownloadState = { status: "idle" };
let settings: ExtensionSettings = { ...DEFAULT_SETTINGS };
let hudContainer: HTMLDivElement | null = null;
let reactRoot: Root | null = null;
let intersectionObserver: IntersectionObserver | null = null;
let mutationObserver: MutationObserver | null = null;
let activeResizeObserver: ResizeObserver | null = null;
let positionFrame: number | null = null;
let autoScrollTimer: number | null = null;
let contextTimer: number | null = null;
let stopped = false;
let hoveringVideo = false;
let hoveringHud = false;
let unsubscribeSettings: () => void = () => undefined;

function warn(message: string, error?: unknown) {
  if (error === undefined) console.warn(`[Reels Control] ${message}`);
  else console.warn(`[Reels Control] ${message}`, error);
}

function videoId(video: HTMLVideoElement) {
  let id = videoIds.get(video);
  if (!id) {
    id = nextVideoId++;
    videoIds.set(video, id);
  }
  return id;
}

function measureVideo(video: HTMLVideoElement): VideoMetric {
  const rect = video.getBoundingClientRect();
  const left = Math.max(0, rect.left);
  const top = Math.max(0, rect.top);
  const right = Math.min(window.innerWidth, rect.right);
  const bottom = Math.min(window.innerHeight, rect.bottom);
  const visibleWidth = Math.max(0, right - left);
  const visibleHeight = Math.max(0, bottom - top);
  const visibleArea = visibleWidth * visibleHeight;
  const totalArea = Math.max(1, rect.width * rect.height);
  const viewportDiagonal = Math.max(1, Math.hypot(window.innerWidth, window.innerHeight));
  const centerDistance = Math.hypot(
    rect.left + rect.width / 2 - window.innerWidth / 2,
    rect.top + rect.height / 2 - window.innerHeight / 2,
  ) / viewportDiagonal;

  return {
    intersectionRatio: visibleArea / totalArea,
    visibleArea,
    centerDistance,
  };
}

function updateMetric(entry: IntersectionObserverEntry) {
  const video = entry.target as HTMLVideoElement;
  const viewportDiagonal = Math.max(1, Math.hypot(window.innerWidth, window.innerHeight));
  const centerDistance = Math.hypot(
    entry.boundingClientRect.left + entry.boundingClientRect.width / 2 - window.innerWidth / 2,
    entry.boundingClientRect.top + entry.boundingClientRect.height / 2 - window.innerHeight / 2,
  ) / viewportDiagonal;
  metrics.set(video, {
    intersectionRatio: entry.intersectionRatio,
    visibleArea: entry.intersectionRect.width * entry.intersectionRect.height,
    centerDistance,
  });
}

function activeModalDialog(): Element | null {
  const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter((dialog) => {
    const style = window.getComputedStyle(dialog);
    if (style.display === "none" || style.visibility === "hidden") return false;
    return dialog.querySelector("img, video") !== null;
  });
  return dialogs.length > 0 ? dialogs[dialogs.length - 1] : null;
}

function findActivePostImage(): HTMLImageElement | null {
  const modal = activeModalDialog();
  if (hoveredImage?.isConnected && (!modal || modal.contains(hoveredImage))) {
    return hoveredImage;
  }

  const path = window.location.pathname;
  const root: ParentNode | null =
    modal ??
    (path.startsWith("/p/") || path.startsWith("/stories/")
      ? document.querySelector("main, section")
      : null);
  if (!root) return null;

  let best: HTMLImageElement | null = null;
  let bestArea = 0;
  for (const img of root.querySelectorAll<HTMLImageElement>("img")) {
    if (!img.isConnected) continue;
    const rect = img.getBoundingClientRect();
    if (rect.width < 150 || rect.height < 150) continue;
    const area = rect.width * rect.height;
    if (area > bestArea) {
      bestArea = area;
      best = img;
    }
  }
  return best;
}

function selectActiveVideo() {
  const modal = activeModalDialog();
  if (
    hoveredVideo &&
    hoveredVideo.isConnected &&
    (!modal || modal.contains(hoveredVideo)) &&
    measureVideo(hoveredVideo).intersectionRatio >= 0.12
  ) {
    activeImage = null;
    setActiveVideo(hoveredVideo);
    return;
  }

  // On /explore/ without an open modal, only show the HUD on the hovered tile.
  if (!modal && window.location.pathname.startsWith("/explore")) {
    const nextImage = hoveredImage?.isConnected ? hoveredImage : null;
    const imageChanged = nextImage !== activeImage;
    activeImage = nextImage;
    setActiveVideo(null);
    if (imageChanged) renderHud();
    return;
  }

  const candidates = Array.from(trackedVideos, (video) => {
    // Refresh every candidate for this decision. IntersectionObserver batches
    // can leave the previous active video's ratio stale during rapid DOM moves.
    const metric = measureVideo(video);
    metrics.set(video, metric);
    const allowedByModal = !modal || modal.contains(video);
    return {
      value: video,
      connected: video.isConnected && allowedByModal,
      intersectionRatio: metric.intersectionRatio,
      visibleArea: metric.visibleArea,
      centerDistance: metric.centerDistance,
      playing: !video.paused && !video.ended,
    };
  });

  const nextVideo = selectActiveCandidate(candidates, activeVideo);
  const nextImage = nextVideo ? null : findActivePostImage();
  const imageChanged = nextImage !== activeImage;
  activeImage = nextImage;
  setActiveVideo(nextVideo);
  if (!nextVideo && imageChanged) {
    renderHud();
  }

  // Pause background Explore feed miniplayers when a modal or Reel/post viewer is open.
  const path = window.location.pathname;
  const inViewer = Boolean(modal) || path.startsWith("/reels/") || path.startsWith("/reel/") || path.startsWith("/p/");
  if (inViewer) {
    for (const video of trackedVideos) {
      if (!video.isConnected || video === nextVideo) continue;
      if (modal && modal.contains(video)) continue;
      if (!video.paused) {
        try {
          video.pause();
        } catch {
          // Ignore media pause errors.
        }
      }
    }
  }
}

function schedulePosition() {
  if (positionFrame !== null || stopped) return;
  positionFrame = window.requestAnimationFrame(() => {
    positionFrame = null;
    positionHud();
  });
}

let lastHudLeft = 0;
let lastHudTop = 0;

function positionHud() {
  const targetElement = activeVideo?.isConnected
    ? activeVideo
    : activeImage?.isConnected
      ? activeImage
      : null;
  if (!targetElement || !hudContainer) return;
  const rect = targetElement.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    hudContainer.style.visibility = "hidden";
    return;
  }

  const dx = lastHudLeft ? clamp(lastHudLeft - rect.left, -18, 18) : 0;
  const dy = lastHudTop ? clamp(lastHudTop - rect.top, -14, 14) : -6;
  lastHudLeft = rect.left;
  lastHudTop = rect.top;
  hudContainer.style.setProperty("--rc-slide-x", `${Math.round(dx)}px`);
  hudContainer.style.setProperty("--rc-slide-y", `${Math.round(dy)}px`);

  Object.assign(hudContainer.style, {
    display: "block",
    visibility: "visible",
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
  });
}

function ensureHudRoot() {
  if (hudContainer?.isConnected && reactRoot) return;

  document.querySelectorAll<HTMLElement>(`[${HUD_ATTRIBUTE}]`).forEach((element) => element.remove());
  hudContainer = document.createElement("div");
  hudContainer.setAttribute(HUD_ATTRIBUTE, "");
  hudContainer.className = "react-hud-container";
  Object.assign(hudContainer.style, {
    position: "fixed",
    pointerEvents: "none",
    zIndex: "2147483647",
    left: "0px",
    top: "0px",
    width: "0px",
    height: "0px",
    isolation: "isolate",
  });
  hudContainer.addEventListener("pointerenter", handleHudEnter);
  hudContainer.addEventListener("pointerleave", handleHudLeave);
  document.documentElement.appendChild(hudContainer);
  reactRoot = createRoot(hudContainer);
}

function applyVideoSettings(video: HTMLVideoElement) {
  if (!video.isConnected) return;
  try {
    video.playbackRate = settings.defaultSpeed;
    video.volume = settings.defaultVolume;
    video.muted = settings.isMuted;
    video.controls = settings.useNativeControls;
  } catch (error) {
    warn("Could not apply playback settings.", error);
  }
}

function usableActiveVideo(expected?: HTMLVideoElement) {
  if (!activeVideo?.isConnected) return null;
  const modal = activeModalDialog();
  if (modal && !modal.contains(activeVideo)) return null;
  if (expected && activeVideo !== expected) return null;
  const metric = metrics.get(activeVideo) ?? measureVideo(activeVideo);
  return metric.intersectionRatio >= 0.12 ? activeVideo : null;
}

function seekableEnd(video: HTMLVideoElement) {
  if (video.seekable.length === 0) return undefined;
  const end = video.seekable.end(video.seekable.length - 1);
  return Number.isFinite(end) ? end : undefined;
}

function seekVideo(video: HTMLVideoElement, seconds: number) {
  if (!usableActiveVideo(video)) return;
  const nextTime = clampSeekTime(seconds, video.duration, seekableEnd(video));
  if (nextTime === null) return;
  try {
    video.currentTime = nextTime;
  } catch (error) {
    warn("Could not seek the active Reel.", error);
  }
}

async function playVideo(video: HTMLVideoElement) {
  if (!usableActiveVideo(video)) return;
  try {
    await video.play();
  } catch (error) {
    warn("Playback was blocked or failed.", error);
  }
}

function togglePlayback(video: HTMLVideoElement) {
  if (!usableActiveVideo(video)) return;
  if (video.paused || video.ended) {
    if (video.ended) seekVideo(video, 0);
    void playVideo(video);
  } else {
    video.pause();
  }
}

function persistSettings(patch: SettingsPatch) {
  void writeSettings(patch).catch((error) => {
    warn("Could not save settings.", error);
    if (!extensionContextAvailable()) cleanup();
  });
}

function updateSettings(patch: SettingsPatch, persist = true) {
  settings = normalizeSettings({ ...settings, ...patch });
  if (activeVideo) applyVideoSettings(activeVideo);
  renderHud();
  if (activeVideo?.ended && settings.autoScroll) scheduleAutoScroll(activeVideo);
  if (!settings.autoScroll) clearAutoScrollTimer();
  if (persist) persistSettings(patch);
}

function setVolume(video: HTMLVideoElement, volume: number) {
  if (!usableActiveVideo(video)) return;
  const nextVolume = clamp(volume, 0, 1);
  updateSettings({ defaultVolume: nextVolume, isMuted: nextVolume === 0 ? true : false });
}

function setSpeed(video: HTMLVideoElement, speed: number) {
  if (!usableActiveVideo(video)) return;
  updateSettings({ defaultSpeed: clamp(speed, 0.5, 2) });
}

async function togglePictureInPicture(video: HTMLVideoElement) {
  if (!usableActiveVideo(video) || !document.pictureInPictureEnabled) return;
  try {
    if (document.pictureInPictureElement === video) {
      await document.exitPictureInPicture();
      return;
    }
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    await video.requestPictureInPicture();
  } catch (error) {
    warn("Picture in Picture could not be changed.", error);
  }
}

function clearDownloadResetTimer(video: HTMLVideoElement) {
  const existing = downloadResetTimers.get(video);
  if (existing !== undefined) {
    window.clearTimeout(existing);
    activeResetTimerIds.delete(existing);
    downloadResetTimers.delete(video);
  }
}

function setVideoDownloadState(video: HTMLVideoElement, state: ReelDownloadState) {
  downloadStates.set(video, state);
  if (activeVideo === video) {
    renderHud();
  }
}

function scheduleDownloadStateReset(video: HTMLVideoElement, delayMs: number) {
  clearDownloadResetTimer(video);
  const timer = window.setTimeout(() => {
    activeResetTimerIds.delete(timer);
    downloadResetTimers.delete(video);
    if (stopped || activeDownloadVideos.has(video)) return;
    setVideoDownloadState(video, IDLE_DOWNLOAD_STATE);
  }, delayMs);
  activeResetTimerIds.add(timer);
  downloadResetTimers.set(video, timer);
}

async function downloadReel(video: HTMLVideoElement) {
  const targetVideo = usableActiveVideo(video);
  if (!targetVideo || stopped) return;
  if (activeDownloadVideos.has(targetVideo)) return;

  clearDownloadResetTimer(targetVideo);
  activeDownloadVideos.add(targetVideo);
  const controller = new AbortController();
  activeDownloadControllers.add(controller);
  setVideoDownloadState(targetVideo, { status: "loading" });

  try {
    await downloadActiveReelVideo(targetVideo, controller.signal, {
      quality: settings.downloadQuality,
      downloadPath: settings.downloadPath,
      separateByType: settings.separateByType,
    });
    if (stopped || controller.signal.aborted) return;
    setVideoDownloadState(targetVideo, { status: "success" });
    scheduleDownloadStateReset(targetVideo, 1800);
  } catch (error) {
    if (stopped || controller.signal.aborted) return;
    if (error instanceof DOMException && error.name === "AbortError") return;
    const message = error instanceof Error ? error.message : "Download failed";
    warn("Reel download failed.", error);
    setVideoDownloadState(targetVideo, { status: "error", error: message });
    scheduleDownloadStateReset(targetVideo, 2600);
  } finally {
    activeDownloadControllers.delete(controller);
    activeDownloadVideos.delete(targetVideo);
  }
}

async function downloadPostImage(img: HTMLImageElement) {
  if (!img.isConnected || stopped || imageDownloadState.status === "loading") return;
  const controller = new AbortController();
  activeDownloadControllers.add(controller);
  imageDownloadState = { status: "loading" };
  renderHud();
  try {
    await downloadActivePostImage(img, controller.signal, {
      quality: settings.downloadQuality,
      downloadPath: settings.downloadPath,
      separateByType: settings.separateByType,
    });
    if (stopped || controller.signal.aborted) return;
    imageDownloadState = { status: "success" };
    renderHud();
    window.setTimeout(() => {
      if (!stopped) {
        imageDownloadState = { status: "idle" };
        renderHud();
      }
    }, 1800);
  } catch (error) {
    if (stopped || controller.signal.aborted) return;
    if (error instanceof DOMException && error.name === "AbortError") return;
    const message = error instanceof Error ? error.message : "Download failed";
    warn("Post image download failed.", error);
    imageDownloadState = { status: "error", error: message };
    renderHud();
    window.setTimeout(() => {
      if (!stopped) {
        imageDownloadState = { status: "idle" };
        renderHud();
      }
    }, 2600);
  } finally {
    activeDownloadControllers.delete(controller);
  }
}

function hudActionsFor(video: HTMLVideoElement): HudActions {
  return {
    seekTo: (seconds) => seekVideo(video, seconds),
    togglePlay: () => togglePlayback(video),
    downloadReel: () => {
      void downloadReel(video);
    },
  };
}

function renderHud() {
  if (!activeVideo && !activeImage) {
    reactRoot?.render(null);
    if (hudContainer) hudContainer.style.visibility = "hidden";
    return;
  }

  ensureHudRoot();
  if (activeVideo) {
    const video = activeVideo;
    reactRoot?.render(
      <HUD
        key={`${videoId(video)}-${hudPopKey}`}
        video={video}
        settings={settings}
        actions={hudActionsFor(video)}
        downloadState={downloadStates.get(video) ?? IDLE_DOWNLOAD_STATE}
        isHovered={hoveringVideo || hoveringHud}
      />,
    );
  } else if (activeImage) {
    const image = activeImage;
    reactRoot?.render(
      <HUD
        key={`img-${image.currentSrc || image.src}`}
        image={image}
        settings={settings}
        actions={{
          seekTo: () => undefined,
          togglePlay: () => undefined,
          downloadReel: () => {
            void downloadPostImage(image);
          },
        }}
        downloadState={imageDownloadState}
        isHovered={hoveringHud || hoveredImage === image}
      />,
    );
  }
  schedulePosition();
}

function clearAutoScrollTimer() {
  if (autoScrollTimer !== null) {
    window.clearTimeout(autoScrollTimer);
    autoScrollTimer = null;
  }
}

function isVisible(element: Element) {
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const style = window.getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
}

function commentsOrEditorOpen(video: HTMLVideoElement) {
  if (isEditableTarget(document.activeElement)) return true;
  const scope = video.closest("[role='dialog'], article") ?? video.parentElement;
  if (!scope) return false;
  return Array.from(
    scope.querySelectorAll("textarea, [contenteditable='true'], [role='textbox']"),
  ).some(isVisible);
}

function findScrollParent(element: HTMLElement) {
  let current: HTMLElement | null = element.parentElement;
  while (current && current !== document.body) {
    const style = window.getComputedStyle(current);
    const scrollable = /(auto|scroll|overlay)/.test(style.overflowY);
    if (scrollable && current.scrollHeight > current.clientHeight + 4) return current;
    current = current.parentElement;
  }
  return document.scrollingElement instanceof HTMLElement ? document.scrollingElement : null;
}

function scrollToNextVideo(video: HTMLVideoElement) {
  const currentRect = video.getBoundingClientRect();
  const minimumTop = currentRect.top + Math.max(40, currentRect.height * 0.3);
  const candidates = Array.from(trackedVideos)
    .filter((candidate) => candidate !== video && candidate.isConnected)
    .map((candidate) => ({ candidate, rect: candidate.getBoundingClientRect() }))
    .filter(({ rect }) => {
      const horizontalOverlap = Math.max(
        0,
        Math.min(currentRect.right, rect.right) - Math.max(currentRect.left, rect.left),
      );
      return rect.width > 0 && rect.height > 0 && rect.top >= minimumTop &&
        horizontalOverlap >= Math.min(currentRect.width, rect.width) * 0.3;
    })
    .sort((left, right) => left.rect.top - right.rect.top);

  if (candidates[0]) {
    candidates[0].candidate.scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }

  const scrollParent = findScrollParent(video);
  const distance = Math.max(currentRect.height * 0.9, scrollParent?.clientHeight ?? window.innerHeight);
  if (scrollParent) scrollParent.scrollBy({ top: distance, behavior: "smooth" });
  else window.scrollBy({ top: distance, behavior: "smooth" });
}

function scheduleAutoScroll(video: HTMLVideoElement) {
  clearAutoScrollTimer();
  if (!settings.autoScroll || document.hidden || hoveringVideo || hoveringHud) return;
  autoScrollTimer = window.setTimeout(() => {
    autoScrollTimer = null;
    if (
      activeVideo !== video ||
      !video.isConnected ||
      !settings.autoScroll ||
      document.hidden ||
      hoveringVideo ||
      hoveringHud ||
      commentsOrEditorOpen(video)
    ) return;
    scrollToNextVideo(video);
  }, 1000);
}

function handleEnded() {
  if (activeVideo) scheduleAutoScroll(activeVideo);
}

function handleVideoEnter() {
  hoveringVideo = true;
  renderHud();
}

function handleVideoLeave() {
  hoveringVideo = false;
  renderHud();
  if (activeVideo?.ended) scheduleAutoScroll(activeVideo);
}

function handlePointerMove(event: PointerEvent) {
  const modal = activeModalDialog();
  const path = window.location.pathname;
  const allowVideoGridHover = !modal && (path.startsWith("/explore") || path === "/");

  if (allowVideoGridHover) {
    let hit: HTMLVideoElement | null = null;
    for (const video of trackedVideos) {
      if (!video.isConnected) continue;
      const rect = video.getBoundingClientRect();
      if (
        rect.width > 0 &&
        rect.height > 0 &&
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom
      ) {
        hit = video;
        break;
      }
    }
    if (hit !== hoveredVideo) {
      hoveredVideo = hit;
      hoveringVideo = hit !== null;
      selectActiveVideo();
      renderHud();
      return;
    }
  } else if (hoveredVideo !== null) {
    hoveredVideo = null;
    hoveringVideo = false;
    selectActiveVideo();
  }

  if (activeVideo?.isConnected) {
    const rect = activeVideo.getBoundingClientRect();
    const inside =
      rect.width > 0 &&
      rect.height > 0 &&
      event.clientX >= rect.left &&
      event.clientX <= rect.right &&
      event.clientY >= rect.top &&
      event.clientY <= rect.bottom;
    if (inside !== hoveringVideo) {
      hoveringVideo = inside;
      renderHud();
    }
  }

  if (!activeVideo) {
    let imgHit: HTMLImageElement | null = null;
    const searchRoot: ParentNode | null =
      modal ??
      (path.startsWith("/explore") || path === "/" || path.startsWith("/p/") || path.startsWith("/stories/")
        ? document
        : null);
    if (searchRoot) {
      for (const img of searchRoot.querySelectorAll<HTMLImageElement>("img")) {
        if (!img.isConnected) continue;
        const rect = img.getBoundingClientRect();
        const isPfp = Boolean(img.closest("header")) && rect.width >= 60;
        const isPostMedia = rect.width >= 150 && rect.height >= 150;
        if (!isPfp && !isPostMedia) continue;
        if (
          event.clientX >= rect.left &&
          event.clientX <= rect.right &&
          event.clientY >= rect.top &&
          event.clientY <= rect.bottom
        ) {
          imgHit = img;
          break;
        }
      }
    }
    if (imgHit !== hoveredImage) {
      hoveredImage = imgHit;
      selectActiveVideo();
    }
  }
}
function handleHudEnter() {
  hoveringHud = true;
  renderHud();
}

function handleHudLeave() {
  hoveringHud = false;
  renderHud();
  if (activeVideo?.ended) scheduleAutoScroll(activeVideo);
}

function unbindActiveVideo(video: HTMLVideoElement) {
  video.removeEventListener("ended", handleEnded);
  video.removeEventListener("pointerenter", handleVideoEnter);
  video.removeEventListener("pointerleave", handleVideoLeave);
  const controls = originalControls.get(video);
  if (controls !== undefined) video.controls = controls;
}

function setActiveVideo(video: HTMLVideoElement | null) {
  if (activeVideo === video) {
    if (video) schedulePosition();
    return;
  }

  clearAutoScrollTimer();
  if (activeVideo) unbindActiveVideo(activeVideo);
  activeResizeObserver?.disconnect();
  hoveringVideo = false;
  activeVideo = video;
  if (video) hudPopKey += 1;

  if (!video) {
    renderHud();
    return;
  }

  if (!originalControls.has(video)) originalControls.set(video, video.controls);
  video.addEventListener("ended", handleEnded);
  video.addEventListener("pointerenter", handleVideoEnter);
  video.addEventListener("pointerleave", handleVideoLeave);
  activeResizeObserver?.observe(video);
  applyVideoSettings(video);
  renderHud();
}

function videosInNode(node: Node) {
  if (!(node instanceof Element)) return [];
  const videos: HTMLVideoElement[] = [];
  if (node instanceof HTMLVideoElement) videos.push(node);
  videos.push(...node.querySelectorAll<HTMLVideoElement>("video"));
  return videos;
}

function observeVideo(video: HTMLVideoElement) {
  if (trackedVideos.has(video)) return;
  trackedVideos.add(video);
  metrics.set(video, measureVideo(video));
  intersectionObserver?.observe(video);
}

function forgetVideo(video: HTMLVideoElement) {
  if (!trackedVideos.delete(video)) return;
  intersectionObserver?.unobserve(video);
  metrics.delete(video);
  if (activeVideo === video) setActiveVideo(null);
}

function rescanConnectedVideos() {
  for (const video of trackedVideos) {
    if (!video.isConnected) forgetVideo(video);
    else metrics.set(video, measureVideo(video));
  }
  document.querySelectorAll<HTMLVideoElement>("video").forEach(observeVideo);
  selectActiveVideo();
}

function handleMutations(mutations: MutationRecord[]) {
  if (!extensionContextAvailable()) {
    cleanup();
    return;
  }

  let videosChanged = false;
  for (const mutation of mutations) {
    for (const node of mutation.removedNodes) {
      for (const video of videosInNode(node)) {
        forgetVideo(video);
        videosChanged = true;
      }
    }
    for (const node of mutation.addedNodes) {
      for (const video of videosInNode(node)) {
        observeVideo(video);
        videosChanged = true;
      }
    }
  }

  if (videosChanged || activeModalDialog() !== null) selectActiveVideo();
}

function handleKeyDown(event: KeyboardEvent) {
  if (
    !settings.hotkeysEnabled ||
    event.repeat ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    isEditableTarget(event.target)
  ) return;

  const video = usableActiveVideo();
  if (!video) return;
  const key = event.key.toLowerCase();
  let handled = true;

  if (event.shiftKey && key === "s") {
    updateSettings({ autoScroll: !settings.autoScroll });
  } else if (event.shiftKey && key === "p") {
    void togglePictureInPicture(video);
  } else if (event.shiftKey && event.key === "ArrowUp") {
    setVolume(video, settings.defaultVolume + 0.05);
  } else if (event.shiftKey && event.key === "ArrowDown") {
    setVolume(video, settings.defaultVolume - 0.05);
  } else if (!event.shiftKey && key === "w") {
    setVolume(video, settings.defaultVolume + 0.05);
  } else if (!event.shiftKey && key === "s") {
    setVolume(video, settings.defaultVolume - 0.05);
  } else if (event.code === "Space") {
    togglePlayback(video);
  } else if (event.key === "ArrowLeft") {
    seekVideo(video, video.currentTime - 5);
  } else if (event.key === "ArrowRight") {
    seekVideo(video, video.currentTime + 5);
  } else if (event.key === ">") {
    setSpeed(video, settings.defaultSpeed + 0.25);
  } else if (event.key === "<") {
    setSpeed(video, settings.defaultSpeed - 0.25);
  } else {
    handled = false;
  }

  if (handled) {
    event.preventDefault();
    event.stopPropagation();
  }
}

function handlePlaying(event: Event) {
  const video = event.target;
  if (!(video instanceof HTMLVideoElement) || !trackedVideos.has(video)) return;
  metrics.set(video, measureVideo(video));
  selectActiveVideo();
}

function handleViewportChange() {
  if (activeVideo) metrics.set(activeVideo, measureVideo(activeVideo));
  schedulePosition();
}

function handleRouteOrVisibilityChange() {
  if (document.hidden) clearAutoScrollTimer();
  rescanConnectedVideos();
  schedulePosition();
  if (!document.hidden && activeVideo?.ended) scheduleAutoScroll(activeVideo);
}

function cleanup() {
  if (stopped) return;
  stopped = true;
  clearAutoScrollTimer();
  for (const controller of activeDownloadControllers) {
    controller.abort();
  }
  activeDownloadControllers.clear();
  for (const timer of activeResetTimerIds) {
    window.clearTimeout(timer);
  }
  activeResetTimerIds.clear();
  cleanupDownloaderResources();
  if (contextTimer !== null) window.clearInterval(contextTimer);
  if (positionFrame !== null) window.cancelAnimationFrame(positionFrame);
  if (activeVideo) unbindActiveVideo(activeVideo);
  intersectionObserver?.disconnect();
  mutationObserver?.disconnect();
  activeResizeObserver?.disconnect();
  unsubscribeSettings();
  document.removeEventListener("keydown", handleKeyDown, true);
  document.removeEventListener("play", handlePlaying, true);
  document.removeEventListener("pointermove", handlePointerMove, true);
  document.removeEventListener("visibilitychange", handleRouteOrVisibilityChange);
  window.removeEventListener("resize", handleViewportChange);
  window.removeEventListener("scroll", handleViewportChange, true);
  window.removeEventListener("popstate", handleRouteOrVisibilityChange);
  window.removeEventListener("hashchange", handleRouteOrVisibilityChange);
  window.removeEventListener("pageshow", handleRouteOrVisibilityChange);
  window.removeEventListener("pagehide", cleanup);
  hudContainer?.removeEventListener("pointerenter", handleHudEnter);
  hudContainer?.removeEventListener("pointerleave", handleHudLeave);
  reactRoot?.unmount();
  hudContainer?.remove();
  trackedVideos.clear();
  metrics.clear();
  activeVideo = null;
  reactRoot = null;
  hudContainer = null;
  if (window.__instagramReelsControlCleanup__ === cleanup) {
    delete window.__instagramReelsControlCleanup__;
  }
}

async function initialize() {
  window.__instagramReelsControlCleanup__?.();
  document.querySelectorAll<HTMLElement>(`[${HUD_ATTRIBUTE}]`).forEach((element) => element.remove());
  window.__instagramReelsControlCleanup__ = cleanup;

  settings = await readSettings();
  if (stopped || !extensionContextAvailable()) {
    cleanup();
    return;
  }

  intersectionObserver = new IntersectionObserver((entries) => {
    if (!extensionContextAvailable()) {
      cleanup();
      return;
    }
    entries.forEach(updateMetric);
    selectActiveVideo();
  }, { threshold: [0, 0.12, 0.25, 0.5, 0.75, 0.9, 1] });

  mutationObserver = new MutationObserver(handleMutations);
  mutationObserver.observe(document.body, { childList: true, subtree: true });
  activeResizeObserver = new ResizeObserver(schedulePosition);
  document.querySelectorAll<HTMLVideoElement>("video").forEach(observeVideo);

  unsubscribeSettings = subscribeToSettings((nextSettings) => {
    settings = nextSettings;
    if (activeVideo) applyVideoSettings(activeVideo);
    renderHud();
    if (activeVideo?.ended && settings.autoScroll) scheduleAutoScroll(activeVideo);
    if (!settings.autoScroll) clearAutoScrollTimer();
  });

  document.addEventListener("keydown", handleKeyDown, true);
  document.addEventListener("play", handlePlaying, true);
  document.addEventListener("pointermove", handlePointerMove, true);
  document.addEventListener("visibilitychange", handleRouteOrVisibilityChange);
  window.addEventListener("resize", handleViewportChange);
  window.addEventListener("scroll", handleViewportChange, true);
  window.addEventListener("popstate", handleRouteOrVisibilityChange);
  window.addEventListener("hashchange", handleRouteOrVisibilityChange);
  window.addEventListener("pageshow", handleRouteOrVisibilityChange);
  window.addEventListener("pagehide", cleanup, { once: true });

  contextTimer = window.setInterval(() => {
    if (!extensionContextAvailable()) cleanup();
  }, 5000);

  selectActiveVideo();
}

void initialize().catch((error) => {
  warn("Initialization failed.", error);
  cleanup();
});
