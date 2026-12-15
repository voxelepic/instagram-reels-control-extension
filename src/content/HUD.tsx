import React, { useEffect, useRef, useState } from "react";
import type { ExtensionSettings } from "../shared/settings";
import type { ReelDownloadState } from "./downloader";

export type HudActions = {
  seekTo: (seconds: number) => void;
  togglePlay: () => void;
  downloadReel: () => void;
};

type HudProps = {
  video?: HTMLVideoElement | null;
  image?: HTMLImageElement | null;
  settings: ExtensionSettings;
  actions: HudActions;
  downloadState: ReelDownloadState;
  isHovered?: boolean;
};

function finiteDuration(video: HTMLVideoElement) {
  if (Number.isFinite(video.duration) && video.duration > 0) return video.duration;
  if (video.seekable.length > 0) {
    const end = video.seekable.end(video.seekable.length - 1);
    if (Number.isFinite(end) && end > 0) return end;
  }
  return 0;
}

function formatTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.floor(seconds % 60);
  return `${minutes}:${remainder.toString().padStart(2, "0")}`;
}

function downloadLabel(state: ReelDownloadState): string {
  switch (state.status) {
    case "loading":
      return "Downloading Reel...";
    case "success":
      return "Reel downloaded";
    case "error":
      return state.error ? `Download failed: ${state.error}` : "Download failed";
    default:
      return "Download active Reel";
  }
}

function DownloadIcon({ status }: { status: ReelDownloadState["status"] }) {
  if (status === "loading") {
    return (
      <svg
        className="reels-download-icon is-spinning"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        <circle
          cx="8"
          cy="8"
          r="5.5"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeOpacity="0.28"
        />
        <path
          d="M13.5 8a5.5 5.5 0 0 0-5.5-5.5"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (status === "success") {
    return (
      <svg
        className="reels-download-icon"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M3.25 8.5 6.5 11.75 12.75 4.5"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (status === "error") {
    return (
      <svg
        className="reels-download-icon"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.6" />
        <path
          d="M8 4.8v3.9M8 11.2h.01"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  return (
    <svg
      className="reels-download-icon"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M8 2.5v7.5m0 0 3-3m-3 3-3-3M3.25 13h9.5"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export default function HUD({
  video,
  image,
  settings,
  actions,
  downloadState,
  isHovered = false,
}: HudProps) {
  if (!video && image) {
    if (!settings.hudEnabled) return null;
    const label = downloadLabel(downloadState);
    const isDownloading = downloadState.status === "loading";
    const isStory = window.location.pathname.startsWith("/stories/");
    return (
      <div
        className="reels-post-download-wrap"
        data-hovered={isHovered ? "true" : "false"}
        style={isStory ? { bottom: "68px" } : undefined}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          className="reels-download-btn reels-post-download-btn"
          data-download-state={downloadState.status}
          disabled={isDownloading}
          aria-busy={isDownloading}
          aria-label={label}
          title={label}
          onPointerDown={(event) => {
            event.stopPropagation();
          }}
          onDoubleClick={(event) => {
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            actions.downloadReel();
          }}
        >
          <DownloadIcon status={downloadState.status} />
        </button>
      </div>
    );
  }

  if (!video) return null;
  return (
    <VideoHUD
      video={video}
      settings={settings}
      actions={actions}
      downloadState={downloadState}
      isHovered={isHovered}
    />
  );
}

function VideoHUD({
  video,
  settings,
  actions,
  downloadState,
  isHovered,
}: {
  video: HTMLVideoElement;
  settings: ExtensionSettings;
  actions: HudActions;
  downloadState: ReelDownloadState;
  isHovered: boolean;
}) {
  const [currentTime, setCurrentTime] = useState(() => video.currentTime || 0);
  const [duration, setDuration] = useState(() => finiteDuration(video));
  const [isPaused, setIsPaused] = useState(() => video.paused || video.ended);
  const [isSeeking, setIsSeeking] = useState(false);
  const [seekValue, setSeekValue] = useState(() => video.currentTime || 0);
  const seekTrackRef = useRef<HTMLDivElement>(null);
  const scrubCleanupRef = useRef<(() => void) | null>(null);
  const isCompact = video.getBoundingClientRect().width > 0 && video.getBoundingClientRect().width < 360;

  useEffect(() => {
    const syncTime = () => {
      if (!isSeeking) {
        const nextTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
        setCurrentTime(nextTime);
        setSeekValue(nextTime);
      }
    };
    const syncDuration = () => setDuration(finiteDuration(video));
    const syncPlayState = () => setIsPaused(video.paused || video.ended);

    video.addEventListener("timeupdate", syncTime);
    video.addEventListener("durationchange", syncDuration);
    video.addEventListener("loadedmetadata", syncDuration);
    video.addEventListener("play", syncPlayState);
    video.addEventListener("pause", syncPlayState);
    video.addEventListener("ended", syncPlayState);

    return () => {
      video.removeEventListener("timeupdate", syncTime);
      video.removeEventListener("durationchange", syncDuration);
      video.removeEventListener("loadedmetadata", syncDuration);
      video.removeEventListener("play", syncPlayState);
      video.removeEventListener("pause", syncPlayState);
      video.removeEventListener("ended", syncPlayState);
    };
  }, [isSeeking, video]);

  useEffect(() => () => scrubCleanupRef.current?.(), []);

  if (!settings.hudEnabled) return null;

  const seekLimit = duration > 0 ? duration : 1;
  const displayedTime = isSeeking ? seekValue : currentTime;
  const seekProgress = Math.min(100, Math.max(0, (displayedTime / seekLimit) * 100));
  const isStory = window.location.pathname.startsWith("/stories/");
  const bottomOffset = isStory ? 68 : settings.useNativeControls ? 54 : 10;

  const stopNativeEvent = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  };

  const scrubFromClientX = (clientX: number) => {
    const track = seekTrackRef.current;
    if (!track || duration <= 0) return;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const nextValue = ratio * duration;
    setSeekValue(nextValue);
    setCurrentTime(nextValue);
    actions.seekTo(nextValue);
  };

  const startScrubbing = (event: React.PointerEvent<HTMLDivElement>) => {
    if (duration <= 0) return;
    stopNativeEvent(event.nativeEvent);
    setIsSeeking(true);
    scrubFromClientX(event.clientX);

    const handleMove = (moveEvent: PointerEvent) => {
      stopNativeEvent(moveEvent);
      scrubFromClientX(moveEvent.clientX);
    };
    const stopScrubbing = (upEvent: PointerEvent) => {
      stopNativeEvent(upEvent);
      setIsSeeking(false);
      cleanup();
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", handleMove, true);
      window.removeEventListener("pointerup", stopScrubbing, true);
      window.removeEventListener("pointercancel", stopScrubbing, true);
      scrubCleanupRef.current = null;
    };

    scrubCleanupRef.current?.();
    scrubCleanupRef.current = cleanup;
    window.addEventListener("pointermove", handleMove, true);
    window.addEventListener("pointerup", stopScrubbing, true);
    window.addEventListener("pointercancel", stopScrubbing, true);
  };

  const label = downloadLabel(downloadState);
  const isDownloading = downloadState.status === "loading";

  return (
    <div
      className={`reels-control-panel ${isCompact ? "is-compact" : ""}`}
      data-hovered={isHovered ? "true" : "false"}
      style={{ bottom: `${bottomOffset}px` }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="reels-seek-row">
        {isCompact && (
          <button
            type="button"
            className="reels-play-btn"
            aria-label={isPaused ? "Play video" : "Pause video"}
            title={isPaused ? "Play" : "Pause"}
            onPointerDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              actions.togglePlay();
            }}
          >
            {isPaused ? (
              <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <path d="M4.5 3.25v9.5l8-4.75-8-4.75z" />
              </svg>
            ) : (
              <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <path d="M4.25 3.25h2.5v9.5h-2.5v-9.5zm5 0h2.5v9.5h-2.5v-9.5z" />
              </svg>
            )}
          </button>
        )}
        <span className="reels-time text-right">{formatTime(displayedTime)}</span>
        <div
          ref={seekTrackRef}
          className={`reels-seek-track ${duration <= 0 ? "is-disabled" : ""}`}
          role="slider"
          aria-label="Reel playback position"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(displayedTime)}
          onPointerDown={startScrubbing}
        >
          <div className="reels-seek-fill" style={{ width: `${seekProgress}%` }} />
          <div className="reels-seek-thumb" style={{ left: `${seekProgress}%` }} />
        </div>
        <span className="reels-time">{formatTime(duration)}</span>
        <button
          type="button"
          className="reels-download-btn"
          data-download-state={downloadState.status}
          disabled={isDownloading}
          aria-busy={isDownloading}
          aria-label={label}
          title={label}
          onPointerDown={(event) => {
            event.stopPropagation();
          }}
          onDoubleClick={(event) => {
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            actions.downloadReel();
          }}
        >
          <DownloadIcon status={downloadState.status} />
        </button>
      </div>
    </div>
  );
}
