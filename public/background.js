// Background script for Instagram Reels Control Extension
// Initializes settings defaults, refreshes already-open Instagram tabs,
// and executes strictly validated Reel media downloads.

const ALLOWED_MEDIA_HOST_SUFFIXES = ['cdninstagram.com', 'fbcdn.net', 'instagram.com'];
const ALLOWED_PAGE_HOST_SUFFIXES = ['instagram.com'];
const WINDOWS_RESERVED_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9'
]);

function isIpLiteralHostname(hostname) {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return true;
  if (hostname.includes(':') || (hostname.startsWith('[') && hostname.endsWith(']'))) return true;
  return false;
}

function matchesAllowedDomain(hostname, suffixes) {
  const normalized = String(hostname || '').toLowerCase().replace(/\.+$/, '');
  if (!normalized || isIpLiteralHostname(normalized)) return false;
  return suffixes.some((suffix) => normalized === suffix || normalized.endsWith(`.${suffix}`));
}

function isAllowedInstagramPageUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 4096) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    return matchesAllowedDomain(parsed.hostname, ALLOWED_PAGE_HOST_SUFFIXES);
  } catch {
    return false;
  }
}

function isAllowedInstagramMediaUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 4096) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    return matchesAllowedDomain(parsed.hostname, ALLOWED_MEDIA_HOST_SUFFIXES);
  } catch {
    return false;
  }
}

function sanitizeReelFilename(rawFilename) {
  const normalized = typeof rawFilename === 'string' ? rawFilename.replace(/\\+/g, '/') : '';
  const segments = normalized
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.' && s !== '..');
  const baseInput = segments.pop() || '';
  const extMatch = baseInput.match(/\.(mp4|jpg|jpeg|png|webp)$/i);
  const ext = extMatch ? extMatch[1].toLowerCase().replace('jpeg', 'jpg') : 'mp4';
  const withoutExt = baseInput.replace(/\.(mp4|jpg|jpeg|png|webp)$/i, '');
  const cleaned = withoutExt
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"/\\|?*]+/g, '_')
    .replace(/\.+/g, '.')
    .replace(/^[\s._-]+|[\s._-]+$/g, '')
    .slice(0, 96);
  const safeStem = !cleaned || WINDOWS_RESERVED_NAMES.has(cleaned.toLowerCase())
    ? 'instagram_reel'
    : cleaned;
  const safeDirs = segments
    .slice(0, 5)
    .map((dir) =>
      dir
        .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '')
        .replace(/^\.+|\.+$/g, '')
        .slice(0, 40),
    )
    .filter((dir) => dir.length > 0 && !WINDOWS_RESERVED_NAMES.has(dir.toLowerCase()));
  return safeDirs.length > 0 ? `${safeDirs.join('/')}/${safeStem}.${ext}` : `${safeStem}.${ext}`;
}

function reportRuntimeError(context) {
  if (!chrome.runtime.lastError) return false;
  console.error(`Instagram Reels Control ${context}:`, chrome.runtime.lastError.message);
  return true;
}

function injectIntoOpenInstagramTabs() {
  chrome.tabs.query({ url: ['https://*.instagram.com/*'] }, (tabs) => {
    if (reportRuntimeError('could not find open Instagram tabs')) return;

    for (const tab of tabs) {
      if (tab.id === undefined) continue;
      chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['page-bridge.js'],
        world: 'MAIN'
      }, () => {
        reportRuntimeError(`could not refresh page bridge in tab ${tab.id}`);
      });
      chrome.scripting.insertCSS({
        target: { tabId: tab.id },
        files: ['content.css']
      }, () => {
        if (reportRuntimeError(`could not refresh styles in tab ${tab.id}`)) return;
        chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['content.js']
        }, () => {
          reportRuntimeError(`could not refresh controls in tab ${tab.id}`);
        });
      });
    }
  });
}

function startValidatedDownload(url, filename, sendResponse) {
  if (!chrome.downloads?.download) {
    sendResponse({ ok: false, error: 'Downloads API unavailable' });
    return;
  }

  chrome.downloads.download({
    url,
    filename,
    saveAs: false,
    conflictAction: 'uniquify'
  }, (downloadId) => {
    if (chrome.runtime.lastError || downloadId === undefined) {
      sendResponse({
        ok: false,
        error: chrome.runtime.lastError?.message || 'Failed to start download'
      });
      return;
    }

    let settled = false;
    let timer = null;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(onChanged);
      sendResponse(payload);
    };

    const onChanged = (delta) => {
      if (delta.id !== downloadId || !delta.state?.current) return;
      if (delta.state.current === 'complete') {
        finish({ ok: true, downloadId });
      } else if (delta.state.current === 'interrupted') {
        const errorCode = delta.error?.current || 'INTERRUPTED';
        finish({
          ok: false,
          canceled: errorCode === 'USER_CANCELED',
          error: `Download interrupted (${errorCode})`
        });
      }
    };

    chrome.downloads.onChanged.addListener(onChanged);

    // Inspect download state after 30s so large files still in progress succeed
    // without hanging the message channel.
    timer = setTimeout(() => {
      chrome.downloads.search({ id: downloadId }, (items) => {
        if (chrome.runtime.lastError || !items?.length) {
          finish({ ok: false, error: 'Download status unknown' });
          return;
        }
        const item = items[0];
        if (item.state === 'complete' || item.state === 'in_progress') {
          finish({ ok: true, downloadId });
        } else {
          finish({
            ok: false,
            canceled: item.error === 'USER_CANCELED',
            error: `Download failed (${item.error || item.state})`
          });
        }
      });
    }, 30_000);
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object' || message.type !== 'download-reel') {
    return false;
  }

  if (sender.id !== chrome.runtime.id || sender.tab?.id === undefined) {
    sendResponse({ ok: false, error: 'Unauthorized download sender' });
    return false;
  }

  const senderUrl = sender.url || sender.tab?.url || '';
  if (!isAllowedInstagramPageUrl(senderUrl)) {
    sendResponse({ ok: false, error: 'Invalid sender origin' });
    return false;
  }

  if (typeof message.url !== 'string' || !isAllowedInstagramMediaUrl(message.url)) {
    sendResponse({ ok: false, error: 'Blocked media URL' });
    return false;
  }

  const safeFilename = sanitizeReelFilename(message.filename);
  startValidatedDownload(message.url, safeFilename, sendResponse);
  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get([
    'autoScroll',
    'hudEnabled',
    'hotkeysEnabled',
    'defaultSpeed',
    'defaultVolume',
    'isMuted',
    'useNativeControls'
  ], (result) => {
    if (reportRuntimeError('could not read settings')) return;
    const defaults = {
      autoScroll: true,
      hudEnabled: true,
      hotkeysEnabled: true,
      defaultSpeed: 1.0,
      defaultVolume: 0.8,
      isMuted: false,
      useNativeControls: false
    };

    const updates = {};
    for (const key in defaults) {
      if (result[key] === undefined) {
        updates[key] = defaults[key];
      }
    }

    if (Object.keys(updates).length > 0) {
      chrome.storage.local.set(updates, () => {
        if (reportRuntimeError('could not initialize settings')) return;
        console.log('Instagram Reels Control settings initialized:', updates);
      });
    }
  });
});

// The worker starts after install, update, or a developer-mode Reload. Static
// content scripts are not retroactively added to already-open tabs, so refresh
// those tabs once per worker startup. The content controller is idempotent.
injectIntoOpenInstagramTabs();
