"use client";
import { useState, useEffect } from "react";
import { Switch } from "@/components/ui/switch";
import { Slider } from "@/components/ui/slider";
import {
  DEFAULT_SETTINGS,
  type DownloadQuality,
  type ExtensionSettings,
} from "@/shared/settings";
import {
  readSettings,
  subscribeToSettings,
  writeSettings,
} from "@/shared/storage";

export default function Popup() {
  const [settings, setSettings] = useState<ExtensionSettings>({ ...DEFAULT_SETTINGS });
  const [storageError, setStorageError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let mounted = true;
    void readSettings().then((savedSettings) => {
      if (mounted) {
        setSettings(savedSettings);
        setReady(true);
      }
    });
    const unsubscribe = subscribeToSettings((savedSettings) => {
      if (mounted) setSettings(savedSettings);
    });
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  const setLocalSetting = <Key extends keyof ExtensionSettings>(
    key: Key,
    value: ExtensionSettings[Key],
  ) => {
    setSettings((previous) => ({ ...previous, [key]: value }));
  };

  const saveSetting = <Key extends keyof ExtensionSettings>(
    key: Key,
    value: ExtensionSettings[Key],
  ) => {
    setLocalSetting(key, value);
    setStorageError(null);
    void writeSettings({ [key]: value }).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      setStorageError(message);
      console.error("[Reels Control] Could not save popup setting:", error);
    });
  };

  return (
    <div className="w-[320px] min-h-[400px] p-4 bg-zinc-950 text-zinc-50 flex flex-col gap-4 font-sans">
      <header className="flex justify-between items-center border-b border-zinc-800 pb-3">
        <div className="flex items-center gap-2.5">
          {/* A plain img keeps the popup independent of Next's image runtime. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="icons/icon48.png" alt="Reels Control" className="w-8 h-8 drop-shadow-sm object-contain" />
          <h1 className="text-lg font-bold tracking-tight">Reels<span className="text-pink-500">Control</span></h1>
        </div>
      </header>
      
      <section className="bg-zinc-900/50 border border-zinc-800 rounded-xl p-3 flex flex-col gap-3">
        <h2 className="text-[10px] font-bold text-pink-500 uppercase tracking-widest mb-1">Features</h2>
        
        <div className="flex justify-between items-center">
          <div>
            <div className="text-sm font-semibold">Auto-Scroll</div>
            <div className="text-[10px] text-zinc-400">Play next automatically</div>
          </div>
          <Switch disabled={!ready} checked={settings.autoScroll} onCheckedChange={(value) => saveSetting("autoScroll", value)} />
        </div>

        <div className="flex justify-between items-center">
          <div>
            <div className="text-sm font-semibold">HUD Controls</div>
            <div className="text-[10px] text-zinc-400">Show video panel</div>
          </div>
          <Switch disabled={!ready} checked={settings.hudEnabled} onCheckedChange={(value) => saveSetting("hudEnabled", value)} />
        </div>

        <div className="flex justify-between items-center">
          <div>
            <div className="text-sm font-semibold">Hotkeys</div>
            <div className="text-[10px] text-zinc-400">Enable keyboard shortcuts</div>
          </div>
          <Switch disabled={!ready} checked={settings.hotkeysEnabled} onCheckedChange={(value) => saveSetting("hotkeysEnabled", value)} />
        </div>

        <div className="flex justify-between items-center">
          <div>
            <div className="text-sm font-semibold">Native Controls</div>
            <div className="text-[10px] text-zinc-400">Use default player</div>
          </div>
          <Switch disabled={!ready} checked={settings.useNativeControls} onCheckedChange={(value) => saveSetting("useNativeControls", value)} />
        </div>
      </section>

      <section className="bg-zinc-900/50 border border-zinc-800 rounded-xl p-3 flex flex-col gap-5">
        <h2 className="text-[10px] font-bold text-pink-500 uppercase tracking-widest mb-1">Defaults</h2>
        
        <div className="flex flex-col gap-2">
          <div className="flex justify-between items-center text-sm font-semibold">
            <span>Playback Speed</span>
            <span className="text-pink-500">{settings.defaultSpeed.toFixed(2)}x</span>
          </div>
          <Slider 
            value={[settings.defaultSpeed]} 
            min={0.5} max={2.0} step={0.25} 
            disabled={!ready}
            onValueChange={(value) => setLocalSetting("defaultSpeed", value[0] ?? settings.defaultSpeed)}
            onValueCommit={(value) => saveSetting("defaultSpeed", value[0] ?? settings.defaultSpeed)}
          />
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex justify-between items-center text-sm font-semibold">
            <span>Volume</span>
            <span className="text-pink-500">{Math.round(settings.defaultVolume * 100)}%</span>
          </div>
          <Slider 
            value={[settings.defaultVolume * 100]} 
            min={0} max={100} step={5} 
            disabled={!ready}
            onValueChange={(value) => setLocalSetting("defaultVolume", (value[0] ?? settings.defaultVolume * 100) / 100)}
            onValueCommit={(value) => saveSetting("defaultVolume", (value[0] ?? settings.defaultVolume * 100) / 100)}
          />
        </div>
      </section>
      {storageError && (
        <p className="text-[10px] text-red-400" role="status">
          Settings could not be saved. Reload the extension popup and try again.
        </p>
      )}

      <section className="bg-zinc-900/50 border border-zinc-800 rounded-xl p-3 flex flex-col gap-3">
        <h2 className="text-[10px] font-bold text-pink-500 uppercase tracking-widest mb-1">Downloads</h2>

        <div className="flex flex-col gap-1.5">
          <div className="text-sm font-semibold">Video Quality</div>
          <div className="grid grid-cols-3 gap-1.5">
            {([
              ["highest", "Best"],
              ["balanced", "720p"],
              ["compact", "Compact"],
            ] as Array<[DownloadQuality, string]>).map(([value, label]) => {
              const active = settings.downloadQuality === value;
              return (
                <button
                  key={value}
                  type="button"
                  disabled={!ready}
                  onClick={() => saveSetting("downloadQuality", value)}
                  className={`rounded-lg border px-2 py-1 text-xs font-semibold transition-colors ${
                    active
                      ? "border-pink-500 bg-pink-500/20 text-pink-300"
                      : "border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex justify-between items-center">
            <label htmlFor="download-path-input" className="text-sm font-semibold">Download Subfolder</label>
            <span className="text-[10px] text-zinc-500">Inside Downloads</span>
          </div>
          <input
            id="download-path-input"
            type="text"
            disabled={!ready}
            value={settings.downloadPath}
            placeholder="Instagram (leave empty for root)"
            onChange={(e) => setLocalSetting("downloadPath", e.target.value)}
            onBlur={(e) => saveSetting("downloadPath", e.target.value)}
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950/80 px-2.5 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-pink-500 focus:outline-none"
          />
        </div>

        <div className="flex justify-between items-center">
          <div>
            <div className="text-sm font-semibold">Separate Folders</div>
            <div className="text-[10px] text-zinc-400">Split reels/, posts/, stories/, pfp/</div>
          </div>
          <Switch
            disabled={!ready}
            checked={settings.separateByType}
            onCheckedChange={(value) => saveSetting("separateByType", value)}
          />
        </div>
      </section>
    </div>
  );
}
