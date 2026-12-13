// Spotify Lyrics Translator - Content Script (Version 1.4.2)

(() => {
  'use strict';

  // Default configuration
  let settings = {
    enabled: true,
    targetLang: 'zh-CN',
    displayMode: 'bilingual',        // 'bilingual' | 'translation-only'
    displayLayout: 'sub',            // 'sub' (上下分行) | 'inline' (同行显示)
    autoScrollSync: true,            // 智能居中滚动同步
    showJapanesePronunciation: true, // 开启日语假名注音
    pronunciationType: 'hiragana',   // 'hiragana' (平假名) | 'romaji' (罗马音)
    fontSize: 75,
    opacity: 85,
    showFloatingButton: true,
    foliaMode: true,                 // ✨ Apple Music / Folia 流光舞台视觉重构
    lyricSource: 'auto'              // 'auto' (网易云->QQ->LRCLIB) | 'netease' | 'qq' | 'lrclib'
  };

  // In-memory cache for ultra-fast, 0ms synchronous retrieval during scrolling
  const sessionCache = new Map();
  const pendingBatch = new Set();
  const inFlightTranslations = new Map();
  const translationRetryCounts = new Map();
  let translationGeneration = 0;
  let batchSequence = 0;
  let batchTimer = null;
  let isProcessing = false;
  let currentTrackId = '';
  let currentCoverUrl = '';
  let lastValidCoverUrl = '';
  let floatingButtonEl = null;

  // Stage element references
  let backdropEl = null;
  let coverCardEl = null;
  let virtualStageEl = null;

  // External synced lyrics state
  let currentLrcData = null;           // { syncedLyrics, plainLyrics, transLyrics, parsedLines, isSynced, instrumental }
  let lrcTransMap = new Map();         // cleanOriginalLine -> human-translated Chinese line (from NetEase/QQ tlyric)
  let isLrcStageActive = false;        // whether external virtual stage is actively shown
  let shouldAutoResumeVirtualStage = false; // preserve lyrics-view intent across track switches
  let userDismissedVirtualStage = false;    // respect explicit close until next track or manual reopen
  let lrcToSpotifyMapping = null;      // mapping from LRC index to Spotify DOM lines for unsynced songs
  let lastLrcActiveIndex = -1;
  let isFetchingLrc = false;
  let lrcRequestSeq = 0;
  let activeLrcRequestKey = '';

  // Scroll sync & detection states
  let lastActiveLineEl = null;
  let isUserScrolling = false;
  let isProgrammaticScrolling = false;
  let programmaticScrollTimer = null;
  let userScrollTimer = null;
  let scrollThrottleTimer = null;
  let pendingTrackReset = false;
  let trackResetTimers = [];
  let lastTrackChangeTime = 0;
  let lastLyricsActionTime = 0;
  let visualSyncScheduled = false;
  let visualSyncNeedsProcess = false;
  let activeSyncScheduled = false;
  let activeSyncForceScroll = false;
  let cachedUnsyncedState = null;
  let cachedUnsyncedAt = 0;
  let lastKnownHref = window.location.href;

  // Initialize
  init();

  async function init() {
    try {
      const stored = await chrome.storage.local.get('settings');
      if (stored && stored.settings) {
        settings = { ...settings, ...stored.settings };
      }
    } catch (e) {
      console.warn('[SLT] Could not read settings:', e);
    }

    applyDisplaySettings();
    startObserver();
    setupUserScrollListeners();
    setupStorageListener();
    setupNavigationListeners();
    setupViewportListeners();
    setupPlaybackListeners();
    updateTrackInfo();
    updateVisualStage();
    scheduleVisualSync({ process: true });
  }

  /**
   * Listen for setting updates from popup
   */
  function setupStorageListener() {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.settings) {
        const oldLang = settings.targetLang;
        const oldSource = settings.lyricSource;
        settings = { ...settings, ...changes.settings.newValue };
        
        applyDisplaySettings();
        updateVisualStage();

        // If target language changed, invalidate in-flight translation responses.
        if (oldLang !== settings.targetLang) {
          sessionCache.clear();
          invalidateTranslationQueue();
        }

        if (!settings.enabled) {
          invalidateTranslationQueue();
        }

        // If preferred lyric source changed externally (not already triggered via forceSearchLyrics), re-fetch.
        if (oldSource !== settings.lyricSource) {
          invalidateLyricsRequests();
          currentLrcData = null;
          lrcTransMap.clear();
          lrcToSpotifyMapping = null;
          const currentTitle = getCurrentTrackTitle();
          const currentArtist = getCurrentTrackArtist();
          const currentDur = getSpotifyDurationSec();
          if (currentTitle && currentArtist) {
            fetchLrcLyricsForTrack(currentTitle, currentArtist, currentDur);
          }
        }

        // Re-process all lines
        scheduleBatchProcess();
        updateFloatingButtonUI();

        if (settings.autoScrollSync) {
          syncActiveLineScroll(true);
        }
      }
    });
  }

  /**
   * Listen to user manual scroll events and lyrics viewport scroll
   */
  function setupUserScrollListeners() {
    const markUserScrolling = () => {
      if (isProgrammaticScrolling) return;
      isUserScrolling = true;
      if (userScrollTimer) clearTimeout(userScrollTimer);
      userScrollTimer = setTimeout(() => {
        isUserScrolling = false;
        if (settings.enabled && settings.autoScrollSync) {
          syncActiveLineScroll(false);
        }
      }, 1800);
    };

    window.addEventListener('wheel', markUserScrolling, { passive: true });
    window.addEventListener('touchmove', markUserScrolling, { passive: true });
    window.addEventListener('keydown', (e) => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Space'].includes(e.code)) {
        markUserScrolling();
      }
    }, { passive: true });

    // Coalesce scroll-driven active-line checks into one animation frame.
    window.addEventListener('scroll', () => {
      if (isProgrammaticScrolling) return;
      scheduleActiveSync();
    }, { passive: true, capture: true });
  }

  /**
   * Listen for single-page application navigation using Navigation API + popstate
   * (content scripts run in an isolated world so monkey-patching history.pushState cannot see page navigations)
   */
  function setupNavigationListeners() {
    const onRouteChange = () => {
      cachedUnsyncedState = null;
      lastKnownHref = window.location.href;
      updateTrackInfo();
      updateVisualStage();
    };

    window.addEventListener('popstate', onRouteChange);
    if (window.navigation && typeof window.navigation.addEventListener === 'function') {
      window.navigation.addEventListener('navigatesuccess', onRouteChange);
    }

    // Instant click listener on lyrics button & nav icons to switch visual stage without waiting for slow observer
    document.addEventListener('click', (e) => {
      const target = e.target;
      if (!target || typeof target.closest !== 'function') return;
      const isLyricsBtn = target.closest(
        '[data-testid="lyrics-button"], button[aria-label*="Lyrics" i], button[aria-label*="歌词" i], button[aria-label*="歌詞" i]'
      );
      if (isLyricsBtn) {
        // If Spotify natively has no lyrics OR has unsynced lyrics, and Folia matched external lyrics, toggle virtual stage!
        if (canUseVirtualStage()) {
          e.preventDefault();
          e.stopPropagation();
          isLrcStageActive = !isLrcStageActive;
          shouldAutoResumeVirtualStage = isLrcStageActive;
          userDismissedVirtualStage = !isLrcStageActive;
          updateLyricsButtonLrcState();
          updateVisualStage();
          if (isLrcStageActive) {
            scheduleBatchProcess();
          }
          return;
        }

        lastLyricsActionTime = Date.now();
        cachedUnsyncedState = null;
        setTimeout(() => {
          updateVisualStage();
          updateTrackInfo();
        }, 25);
        setTimeout(() => {
          updateVisualStage();
          updateTrackInfo();
        }, 120);
      }

      // If user clicked directly on a lyric line, instantly highlight and scroll it
      const lyricLine = target.closest(
        '.slt-lyric-line, [data-testid="lyrics-line"], [data-testid="fullscreen-lyric"], .lyrics-lyricsContent-lyric'
      );
      if (lyricLine && !target.closest('#slt-floating-toggle')) {
        lastActiveLineEl = lyricLine;
        syncActiveLineAttribute(lyricLine);
        if (settings.autoScrollSync) {
          syncActiveLineScroll(true, lyricLine);
        }
      }
    }, true);

    // Escape key listener: exits virtual lyrics stage if currently active
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isLrcStageActive) {
        isLrcStageActive = false;
        shouldAutoResumeVirtualStage = false;
        userDismissedVirtualStage = true;
        updateLyricsButtonLrcState();
        updateVisualStage();
      }
    });
  }

  /**
   * Setup viewport listeners to maintain exact vertical centering across window resize,
   * layout shifts, and Spotify bottom playback bar show/hide transitions.
   */
  function setupViewportListeners() {
    window.addEventListener('resize', () => {
      if (isLyricsViewActive() && settings.enabled && settings.autoScrollSync && !isUserScrolling) {
        syncActiveLineScroll(true);
      }
    }, { passive: true });

    bindBottomBarEvents();
  }

  /**
   * Bind bottom playback bar transition handlers without polling for the node forever.
   */
  function bindBottomBarEvents() {
    const bottomBar = document.querySelector(
      '[data-testid="now-playing-bar"], .Root__now-playing-bar, footer, [class*="nowPlayingBar"]'
    );
    if (!bottomBar || bottomBar.dataset.sltObserved) return;

    bottomBar.dataset.sltObserved = 'true';
    const onBarStateChanged = () => {
      if (isLyricsViewActive() && settings.enabled && settings.autoScrollSync && !isUserScrolling) {
        syncActiveLineScroll(false);
      }
    };
    bottomBar.addEventListener('transitionend', onBarStateChanged, { passive: true });
    bottomBar.addEventListener('animationend', onBarStateChanged, { passive: true });
  }

  let playbackTickerTimer = null;

  /**
   * Continuous high-precision playback ticker:
   * Keeps unsynced/external synced lyrics in real-time lockstep without 15-second lag
   */
  function startPlaybackTicker() {
    if (playbackTickerTimer) return;
    playbackTickerTimer = setInterval(() => {
      if (document.hidden) return;
      if (!settings.enabled || !settings.autoScrollSync) return;
      if (!isLyricsViewActive()) return;
      if (isUserScrolling || isProgrammaticScrolling) return;
      if (!isSpotifyPlaying()) return;

      scheduleActiveSync();
    }, 200);
  }

  function stopPlaybackTicker() {
    if (playbackTickerTimer) {
      clearInterval(playbackTickerTimer);
      playbackTickerTimer = null;
    }
  }

  function setupPlaybackListeners() {
    const syncPlayback = () => scheduleActiveSync();
    document.addEventListener('timeupdate', syncPlayback, { capture: true, passive: true });
    document.addEventListener('seeked', () => scheduleActiveSync({ forceScroll: true }), { capture: true, passive: true });
    document.addEventListener('loadedmetadata', () => scheduleVisualSync({ process: true }), { capture: true, passive: true });
    document.addEventListener('durationchange', () => scheduleVisualSync({ process: true }), { capture: true, passive: true });
    document.addEventListener('play', () => startPlaybackTicker(), { capture: true, passive: true });
    document.addEventListener('pause', () => stopPlaybackTicker(), { capture: true, passive: true });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        startPlaybackTicker();
        scheduleVisualSync({ process: true });
      } else {
        stopPlaybackTicker();
      }
    });

    startPlaybackTicker();
  }

  /**
   * Apply CSS variables and display modes to document
   */
  function applyDisplaySettings() {
    const root = document.documentElement;
    root.style.setProperty('--slt-font-size-ratio', `${(settings.fontSize || 75) / 100 * 0.9}em`);
    root.style.setProperty('--slt-opacity', `${(settings.opacity || 85) / 100}`);

    if (settings.displayMode === 'translation-only') {
      document.body.classList.add('slt-mode-translation-only');
    } else {
      document.body.classList.remove('slt-mode-translation-only');
    }

    if (settings.displayLayout === 'inline' && settings.displayMode !== 'translation-only') {
      document.body.classList.add('slt-layout-inline');
    } else {
      document.body.classList.remove('slt-layout-inline');
    }
  }

  /**
   * Helper: check if element belongs to our extension's UI
   */
  function isExtensionElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el.id && el.id.startsWith('slt-')) return true;
    if (el.classList) {
      for (const c of el.classList) {
        if (typeof c === 'string' && c.startsWith('slt-')) return true;
      }
    }
    return !!el.closest('#slt-folia-stage-backdrop, #slt-apple-cover-card, #slt-floating-toggle');
  }

  const UNSYNCED_PHRASES = [
    '這些歌詞尚未與歌曲同步',
    '这些歌词尚未与歌曲同步',
    '這些歌詞尚未與這首歌同步',
    '这些歌词尚未与这首歌同步',
    '尚未與歌曲同步',
    '尚未与歌曲同步',
    '尚未與這首歌同步',
    '尚未与这首歌同步',
    '歌詞尚未同步',
    '歌词尚未同步',
    'この歌詞はまだ曲と同期されていません',
    'まだ曲と同期されていません',
    '同期されていません',
    "These lyrics aren't synced with the song yet",
    "aren't synced with the song yet",
    "lyrics aren't synced",
    'not synced with the song',
    'La letra aún no está sincronizada',
    'Songtexte sind noch nicht mit dem Song synchronisiert',
    'Paroles non synchronisées'
  ];

  const NO_LYRICS_PHRASES = [
    "we don't have the lyrics",
    'no lyrics available',
    '没有这首歌的歌词',
    '沒有這首歌的歌詞',
    '还没有这首歌的歌词',
    '還沒有這首歌的歌詞',
    '尚未提供這首歌的歌詞',
    '尚未提供这首歌的歌词',
    '目前沒有這首歌的歌詞',
    '目前没有这首歌的歌词',
    '暫無歌詞',
    '暂无歌词',
    '純音樂',
    '纯音乐',
    '請欣賞',
    '请欣赏',
    '歌詞はまだありません',
    'まだ歌詞がありません',
    'この曲の歌詞はまだありません',
    '가사가 없습니다',
    'No disponemos de la letra',
    'Keine Songtexte verfügbar',
    'Pas de paroles disponibles'
  ];

  function isNoLyricsText(text) {
    if (!text) return false;
    const lower = text.toLowerCase();
    return NO_LYRICS_PHRASES.some(phrase => lower.includes(phrase.toLowerCase()));
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.offsetParent === null) {
      const style = window.getComputedStyle(el);
      if (style.position !== 'fixed' || style.display === 'none' || style.visibility === 'hidden') {
        return false;
      }
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  /**
   * Whether external lyrics data actually contains real singable lyrics (not instrumental / placeholder).
   */
  function hasRealExternalLyrics() {
    if (!currentLrcData || currentLrcData.instrumental) return false;
    const lines = currentLrcData.parsedLines && currentLrcData.parsedLines.length > 0
      ? currentLrcData.parsedLines.map(item => (item.text || '').trim())
      : (currentLrcData.plainLyrics || '').split(/\r?\n/).map(t => t.trim());

    const meaningful = lines.filter(t => t.length > 0 && !isLrcCreditLine(t) && !isNoLyricsText(t));
    return meaningful.length >= 2 || (meaningful.length === 1 && meaningful[0].length >= 4);
  }

  /**
   * Whether the external virtual lyrics stage is eligible to take over:
   * true when real external lyrics exist AND Spotify either has no native lyrics or only unsynced lyrics.
   */
  function canUseVirtualStage() {
    if (!hasRealExternalLyrics()) {
      return false;
    }
    return !hasNativeSpotifyLyrics() || isUnsyncedLyrics();
  }

  const SIDEBAR_EXCLUDE_SELECTOR = 'aside, .Root__right-sidebar, [data-testid="right-sidebar"], [data-testid="now-playing-view"], [data-testid="NPV_Panel_OpenDiv"]';

  /**
   * Check if Spotify natively has visible, non-empty lyrics in the MAIN / FULLSCREEN view
   * (strictly excludes the right sidebar's mini lyrics preview card).
   */
  function hasNativeSpotifyLyrics() {
    const rawLines = document.querySelectorAll(
      '[data-testid="fullscreen-lyric"], [data-testid="lyrics-line"], .lyrics-lyricsContent-lyric, [class*="LyricsLine"], [class*="lyricsLine"]'
    );
    let visibleCount = 0;
    for (const el of rawLines) {
      if (el.closest('#slt-virtual-lyrics-stage') || el.closest(SIDEBAR_EXCLUDE_SELECTOR)) continue;
      if (el.classList.contains('slt-translation') || el.classList.contains('slt-pronunciation')) continue;
      if (!isElementVisible(el)) continue;
      const text = extractCleanText(el);
      if (!text || isNoLyricsText(text) || UNSYNCED_PHRASES.some(p => text.includes(p))) continue;
      visibleCount++;
      if (visibleCount >= 1) return true;
    }
    return false;
  }

  /**
   * Determine if the currently playing track actually has visible lyrics available.
   * Prevents displaying the Apple Music album cover card on instrumental tracks
   * or songs without lyrics (eliminates overlapping duplicate album covers).
   */
  function hasSongLyrics() {
    // 0. External Virtual Stage check: only if active AND contains real non-instrumental lyrics
    if (isLrcStageActive && hasRealExternalLyrics()) {
      return true;
    }

    // 1. Direct negative check: Spotify native "Lyrics Unavailable" empty state
    const emptyStateSelectors = [
      '[data-testid="lyrics-unavailable"]',
      '[data-testid="lyrics-empty-state"]',
      '[data-testid="lyrics-error"]',
      '[class*="LyricsUnavailable"]',
      '[class*="lyricsUnavailable"]',
      '[class*="LyricsError"]',
      '[class*="lyricsError"]'
    ];
    if (document.querySelector(emptyStateSelectors.join(', '))) {
      return false;
    }

    // 2. Direct positive check: Real visible native lyric lines exist in DOM
    const lines = getLyricLineElements();
    if (lines && lines.length > 0) {
      return true;
    }

    // Definitively no visible lyrics for this track
    return false;
  }

  /**
   * Determine if the user is currently in the lyrics view in Spotify Web
   */
  function isLyricsViewActive() {
    // 0. External virtual stage (valid when real external lyrics exist and Spotify has no lyrics or only unsynced lyrics)
    if (isLrcStageActive && canUseVirtualStage()) {
      return true;
    }

    // 1. Must actually have visible lyrics for this track (prevents duplicate cover on instrumental songs!)
    if (!hasSongLyrics()) {
      return false;
    }

    // 2. Direct check: Spotify Fullscreen lyrics exist and are visible in DOM outside virtual stage & right sidebar
    const fullscreenLyric = document.querySelector('[data-testid="fullscreen-lyric"]');
    if (fullscreenLyric && !fullscreenLyric.closest('#slt-virtual-lyrics-stage') && !fullscreenLyric.closest(SIDEBAR_EXCLUDE_SELECTOR) && isElementVisible(fullscreenLyric)) {
      return true;
    }

    // 3. Dedicated URL route check (already gated by hasSongLyrics() above)
    if (window.location.pathname.endsWith('/lyrics') || window.location.pathname.includes('/lyrics')) {
      return true;
    }

    // 4. Lyrics button authority check: if button exists in Spotify's playback dock,
    // its native state is the definitive truth for whether the lyrics view is open!
    const lyricsBtn = document.querySelector(
      '[data-testid="lyrics-button"], button[aria-label*="Lyrics" i], button[aria-label*="歌词" i], button[aria-label*="歌詞" i]'
    );
    if (lyricsBtn) {
      if (lyricsBtn.disabled || 
          lyricsBtn.getAttribute('aria-disabled') === 'true' || 
          lyricsBtn.hasAttribute('disabled') || 
          lyricsBtn.classList.contains('control-button--disabled') ||
          lyricsBtn.classList.contains('disabled')) {
        return false;
      }

      const isExpanded = lyricsBtn.getAttribute('aria-expanded');
      const isChecked = lyricsBtn.getAttribute('aria-checked');
      const isPressed = lyricsBtn.getAttribute('aria-pressed');
      const dataActive = lyricsBtn.getAttribute('data-active') || (lyricsBtn.dataset ? lyricsBtn.dataset.active : null);

      if (isExpanded === 'true' || isChecked === 'true' || isPressed === 'true' || dataActive === 'true') {
        return true;
      }

      const hasActiveClass = lyricsBtn.classList.contains('active') ||
                             lyricsBtn.classList.contains('lyrics-active') ||
                             lyricsBtn.classList.contains('control-button--active');
      if (hasActiveClass) return true;

      const hasDot = lyricsBtn.querySelector('[data-testid="indicator"], .indicator, [class*="indicator"]');
      if (hasDot) return true;

      if (!lyricsBtn.classList.contains('slt-lrc-active')) {
        const color = window.getComputedStyle(lyricsBtn).color;
        if (color === 'rgb(30, 215, 96)' || color === 'rgb(29, 185, 84)') return true;
      }

      // When the button exists in the bar and is not active, lyrics view is definitely closed
      return false;
    }

    // 5. Fallback: check lyrics container outside virtual stage & right sidebar
    const lyricsContainer = document.querySelector('[data-testid="lyrics-container"], .lyrics-lyrics-container');
    if (lyricsContainer && !lyricsContainer.closest('#slt-virtual-lyrics-stage') && !lyricsContainer.closest(SIDEBAR_EXCLUDE_SELECTOR) && lyricsContainer.offsetParent !== null) {
      const lineCandidates = lyricsContainer.querySelectorAll('[data-testid="lyrics-line"], [data-testid="fullscreen-lyric"], .lyrics-lyricsContent-lyric');
      if (lineCandidates.length > 0) {
        return true;
      }
    }

    return false;
  }

  /**
   * Ensure Fullscreen Dynamic Fluid Light Backdrop
   */
  function ensureFoliaBackdrop() {
    let el = document.getElementById('slt-folia-stage-backdrop');
    if (!el) {
      el = document.createElement('div');
      el.id = 'slt-folia-stage-backdrop';
      el.innerHTML = `
        <div class="slt-folia-blob slt-blob-1"></div>
        <div class="slt-folia-blob slt-blob-2"></div>
        <div class="slt-folia-blob slt-blob-3"></div>
        <div class="slt-folia-blob slt-blob-4"></div>
        <div class="slt-folia-vignette"></div>
        <div class="slt-folia-grain"></div>
      `;
      document.body.prepend(el);
    } else if (!document.body.contains(el)) {
      document.body.prepend(el);
    }
    el.style.removeProperty('display');
    el.style.removeProperty('opacity');
    backdropEl = el;
    return el;
  }

  /**
   * Ensure Left 50vw Apple Music 3D Cover Card
   */
  function ensureAppleCoverCard() {
    let el = document.getElementById('slt-apple-cover-card');
    if (!el) {
      el = document.createElement('div');
      el.id = 'slt-apple-cover-card';
      el.innerHTML = `
        <div class="slt-apple-cover-wrap">
          <img class="slt-apple-cover-img" alt="Album Art" src="" />
        </div>
      `;
      document.body.appendChild(el);
    } else if (!document.body.contains(el)) {
      document.body.appendChild(el);
    }
    el.style.removeProperty('display');
    el.style.removeProperty('opacity');
    coverCardEl = el;
    return el;
  }

  /**
   * Ensure lyrics are reliably placed in the right half of the screen (50vw)
   * avoiding ANY overlap with the left cover card, and strictly single-column vertical
   */
  function cleanupLyricsStageParentStyles() {
    document.querySelectorAll('.slt-lyrics-stage-parent').forEach(p => {
      p.classList.remove('slt-lyrics-stage-parent');
      p.style.removeProperty('width');
      p.style.removeProperty('max-width');
    });
  }

  function layoutLyricsStage(lines) {
    const targetLines = lines || getLyricLineElements();
    if (!targetLines || targetLines.length === 0) {
      cleanupLyricsStageParentStyles();
      document.querySelectorAll('.slt-lyrics-stage-container').forEach(old => {
        old.classList.remove('slt-lyrics-stage-container');
        old.style.removeProperty('margin-left');
        old.style.removeProperty('margin-right');
        old.style.removeProperty('width');
        old.style.removeProperty('max-width');
        old.style.removeProperty('display');
        old.style.removeProperty('flex-direction');
        old.style.removeProperty('padding-top');
        old.style.removeProperty('padding-bottom');
        old.style.removeProperty('align-items');
        old.style.removeProperty('justify-content');
        old.style.removeProperty('align-self');
        old.style.removeProperty('text-align');
        old.style.removeProperty('box-sizing');
      });
      return;
    }

    const isFolia = isLyricsViewActive() && (settings.foliaMode !== false) && (window.innerWidth >= 800);

    // Find the direct parent container holding all lyric lines
    const firstLine = targetLines[0];
    let container = firstLine.parentElement;
    while (container && container !== document.body) {
      if (container.querySelectorAll('[data-testid="lyrics-line"], [data-testid="fullscreen-lyric"], .lyrics-lyricsContent-lyric').length >= targetLines.length * 0.7) {
        break;
      }
      container = container.parentElement;
    }

    if (container && container !== document.body) {
      // Document-wide cleanup: ensure NO other element in the page has duplicate margin-left (prevents 50vw + 50vw = 100vw push-off bug)
      document.querySelectorAll('.slt-lyrics-stage-container').forEach(old => {
        if (old !== container) {
          old.classList.remove('slt-lyrics-stage-container');
          old.style.removeProperty('margin-left');
          old.style.removeProperty('margin-right');
          old.style.removeProperty('width');
          old.style.removeProperty('max-width');
          old.style.removeProperty('display');
          old.style.removeProperty('flex-direction');
        }
      });

      container.classList.add('slt-lyrics-stage-container');
      if (isFolia) {
        container.style.setProperty('display', 'flex', 'important');
        container.style.setProperty('flex-direction', 'column', 'important');
        container.style.setProperty('align-items', 'flex-start', 'important');
        container.style.setProperty('justify-content', 'flex-start', 'important');
        container.style.setProperty('margin-left', '50vw', 'important');
        container.style.setProperty('margin-right', 'auto', 'important');
        container.style.setProperty('width', 'calc(50vw - 50px)', 'important');
        container.style.setProperty('max-width', '860px', 'important');
        container.style.setProperty('padding-top', '45vh', 'important');
        container.style.setProperty('padding-bottom', '55vh', 'important');
        container.style.setProperty('text-align', 'left', 'important');
        container.style.setProperty('box-sizing', 'border-box', 'important');

        // Also ensure immediate parent wrapper doesn't constrain width, without breaking OverlayScrollbars (.os-)
        const parent = container.parentElement;
        const parentClass = parent && typeof parent.className === 'string' ? parent.className : '';
        if (parent && parent !== document.body && !parentClass.includes('os-') && !parent.classList.contains('main-view-container__scroll-node') && parent.tagName !== 'MAIN') {
          parent.classList.add('slt-lyrics-stage-parent');
          parent.style.setProperty('width', '100%', 'important');
          parent.style.setProperty('max-width', 'none', 'important');
        }
      } else {
        cleanupLyricsStageParentStyles();
        container.style.removeProperty('display');
        container.style.removeProperty('flex-direction');
        container.style.removeProperty('margin-left');
        container.style.removeProperty('margin-right');
        container.style.removeProperty('width');
        container.style.removeProperty('max-width');
        container.style.removeProperty('padding-top');
        container.style.removeProperty('padding-bottom');
        container.style.removeProperty('align-items');
        container.style.removeProperty('justify-content');
        container.style.removeProperty('align-self');
        container.style.removeProperty('text-align');
        container.style.removeProperty('box-sizing');
      }
    }

    // Ensure single-column block layout, full width and zero line-splitting
    for (const line of targetLines) {
      line.classList.add('slt-lyric-line');
      if (isFolia) {
        line.style.setProperty('display', 'block', 'important');
        line.style.setProperty('width', '100%', 'important');
        line.style.setProperty('max-width', '100%', 'important');
        line.style.setProperty('flex-shrink', '0', 'important');
        line.style.setProperty('box-sizing', 'border-box', 'important');
        line.style.setProperty('text-align', 'left', 'important');
        line.style.setProperty('align-self', 'flex-start', 'important');
        line.style.setProperty('word-break', 'keep-all', 'important');
        line.style.setProperty('overflow-wrap', 'break-word', 'important');
      } else {
        line.style.removeProperty('display');
        line.style.removeProperty('width');
        line.style.removeProperty('max-width');
        line.style.removeProperty('flex-shrink');
        line.style.removeProperty('box-sizing');
        line.style.removeProperty('text-align');
        line.style.removeProperty('align-self');
        line.style.removeProperty('word-break');
        line.style.removeProperty('overflow-wrap');
      }
    }
  }

  function markTransparentElement(el) {
    if (!el || el.classList.contains('slt-transparent-bg')) return;
    if (isExtensionElement(el)) return;
    if (el.matches('header, footer, aside, nav, .Root__now-playing-bar, [data-testid="now-playing-bar"], .Root__globalNav, .Root__nav-bar, .Root__right-sidebar')) return;
    if (el.closest('header, footer, aside, nav, .Root__now-playing-bar, [data-testid="now-playing-bar"], .Root__globalNav, .Root__nav-bar, .Root__right-sidebar')) return;

    // Save pre-existing inline styles once so we can restore them cleanly on exit
    if (el.style.background) el.dataset.sltPrevBg = el.style.background;
    if (el.style.backgroundColor) el.dataset.sltPrevBgColor = el.style.backgroundColor;
    if (el.style.backgroundImage) el.dataset.sltPrevBgImage = el.style.backgroundImage;

    el.classList.add('slt-transparent-bg');
    el.style.setProperty('background', 'transparent', 'important');
    el.style.setProperty('background-color', 'transparent', 'important');
    el.style.setProperty('background-image', 'none', 'important');
    el.style.setProperty('box-shadow', 'none', 'important');
  }

  /**
   * Neutralize opaque backgrounds only along the lyrics ancestor chain and known main-view wrappers,
   * never touching sidebars or unmarked descendants so restoration is 100% lossless.
   */
  function neutralizeSpotifyBackgrounds() {
    if (!isLyricsViewActive() || !hasSongLyrics() || settings.foliaMode === false) return;

    // 1. Direct Ancestor Chain from lyric lines up to document.body
    const lines = getLyricLineElements();
    if (lines && lines.length > 0) {
      let cur = lines[0].parentElement;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        markTransparentElement(cur);
        cur = cur.parentElement;
      }
    }

    // 2. Known Spotify main-view and lyrics background containers
    const targets = document.querySelectorAll(
      '.Root, .Root__top-container, .Root__main-view, main, [data-testid="main-view"], .main-view-container, .main-view-container__scroll-node, .main-view-container__scroll-node-child, .under-main-view, [data-testid="scroll-node"], .main-view-container .os-host, .main-view-container .os-padding, .main-view-container .os-viewport, .main-view-container .os-content, [style*="--lyrics"], [class*="LyricsContainer"], [class*="lyricsContainer"], [class*="LyricsBackground"], [class*="entityHeader"], [class*="actionBarBackground"], [class*="under-main-view"]'
    );
    targets.forEach(markTransparentElement);
  }

  /**
   * Restore any Spotify background styles that were neutralized for the dynamic backdrop
   */
  function restoreSpotifyBackgrounds() {
    const targets = document.querySelectorAll('.slt-transparent-bg');
    targets.forEach(el => {
      el.classList.remove('slt-transparent-bg');
      el.style.removeProperty('background');
      el.style.removeProperty('background-color');
      el.style.removeProperty('background-image');
      el.style.removeProperty('box-shadow');

      if (el.dataset.sltPrevBg !== undefined) {
        el.style.background = el.dataset.sltPrevBg;
        delete el.dataset.sltPrevBg;
      }
      if (el.dataset.sltPrevBgColor !== undefined) {
        el.style.backgroundColor = el.dataset.sltPrevBgColor;
        delete el.dataset.sltPrevBgColor;
      }
      if (el.dataset.sltPrevBgImage !== undefined) {
        el.style.backgroundImage = el.dataset.sltPrevBgImage;
        delete el.dataset.sltPrevBgImage;
      }
    });
  }

  /**
   * Check if current lyrics are unsynced static lyrics (Musixmatch has no timing data).
   * Scoped strictly to lyrics/notice containers (never scans document.body.textContent) and memoized.
   */
  function isUnsyncedLyrics() {
    const now = Date.now();
    if (cachedUnsyncedState !== null && now - cachedUnsyncedAt < 1000) {
      return cachedUnsyncedState;
    }

    let result = false;

    // 1. Check for dedicated notice elements
    const notice = document.querySelector(
      '[data-testid*="unsynced" i], [class*="unsynced" i], [class*="Unsynced" i], [data-testid="lyrics-sync-status"]'
    );
    if (notice && notice.offsetParent !== null) {
      result = true;
    }

    // 2. Scoped text scan inside lyrics container AND short non-lyric notice banners inside main
    if (!result) {
      const container = document.querySelector('[data-testid="lyrics-container"], .lyrics-lyrics-container');
      const scanTargets = [];
      if (container) scanTargets.push(container);
      const banners = document.querySelectorAll(
        'main [role="status"], main p, main h1, main h2, main span, [data-testid="fullscreen-video-player"] p, [data-testid="fullscreen-video-player"] span'
      );
      for (const el of banners) {
        if (el.childElementCount > 0) continue;
        if (el.closest('#slt-virtual-lyrics-stage, [data-testid="lyrics-line"], [data-testid="fullscreen-lyric"], .slt-lyric-line')) continue;
        const len = (el.textContent || '').length;
        if (len >= 6 && len <= 120) {
          scanTargets.push(el);
        }
      }

      for (const target of scanTargets) {
        if (!target) continue;
        const text = target.textContent || '';
        if (!text) continue;
        if (UNSYNCED_PHRASES.some(phrase => text.includes(phrase))) {
          result = true;
          break;
        }
        if (/(?:尚未|还没|還沒|not synced|aren't synced|同期されていません)/i.test(text) &&
            /(?:同步|synced)/i.test(text)) {
          result = true;
          break;
        }
      }
    }

    cachedUnsyncedState = result;
    cachedUnsyncedAt = now;
    return result;
  }

  /**
   * Update visual stage state (activate / deactivate Apple Music view)
   */
  function updateVisualStage() {
    // STRICT MUTUAL EXCLUSION: If Spotify natively has SYNCED lyrics, NEVER allow virtual stage!
    if (hasNativeSpotifyLyrics() && !isUnsyncedLyrics()) {
      if (isLrcStageActive) {
        isLrcStageActive = false;
        updateLyricsButtonLrcState();
      }
      removeVirtualLyricsStage();
    } else if (!isLrcStageActive && !userDismissedVirtualStage && !hasNativeSpotifyLyrics() && hasRealExternalLyrics() && (shouldAutoResumeVirtualStage || isSpotifyLyricsDockActive())) {
      // Auto-activate virtual stage immediately without requiring a manual refresh
      isLrcStageActive = true;
      shouldAutoResumeVirtualStage = false;
      updateLyricsButtonLrcState();
    }

    const isLyrics = isLyricsViewActive() && hasSongLyrics();
    const isFolia = isLyrics && (settings.foliaMode !== false);

    if (isLyrics) {
      document.body.classList.add('slt-in-lyrics-view');
    } else {
      document.body.classList.remove('slt-in-lyrics-view');
    }

    if (isFolia) {
      document.body.classList.add('slt-folia-active');
      document.documentElement.classList.add('slt-folia-active');
      if (isUnsyncedLyrics() && (!currentLrcData || !currentLrcData.isSynced)) {
        document.body.classList.add('slt-unsynced-lyrics-mode');
      } else {
        document.body.classList.remove('slt-unsynced-lyrics-mode');
      }

      // If virtual stage is active and eligible (no native lyrics OR native unsynced), mount it!
      if (isLrcStageActive && canUseVirtualStage()) {
        ensureVirtualLyricsStage();
      } else {
        removeVirtualLyricsStage();
      }

      const bEl = ensureFoliaBackdrop();
      const cEl = ensureAppleCoverCard();
      if (bEl) {
        bEl.style.removeProperty('display');
        bEl.style.removeProperty('opacity');
        bEl.style.removeProperty('visibility');
      }
      if (cEl) {
        cEl.style.removeProperty('display');
        cEl.style.removeProperty('opacity');
        cEl.style.removeProperty('visibility');
      }
      const lines = getLyricLineElements();
      layoutLyricsStage(lines);
      neutralizeSpotifyBackgrounds();
      updateCoverAndTrackMedia();
      syncActiveLineAttribute();
    } else {
      document.body.classList.remove('slt-folia-active');
      document.documentElement.classList.remove('slt-folia-active');
      document.body.classList.remove('slt-unsynced-lyrics-mode');
      removeVirtualLyricsStage();
      layoutLyricsStage();

      // Physically hide cover card and backdrop outside lyrics view
      const card = coverCardEl || document.getElementById('slt-apple-cover-card');
      if (card) {
        card.style.setProperty('display', 'none', 'important');
        card.style.setProperty('opacity', '0', 'important');
        card.style.setProperty('visibility', 'hidden', 'important');
      }
      const backdrop = backdropEl || document.getElementById('slt-folia-stage-backdrop');
      if (backdrop) {
        backdrop.style.setProperty('display', 'none', 'important');
        backdrop.style.setProperty('opacity', '0', 'important');
        backdrop.style.setProperty('visibility', 'hidden', 'important');
      }
      restoreSpotifyBackgrounds();
    }
  }

  // ==========================================================================
  // LRCLIB Open-Source Synced Lyrics Client & Virtual Stage
  // ==========================================================================

  /**
   * Parse LRC format timestamped lyrics [mm:ss.xx] into sorted array
   */
  function parseLrc(lrcText) {
    if (!lrcText || typeof lrcText !== 'string') return [];
    const rawLines = lrcText.split(/\r?\n/);
    const result = [];
    const timeRegex = /\[(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?\]/g;

    for (const rawLine of rawLines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;

      const matches = [...trimmed.matchAll(timeRegex)];
      if (matches.length > 0) {
        const text = trimmed.replace(timeRegex, '').trim();
        for (const m of matches) {
          const min = parseInt(m[1], 10);
          const sec = parseInt(m[2], 10);
          let ms = 0;
          if (m[3]) {
            if (m[3].length === 1) ms = parseInt(m[3], 10) * 100;
            else if (m[3].length === 2) ms = parseInt(m[3], 10) * 10;
            else ms = parseInt(m[3].slice(0, 3), 10);
          }
          const timeMs = (min * 60 + sec) * 1000 + ms;
          result.push({ timeMs, text });
        }
      }
    }

    result.sort((a, b) => a.timeMs - b.timeMs);
    return result;
  }

  let lastSampledTimeMs = 0;
  let lastSampleTimestamp = 0;
  let lastSampledRawText = '';

  /**
   * Detect if Spotify player is actively playing
   */
  function isSpotifyPlaying() {
    const playPauseBtn = document.querySelector(
      '[data-testid="control-button-playpause"], button[aria-label*="Pause" i], button[aria-label*="暂停" i], button[aria-label*="一時停止" i]'
    );
    if (playPauseBtn) {
      const label = playPauseBtn.getAttribute('aria-label') || '';
      if (/pause|暂停|一時停止/i.test(label)) return true;
      if (playPauseBtn.querySelector('path[d*="M2.7 1a.7.7 0 0 0-.7.7v12.6"], path[d*="M3 2h3v12H3zm8 0h3v12h-3z"]')) return true;
      const playLabel = /play|播放|再生/i.test(label);
      if (playLabel) return false;
    }
    return true; // default assumption
  }

  /**
   * Read Spotify's current playback position in milliseconds from player bar.
   * Ignores short looping Canvas <video> elements and clamps sub-second interpolation
   * to <= 950ms so the clock never overshoots and bounces backwards on 1s DOM ticks.
   */
  function getSpotifyPlaybackTimeMs() {
    // 1. Check real HTML5 <audio> element first (never read short looping Canvas <video>)
    const audio = document.querySelector('audio');
    if (audio && Number.isFinite(audio.duration) && audio.duration > 15 && Number.isFinite(audio.currentTime) && audio.currentTime > 0) {
      return Math.round(audio.currentTime * 1000);
    }

    // 2. Read DOM playback-position
    const posEl = document.querySelector(
      '[data-testid="playback-position"], .playback-bar__progress-time-elapsed, .Root__now-playing-bar [class*="playbackPosition"]'
    );
    let rawMs = -1;
    let rawText = '';
    if (posEl && posEl.textContent) {
      rawText = posEl.textContent.trim();
      const parts = rawText.split(':').map(Number);
      if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
        rawMs = (parts[0] * 60 + parts[1]) * 1000;
      } else if (parts.length === 3 && !isNaN(parts[0]) && !isNaN(parts[1]) && !isNaN(parts[2])) {
        rawMs = (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
      }
    }

    // 3. Fallback: aria-valuenow on progress bar slider
    if (rawMs < 0) {
      const slider = document.querySelector(
        '[data-testid="progress-bar"] [role="slider"], .playback-progressbar [role="slider"]'
      );
      if (slider) {
        const val = parseFloat(slider.getAttribute('aria-valuenow'));
        if (!isNaN(val) && val >= 0) {
          rawMs = val > 36000 ? val : val * 1000;
        }
      }
    }

    const now = Date.now();
    const playing = isSpotifyPlaying();

    if (rawMs >= 0) {
      if (rawMs !== lastSampledTimeMs || rawText !== lastSampledRawText) {
        lastSampledTimeMs = rawMs;
        lastSampledRawText = rawText;
        lastSampleTimestamp = now;
      }

      if (playing && lastSampleTimestamp > 0) {
        // Clamp below 1000ms so interpolation never overshoots the next 1s DOM tick and jumps backwards
        const elapsedSinceSample = Math.min(950, Math.max(0, now - lastSampleTimestamp));
        return lastSampledTimeMs + elapsedSinceSample;
      }
      return lastSampledTimeMs;
    }

    return 0;
  }

  /**
   * Read Spotify's total track duration in seconds (handles countdown "-mm:ss" mode safely
   * and ignores short looping Canvas <video> elements)
   */
  function getSpotifyDurationSec() {
    // 1. HTML5 <audio> duration if available
    const audio = document.querySelector('audio');
    if (audio && Number.isFinite(audio.duration) && audio.duration > 15) {
      return Math.round(audio.duration);
    }

    // 2. Progress bar slider aria-valuemax (always total duration, unaffected by countdown toggle)
    const slider = document.querySelector(
      '[data-testid="progress-bar"] [role="slider"], .playback-progressbar [role="slider"]'
    );
    if (slider) {
      const maxVal = parseFloat(slider.getAttribute('aria-valuemax'));
      if (Number.isFinite(maxVal) && maxVal > 0) {
        return Math.round(maxVal > 36000 ? maxVal / 1000 : maxVal);
      }
    }

    // 3. Fallback: duration text (detect leading '-' countdown mode and add elapsed time)
    const durEl = document.querySelector(
      '[data-testid="playback-duration"], .playback-bar__progress-time-remaining, .Root__now-playing-bar [class*="playbackDuration"]'
    );
    if (durEl && durEl.textContent) {
      const raw = durEl.textContent.trim();
      const isCountdown = raw.startsWith('-') || raw.startsWith('−');
      const parts = raw.replace(/^[-−]/, '').split(':').map(Number);
      let sec = 0;
      if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
        sec = parts[0] * 60 + parts[1];
      } else if (parts.length === 3 && !isNaN(parts[0]) && !isNaN(parts[1]) && !isNaN(parts[2])) {
        sec = parts[0] * 3600 + parts[1] * 60 + parts[2];
      }
      if (sec > 0) {
        return isCountdown ? Math.round(getSpotifyPlaybackTimeMs() / 1000) + sec : sec;
      }
    }
    return 0;
  }

  /**
   * Search for active LRC line index by playback ms
   */
  function findActiveLrcIndex(parsedLines, currentMs) {
    if (!parsedLines || parsedLines.length === 0) return -1;
    let activeIndex = -1;
    for (let i = 0; i < parsedLines.length; i++) {
      if (parsedLines[i].timeMs <= currentMs + 120) {
        activeIndex = i;
      } else {
        break;
      }
    }
    return activeIndex;
  }

  /**
   * Query multi-source lyrics via background service worker (Folia-Major Engine: NetEase -> QQ -> LRCLIB)
   */
  function getLyricsRequestKey(title, artist, source = settings.lyricSource) {
    return `${(title || '').trim()}___${(artist || '').trim()}___${source || 'auto'}`;
  }

  function invalidateLyricsRequests() {
    lrcRequestSeq += 1;
    activeLrcRequestKey = '';
    isFetchingLrc = false;
    return lrcRequestSeq;
  }

  /**
   * Build a lookup map from normalized lyric text -> human-translated Chinese text
   * using NetEase/QQ timestamped `transLyrics` (aligned within ±1500ms).
   */
  function buildLrcTransMap(parsedLines, transLyricsText) {
    const map = new Map();
    if (!Array.isArray(parsedLines) || parsedLines.length === 0 || !transLyricsText) {
      return map;
    }

    const parsedTrans = parseLrc(transLyricsText).filter(item => item.text);
    if (parsedTrans.length === 0) return map;

    let transIdx = 0;
    for (const origItem of parsedLines) {
      const origText = (origItem.text || '').trim();
      if (!origText) continue;

      while (transIdx + 1 < parsedTrans.length &&
             Math.abs(parsedTrans[transIdx + 1].timeMs - origItem.timeMs) <= Math.abs(parsedTrans[transIdx].timeMs - origItem.timeMs)) {
        transIdx++;
      }

      const candidate = parsedTrans[transIdx];
      if (candidate && Math.abs(candidate.timeMs - origItem.timeMs) <= 1500) {
        const transText = candidate.text.trim();
        if (transText && cleanCompare(transText) !== cleanCompare(origText)) {
          map.set(origText, transText);
          const normKey = cleanCompare(origText);
          if (normKey) map.set(normKey, transText);
        }
      }
    }

    return map;
  }

  function applyExternalLyricsData(data, fallbackTitle, fallbackArtist, fallbackSource = 'auto') {
    const parsed = parseLrc(data.syncedLyrics);
    currentLrcData = {
      source: data.source || fallbackSource,
      sourceName: data.sourceName || (data.source === 'netease' ? '网易云音乐' : data.source === 'qq' ? 'QQ音乐' : 'LRCLIB'),
      syncedLyrics: data.syncedLyrics,
      plainLyrics: data.plainLyrics,
      transLyrics: data.transLyrics,
      parsedLines: parsed,
      isSynced: parsed.length > 0,
      instrumental: !!data.instrumental,
      trackName: data.trackName || fallbackTitle,
      artistName: data.artistName || fallbackArtist,
      coverUrl: data.coverUrl || null
    };
    lrcTransMap = buildLrcTransMap(parsed, data.transLyrics);
    lrcToSpotifyMapping = null;
    cachedUnsyncedState = null;
    updateLyricsButtonLrcState();
  }

  async function fetchLrcLyricsForTrack(title, artist, duration) {
    if (!title) return;

    const source = settings.lyricSource || 'auto';
    const requestKey = getLyricsRequestKey(title, artist, source);
    if (activeLrcRequestKey === requestKey) return;

    const requestId = ++lrcRequestSeq;
    const expectedTrackId = `${title} - ${artist}`;
    activeLrcRequestKey = requestKey;
    isFetchingLrc = true;

    try {
      const response = await chrome.runtime.sendMessage({
        action: 'fetchLrcLyrics',
        trackName: title,
        artistName: artist,
        duration: duration || 0,
        preferredSource: source
      });

      if (requestId !== lrcRequestSeq || currentTrackId !== expectedTrackId) return;

      if (response && response.success && response.data) {
        applyExternalLyricsData(response.data, title, artist, 'auto');

        if (!hasNativeSpotifyLyrics() && hasRealExternalLyrics() && (shouldAutoResumeVirtualStage || isSpotifyLyricsDockActive())) {
          isLrcStageActive = true;
          shouldAutoResumeVirtualStage = false;
          updateLyricsButtonLrcState();
        }

        updateVisualStage();
        updateCoverAndTrackMedia();
        if (isLrcStageActive || lrcTransMap.size > 0) {
          scheduleBatchProcess();
        }
      }
    } catch (e) {
      if (requestId === lrcRequestSeq) {
        console.warn('[SLT] Lyrics fetch failed:', e);
      }
    } finally {
      if (requestId === lrcRequestSeq) {
        activeLrcRequestKey = '';
        isFetchingLrc = false;
      }
    }
  }

  /**
   * Check if Spotify is in Fullscreen view
   */
  function isSpotifyFullscreen() {
    return document.fullscreenElement !== null ||
           document.body.classList.contains('fullscreen') ||
           window.location.pathname.includes('/fullscreen') ||
           document.documentElement.classList.contains('fullscreen') ||
           !!document.querySelector('[data-testid="fullscreen-video-player"]');
  }

  /**
   * Check whether the user currently has Spotify's lyrics / cinema / fullscreen view open
   * (used to auto-activate external virtual lyrics immediately on track switch without refreshing)
   */
  function isSpotifyLyricsDockActive() {
    if (isSpotifyFullscreen()) return true;
    if (window.location.pathname.endsWith('/lyrics') || window.location.pathname.includes('/lyrics')) return true;

    const lyricsBtn = document.querySelector(
      '[data-testid="lyrics-button"], button[aria-label*="Lyrics" i], button[aria-label*="歌词" i], button[aria-label*="歌詞" i]'
    );
    if (!lyricsBtn) return false;
    if (lyricsBtn.getAttribute('aria-expanded') === 'true' ||
        lyricsBtn.getAttribute('aria-checked') === 'true' ||
        lyricsBtn.getAttribute('aria-pressed') === 'true' ||
        lyricsBtn.getAttribute('data-active') === 'true' ||
        lyricsBtn.classList.contains('active') ||
        lyricsBtn.classList.contains('lyrics-active') ||
        lyricsBtn.classList.contains('control-button--active')) {
      return true;
    }
    if (!lyricsBtn.classList.contains('slt-lrc-active')) {
      const color = window.getComputedStyle(lyricsBtn).color;
      return color === 'rgb(30, 215, 96)' || color === 'rgb(29, 185, 84)';
    }
    return false;
  }

  /**
   * Update Spotify's lyrics button appearance & state when external lyrics are matched.
   * Uses our own `slt-lrc-active` class (never mutates Spotify's `control-button--active`)
   * so closing virtual stage or switching tracks never causes a self-locking active state.
   */
  function updateLyricsButtonLrcState() {
    const lyricsBtn = document.querySelector(
      '[data-testid="lyrics-button"], button[aria-label*="Lyrics" i], button[aria-label*="歌词" i], button[aria-label*="歌詞" i]'
    );
    if (!lyricsBtn) return;

    if (hasRealExternalLyrics()) {
      lyricsBtn.dataset.sltHasLrc = 'true';
      lyricsBtn.title = `已匹配同步歌词 [${currentLrcData.sourceName || '开源歌词'}] (点击切换)`;
      // If Spotify had disabled the button because it had no lyrics, enable it!
      if (lyricsBtn.hasAttribute('disabled') || lyricsBtn.disabled) {
        lyricsBtn.removeAttribute('disabled');
        lyricsBtn.disabled = false;
        lyricsBtn.setAttribute('aria-disabled', 'false');
        lyricsBtn.classList.remove('control-button--disabled');
        lyricsBtn.classList.add('slt-lrc-enabled');
      }
      lyricsBtn.classList.toggle('slt-lrc-active', isLrcStageActive);
      if (isLrcStageActive) {
        lyricsBtn.style.color = '#1ed760';
      } else {
        lyricsBtn.style.removeProperty('color');
      }
    } else {
      delete lyricsBtn.dataset.sltHasLrc;
      lyricsBtn.classList.remove('slt-lrc-enabled', 'slt-lrc-active');
      lyricsBtn.style.removeProperty('color');
    }
  }

  /**
   * Mount virtual lyrics stage for songs where Spotify has NO lyrics at all
   */
  function ensureVirtualLyricsStage() {
    if (!hasRealExternalLyrics()) return null;

    document.body.classList.add('slt-virtual-stage-active');
    document.documentElement.classList.add('slt-virtual-stage-active');

    let stage = document.getElementById('slt-virtual-lyrics-stage');
    if (!stage) {
      stage = document.createElement('div');
      stage.id = 'slt-virtual-lyrics-stage';
      document.body.appendChild(stage);
    }

    let container = stage.querySelector('.slt-lyrics-stage-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'slt-virtual-lyrics-container';
      container.className = 'slt-lyrics-stage-container';
      stage.appendChild(container);
    }

    const linesData = currentLrcData.parsedLines.length > 0 
      ? currentLrcData.parsedLines 
      : currentLrcData.plainLyrics.split(/\r?\n/).filter(t => t.trim()).map(text => ({ timeMs: 0, text: text.trim() }));

    if (container.children.length !== linesData.length || stage.dataset.sltTrackId !== currentTrackId) {
      stage.dataset.sltTrackId = currentTrackId;
      container.innerHTML = '';
      linesData.forEach((item, idx) => {
        const lineEl = document.createElement('div');
        lineEl.className = 'slt-lyric-line lyrics-lyricsContent-lyric';
        lineEl.setAttribute('data-testid', 'lyrics-line');
        lineEl.setAttribute('data-slt-index', String(idx));
        lineEl.setAttribute('data-slt-time', String(item.timeMs));
        lineEl.textContent = item.text;

        lineEl.addEventListener('click', (e) => {
          e.stopPropagation();
          lastActiveLineEl = lineEl;
          syncActiveLineAttribute(lineEl);
          syncActiveLineScroll(true);

          if (item.timeMs > 0) {
            seekSpotifyPlayback(item.timeMs);
          }
        });

        container.appendChild(lineEl);
      });

      scheduleBatchProcess();
    }

    virtualStageEl = stage;
    return stage;
  }

  /**
   * Remove virtual lyrics stage
   */
  function removeVirtualLyricsStage() {
    document.body.classList.remove('slt-virtual-stage-active');
    document.documentElement.classList.remove('slt-virtual-stage-active');
    const stage = document.getElementById('slt-virtual-lyrics-stage');
    if (stage) stage.remove();
    virtualStageEl = null;
  }

  /**
   * Seek Spotify playback by dispatching Pointer + Mouse events on progress bar slider
   */
  function seekSpotifyPlayback(timeMs) {
    const duration = getSpotifyDurationSec();
    if (!duration || duration <= 0) return;
    const ratio = Math.max(0, Math.min(1, (timeMs / 1000) / duration));
    const progressBar = document.querySelector(
      '[data-testid="progress-bar"], .playback-progressbar, .progress-bar'
    );
    if (progressBar) {
      const rect = progressBar.getBoundingClientRect();
      if (rect.width <= 0) return;
      const clientX = rect.left + (rect.width * ratio);
      const clientY = rect.top + (rect.height / 2);
      const commonInit = { clientX, clientY, button: 0, bubbles: true, cancelable: true };
      if (typeof PointerEvent === 'function') {
        progressBar.dispatchEvent(new PointerEvent('pointerdown', { ...commonInit, isPrimary: true, pointerType: 'mouse' }));
      }
      progressBar.dispatchEvent(new MouseEvent('mousedown', commonInit));
      if (typeof PointerEvent === 'function') {
        progressBar.dispatchEvent(new PointerEvent('pointerup', { ...commonInit, isPrimary: true, pointerType: 'mouse' }));
      }
      progressBar.dispatchEvent(new MouseEvent('mouseup', commonInit));
      progressBar.dispatchEvent(new MouseEvent('click', commonInit));
    }
  }

  /**
   * Parse srcset attribute and extract URL with the highest width descriptor (e.g. 640w)
   */
  function extractLargestFromSrcset(srcset) {
    if (!srcset || typeof srcset !== 'string') return '';
    const entries = srcset.split(',');
    let maxW = 0;
    let bestUrl = '';
    for (const entry of entries) {
      const parts = entry.trim().split(/\s+/);
      if (!parts[0]) continue;
      let w = 0;
      if (parts[1]) {
        const match = parts[1].match(/(\d+)w/i);
        if (match) w = parseInt(match[1], 10);
      }
      if (w >= maxW) {
        maxW = w;
        bestUrl = parts[0];
      }
    }
    return bestUrl;
  }

  /**
   * Extract best quality src from an image element prioritizing high-res srcset over thumbnail currentSrc
   */
  function extractBestSrcFromElement(el) {
    if (!el) return '';
    const srcset = el.srcset || el.getAttribute('srcset');
    if (srcset) {
      const largest = extractLargestFromSrcset(srcset);
      if (largest) return largest;
    }
    return el.currentSrc || el.src || el.getAttribute('src') || '';
  }

  /**
   * Query W3C MediaSession metadata registered natively by Spotify
   */
  function getMediaSessionCoverUrl() {
    try {
      const artwork = navigator.mediaSession?.metadata?.artwork;
      if (Array.isArray(artwork) && artwork.length > 0) {
        let bestUrl = '';
        let maxDim = 0;
        for (const item of artwork) {
          if (!item || !item.src) continue;
          let dim = 0;
          if (item.sizes) {
            const match = item.sizes.match(/(\d+)x(\d+)/i);
            if (match) dim = Math.max(parseInt(match[1], 10), parseInt(match[2], 10));
          }
          if (dim >= maxDim) {
            maxDim = dim;
            bestUrl = item.src;
          }
        }
        if (bestUrl) return bestUrl;
        return artwork[artwork.length - 1].src || '';
      }
    } catch (e) {}
    return '';
  }

  /**
   * Universal Spotify CDN resolution upgrader (ab67616d/ab676161/ab67706f -> 640x640 crystal HD)
   */
  function upgradeSpotifyCoverUrl(url) {
    if (!url || typeof url !== 'string') return url || '';
    // 1. Album art hash: upgrade any 4 hex after ab67616d0000 to b273 (640x640)
    let upgraded = url.replace(/ab67616d0000[0-9a-f]{4}/gi, 'ab67616d0000b273');
    // 2. Artist image hash: upgrade any 4 hex after ab6761610000 to e5eb (640x640)
    upgraded = upgraded.replace(/ab6761610000[0-9a-f]{4}/gi, 'ab6761610000e5eb');
    // 3. Playlist / podcast / user avatar images
    upgraded = upgraded.replace(/ab67706[a-z0-9]0000[0-9a-f]{4}/gi, 'ab67706f0000b273');
    return upgraded;
  }

  /**
   * Find Spotify's current raw album art URL (un-upgraded so HD upgrade can fall back cleanly)
   */
  function findSpotifyCoverUrl() {
    // 1. MediaSession API (native W3C metadata registered by Spotify)
    const mediaSessionSrc = getMediaSessionCoverUrl();
    if (mediaSessionSrc && (mediaSessionSrc.includes('scdn.co') || mediaSessionSrc.includes('spotifycdn.com') || mediaSessionSrc.startsWith('http'))) {
      return mediaSessionSrc;
    }

    // 2. Direct album cover selectors in bottom bar and now-playing widget
    const primarySelectors = [
      '[data-testid="now-playing-widget"] img',
      '[data-testid="cover-art-image"]',
      '.main-nowPlayingWidget-coverArt img',
      '.cover-art img',
      'footer [data-testid="image"]',
      'footer img',
      '[data-testid="now-playing-bar"] img',
      '.Root__now-playing-bar img'
    ];
    for (const sel of primarySelectors) {
      const el = document.querySelector(sel);
      if (el) {
        const src = extractBestSrcFromElement(el);
        if (src && (src.includes('scdn.co') || src.includes('spotifycdn.com') || src.startsWith('http') || src.startsWith('blob:'))) {
          return src;
        }
      }
    }

    // 3. Video poster in now-playing widget
    const video = document.querySelector('[data-testid="now-playing-widget"] video, footer video, [data-testid="now-playing-bar"] video');
    if (video && video.poster && (video.poster.includes('scdn.co') || video.poster.includes('spotifycdn.com') || video.poster.startsWith('http'))) {
      return video.poster;
    }

    // 4. Right sidebar / Now Playing View
    const asideImg = document.querySelector('aside [data-testid="cover-art-image"], aside img[src*="scdn.co"], [data-testid="now-playing-view"] img');
    if (asideImg) {
      const src = extractBestSrcFromElement(asideImg);
      if (src && (src.includes('scdn.co') || src.includes('spotifycdn.com') || src.startsWith('http'))) {
        return src;
      }
    }

    // 5. Currently playing row in playlist/album table (has aria-selected="true" or playing speaker icon)
    const playingRowImg = document.querySelector(
      '[role="row"][aria-selected="true"] img, [data-testid="tracklist-row"][aria-selected="true"] img, [aria-current="true"] img'
    );
    if (playingRowImg) {
      const src = extractBestSrcFromElement(playingRowImg);
      if (src && (src.includes('scdn.co') || src.includes('spotifycdn.com') || src.startsWith('http'))) {
        return src;
      }
    }

    // 6. Any scdn / spotifycdn image in document (excluding our own extension cover)
    const allScdnImages = document.querySelectorAll('img[src*="scdn.co"], img[src*="spotifycdn.com"]');
    for (const img of allScdnImages) {
      if (!isExtensionElement(img)) {
        const src = extractBestSrcFromElement(img);
        if (src) return src;
      }
    }

    // 7. Folia-Major external HD cover fallback
    if (currentLrcData && currentLrcData.coverUrl) {
      return currentLrcData.coverUrl;
    }

    return lastValidCoverUrl || '';
  }

  /**
   * Update track details, cover art image & extract dynamic background palette
   */
  function updateCoverAndTrackMedia() {
    const rawCoverUrl = findSpotifyCoverUrl() || (currentLrcData && currentLrcData.coverUrl) || '';

    if (rawCoverUrl) {
      lastValidCoverUrl = rawCoverUrl;
    }

    // Update Cover Card
    if (coverCardEl && rawCoverUrl) {
      const img = coverCardEl.querySelector('.slt-apple-cover-img');
      if (img && (!img.src || img.src === window.location.href || currentCoverUrl !== rawCoverUrl || img.naturalWidth === 0)) {
        currentCoverUrl = rawCoverUrl;
        const expectedTrackId = currentTrackId;
        // Upgrade to 640x640 crystal high definition with genuine fallback to rawCoverUrl
        const highResUrl = upgradeSpotifyCoverUrl(rawCoverUrl);
        img.src = highResUrl;
        img.onerror = () => {
          if (currentCoverUrl !== rawCoverUrl) return;
          if (img.src !== rawCoverUrl && rawCoverUrl) {
            img.src = rawCoverUrl;
          } else if (currentLrcData && currentLrcData.coverUrl && img.src !== currentLrcData.coverUrl) {
            img.src = currentLrcData.coverUrl;
          }
        };
        img.onload = () => {
          if (currentCoverUrl !== rawCoverUrl) return;
          if (img.naturalWidth > 0 && img.naturalWidth < 150 && currentLrcData && currentLrcData.coverUrl && img.src !== currentLrcData.coverUrl) {
            img.src = currentLrcData.coverUrl;
          }
        };

        // Safe Palette Extraction (race-guarded against track switching)
        requestPaletteExtraction(highResUrl || rawCoverUrl, rawCoverUrl, expectedTrackId);
      }
    }
  }

  function parseToRgb(str) {
    if (!str) return null;
    str = str.trim();
    if (str.startsWith('#')) {
      let hex = str.slice(1);
      if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
      if (hex.length >= 6) {
        return {
          r: parseInt(hex.slice(0, 2), 16),
          g: parseInt(hex.slice(2, 4), 16),
          b: parseInt(hex.slice(4, 6), 16)
        };
      }
    }
    const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
    if (m) {
      return { r: parseInt(m[1], 10), g: parseInt(m[2], 10), b: parseInt(m[3], 10) };
    }
    return null;
  }

  /**
   * Extract vibrant palette via Background Service Worker (async/await with race guard)
   */
  async function requestPaletteExtraction(imageUrl, rawCoverUrl, expectedTrackId) {
    // 1. Instant fallback: check Spotify's computed lyrics background color
    const lyricsContainer = document.querySelector('[style*="--lyrics-color-background"], [data-testid="lyrics-container"], [data-testid="fullscreen-lyric"], .lyrics-lyricsContainer-LyricsContainer');
    if (lyricsContainer) {
      const style = window.getComputedStyle(lyricsContainer);
      const bg = style.getPropertyValue('--lyrics-color-background') || style.backgroundColor;
      if (bg) {
        applyCssColorFallback(bg.trim());
      }
    }

    // 2. High-precision 4-blob palette extraction from background worker
    if (imageUrl) {
      try {
        const response = await chrome.runtime.sendMessage({ action: 'extractPalette', imageUrl });
        if (rawCoverUrl && currentCoverUrl !== rawCoverUrl) return;
        if (expectedTrackId && currentTrackId !== expectedTrackId) return;
        if (response && response.success && response.palette) {
          applyPalette(response.palette);
        }
      } catch (err) {
        console.warn('[SLT] Palette message failed:', err);
      }
    }
  }

  function applyCssColorFallback(colorStr) {
    const rgb = parseToRgb(colorStr);
    const root = document.documentElement;
    // If no color or if color is dark brown/muddy/neutral (like Spotify's #3b2f2f)
    if (!rgb || (Math.abs(rgb.r - rgb.g) < 25 && Math.abs(rgb.g - rgb.b) < 25 && rgb.r < 80)) {
      root.style.setProperty('--slt-base-color', '#121018');
      root.style.setProperty('--slt-blob-1', 'rgba(192, 132, 252, 0.78)');
      root.style.setProperty('--slt-blob-2', 'rgba(244, 114, 182, 0.68)');
      root.style.setProperty('--slt-blob-3', 'rgba(96, 165, 250, 0.65)');
      root.style.setProperty('--slt-blob-4', 'rgba(148, 163, 184, 0.58)');
      return;
    }
    const { r, g, b } = rgb;
    root.style.setProperty('--slt-base-color', `rgb(${Math.floor(r * 0.35)}, ${Math.floor(g * 0.35)}, ${Math.floor(b * 0.35)})`);
    root.style.setProperty('--slt-blob-1', `rgba(${r}, ${g}, ${b}, 0.85)`);
    root.style.setProperty('--slt-blob-2', `rgba(${Math.min(255, r + 45)}, ${Math.max(0, g - 20)}, ${Math.min(255, b + 55)}, 0.75)`);
    root.style.setProperty('--slt-blob-3', `rgba(${Math.max(0, r - 30)}, ${Math.min(255, g + 35)}, ${Math.min(255, b + 65)}, 0.65)`);
    root.style.setProperty('--slt-blob-4', `rgba(${Math.min(255, r + 60)}, ${Math.min(255, g + 40)}, ${Math.max(0, b - 20)}, 0.60)`);
  }

  function applyPalette(p) {
    if (!p) return;
    const root = document.documentElement;
    if (p.baseColor) root.style.setProperty('--slt-base-color', p.baseColor);
    if (p.blob1) root.style.setProperty('--slt-blob-1', p.blob1);
    if (p.blob2) root.style.setProperty('--slt-blob-2', p.blob2);
    if (p.blob3) root.style.setProperty('--slt-blob-3', p.blob3);
    if (p.blob4) root.style.setProperty('--slt-blob-4', p.blob4);
  }

  /**
   * Track change detection to invalidate current lyrics cache
   */
  function getCurrentTrackTitle() {
    const titleEl = document.querySelector(
      '[data-testid="context-item-info-title"], [data-testid="nowplaying-track-link"], a[data-testid="context-item-link"], .main-trackInfo-name'
    );
    return titleEl ? titleEl.textContent.trim() : '';
  }

  function getCurrentTrackArtist() {
    const artistEl = document.querySelector(
      '[data-testid="context-item-info-subtitles"], [data-testid="context-item-info-artist"], .main-trackInfo-artists'
    );
    return artistEl ? artistEl.textContent.trim() : '';
  }

  let trackSwitchFadeTimer = null;

  function markTrackSwitching() {
    document.body.classList.add('slt-track-switching');
    if (trackSwitchFadeTimer) clearTimeout(trackSwitchFadeTimer);
    trackSwitchFadeTimer = setTimeout(() => {
      document.body.classList.remove('slt-track-switching');
      trackSwitchFadeTimer = null;
    }, 650);
  }

  function finishTrackSwitching() {
    if (trackSwitchFadeTimer) {
      clearTimeout(trackSwitchFadeTimer);
      trackSwitchFadeTimer = null;
    }
    requestAnimationFrame(() => {
      document.body.classList.remove('slt-track-switching');
    });
  }

  function updateTrackInfo() {
    const titleEl = document.querySelector(
      '[data-testid="context-item-info-title"], [data-testid="nowplaying-track-link"], a[data-testid="context-item-link"], .main-trackInfo-name'
    );
    const artistEl = document.querySelector(
      '[data-testid="context-item-info-subtitles"], [data-testid="context-item-info-artist"], .main-trackInfo-artists'
    );

    const title = titleEl ? titleEl.textContent.trim() : '';
    const artist = artistEl ? artistEl.textContent.trim() : '';
    if (!title) return;

    const trackId = `${title} - ${artist}`;

    if (trackId !== currentTrackId) {
      // Preserve lyrics-view intent before resetting virtual stage for the new track
      shouldAutoResumeVirtualStage = Boolean(
        isLrcStageActive ||
        document.body.classList.contains('slt-in-lyrics-view') ||
        isSpotifyLyricsDockActive()
      );
      userDismissedVirtualStage = false;
      currentTrackId = trackId;
      currentCoverUrl = '';
      lastValidCoverUrl = '';
      lastActiveLineEl = null;
      isUserScrolling = false;
      pendingTrackReset = true;
      lastTrackChangeTime = Date.now();
      cachedUnsyncedState = null;
      lastSampledTimeMs = 0;
      lastSampleTimestamp = 0;
      lastSampledRawText = '';

      invalidateTranslationQueue();

      // Start gentle fade-out so the return-to-top happens 100% invisibly in the dark
      markTrackSwitching();

      // Reset scroll position while faded down so user never sees the old lyrics jump to line 1
      setTimeout(() => {
        resetLyricsScrollPosition();
      }, 70);

      // Auto-unlock pendingTrackReset after 1.2s fallback
      setTimeout(() => {
        pendingTrackReset = false;
        finishTrackSwitching();
      }, 1200);

      // Reset lyrics state and invalidate any in-flight external lyric request
      invalidateLyricsRequests();
      currentLrcData = null;
      lrcTransMap.clear();
      isLrcStageActive = false;
      lrcToSpotifyMapping = null;
      lastLrcActiveIndex = -1;
      removeVirtualLyricsStage();
      updateLyricsButtonLrcState();
      updateVisualStage();

      // Query external synced/plain lyrics
      const durSec = getSpotifyDurationSec();
      fetchLrcLyricsForTrack(title, artist, durSec);

      queueTrackScrollReset();
      scheduleBatchProcess();
      updateCoverAndTrackMedia();
    } else if (currentTrackId && !currentLrcData && !isFetchingLrc && title && artist) {
      const durSec = getSpotifyDurationSec();
      if (durSec > 0) {
        fetchLrcLyricsForTrack(title, artist, durSec);
      }
    }
  }

  /**
   * Smoothly initialize and position new track lyrics without repeated scroll-top jitter
   */
  function queueTrackScrollReset() {
    trackResetTimers.forEach(t => clearTimeout(t));

    trackResetTimers = [80, 220, 500, 1000].map(delay => 
      setTimeout(() => {
        const lines = getLyricLineElements();
        if (lines && lines.length > 0) {
          layoutLyricsStage(lines);
          processLyricsLines(lines);

          if (pendingTrackReset) {
            pendingTrackReset = false;
            // Clear remaining timers immediately since new lines are ready and positioned
            trackResetTimers.forEach(t => clearTimeout(t));
            trackResetTimers = [];

            const activeLine = findActiveLyricLine() || lines[0];
            syncActiveLineAttribute(activeLine);
            syncActiveLineScroll(true);

            // Finish track crossfade: reveals the new lyrics already resting perfectly at line 0!
            setTimeout(() => {
              finishTrackSwitching();
            }, 60);
          } else {
            syncActiveLineAttribute();
          }
        }
        updateCoverAndTrackMedia();
      }, delay)
    );
  }

  /**
   * Reset all lyrics viewport scroll containers to top (strictly vertical, zero horizontal displacement)
   */
  function resetLyricsScrollPosition() {
    // 1. Reset standard known scroll containers
    const scrollNodes = document.querySelectorAll(
      '.os-viewport, [data-overlayscrollbars-viewport], .main-view-container__scroll-node, [data-testid="lyrics-container"], .Root__main-view, main, [data-testid="main-view"], .main-view-container'
    );
    scrollNodes.forEach(sc => {
      if (sc) {
        try {
          sc.scrollTop = 0;
        } catch(e) {}
      }
    });

    // 2. Dynamically climb ancestor chain of lyric lines to reset actual scroll container
    const lines = getLyricLineElements();
    const anchor = lines && lines[0];
    if (anchor) {
      let cur = anchor.parentElement;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (cur.scrollTop > 0) {
          try {
            cur.scrollTop = 0;
          } catch(e) {}
        }
        cur = cur.parentElement;
      }
    }
  }

  /**
   * Start DOM MutationObserver
   */
  function startObserver() {
    const contentSelector = [
      '[data-testid="lyrics-container"]',
      '[data-testid="lyrics-line"]',
      '[data-testid="fullscreen-lyric"]',
      '[data-testid="lyrics-button"]',
      '[data-testid="now-playing-widget"]',
      '[data-testid="context-item-info-title"]',
      '[data-testid="context-item-info-subtitles"]',
      '.lyrics-lyrics-container',
      '.lyrics-lyricsContent-lyric',
      '[class*="LyricsLine"]',
      '[class*="lyricsLine"]',
      '[class*="LyricsContainer"]',
      '[class*="lyricsContainer"]'
    ].join(', ');

    const observer = new MutationObserver((mutations) => {
      let shouldProcessContent = false;
      let shouldSyncActive = false;

      for (const mutation of mutations) {
        if (mutation.type === 'childList') {
          const target = mutation.target.nodeType === Node.ELEMENT_NODE
            ? mutation.target
            : mutation.target.parentElement;

          if (target && target.closest(contentSelector)) {
            shouldProcessContent = true;
          } else {
            const changedNodes = [...mutation.addedNodes, ...mutation.removedNodes];
            const removedExtension = changedNodes.some((node) => {
              if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
              if (isExtensionElement(node)) return true;
              return !!node.querySelector('.slt-translation, .slt-pronunciation');
            });

            if (removedExtension) {
              shouldProcessContent = true;
            } else if (changedNodes.some((node) => {
              if (!node || node.nodeType !== Node.ELEMENT_NODE || isExtensionElement(node)) return false;
              return node.matches(contentSelector) || !!node.querySelector(contentSelector);
            })) {
              shouldProcessContent = true;
            }
          }
        } else if (mutation.type === 'characterData') {
          const target = mutation.target.parentElement;
          if (target && target.closest(contentSelector)) {
            shouldProcessContent = true;
          }
        } else if (mutation.type === 'attributes') {
          const target = mutation.target;
          if (target && isSpotifyActiveElement(target)) {
            shouldSyncActive = true;
          } else if (target && target.closest && target.closest('[data-testid="lyrics-container"], .lyrics-lyrics-container')) {
            shouldSyncActive = true;
          }
          if (target && target.matches && target.matches(
            '[data-testid="lyrics-button"], button[aria-label*="Lyrics" i], button[aria-label*="歌词" i], button[aria-label*="歌詞" i]'
          )) {
            shouldProcessContent = true;
          }
        }
      }

      if (shouldProcessContent) {
        cachedUnsyncedState = null;
        scheduleVisualSync({ process: true });
      }
      if (shouldSyncActive) {
        scheduleActiveSync();
      }
    });

    observer.observe(document.body, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'aria-current', 'data-active', 'aria-expanded', 'aria-checked', 'aria-pressed']
    });
  }

  function scheduleVisualSync({ process = false } = {}) {
    visualSyncNeedsProcess = visualSyncNeedsProcess || process;
    if (visualSyncScheduled) return;
    visualSyncScheduled = true;

    requestAnimationFrame(() => {
      visualSyncScheduled = false;
      const shouldProcess = visualSyncNeedsProcess;
      visualSyncNeedsProcess = false;
      if (document.hidden) return;

      if (window.location.href !== lastKnownHref) {
        lastKnownHref = window.location.href;
        cachedUnsyncedState = null;
      }

      updateLyricsButtonLrcState();
      updateVisualStage();
      checkAndInjectFloatingButton();
      bindBottomBarEvents();

      if (shouldProcess) {
        updateTrackInfo();
        scheduleBatchProcess();
      }
      scheduleActiveSync();
    });
  }

  function scheduleActiveSync({ forceScroll = false } = {}) {
    activeSyncForceScroll = activeSyncForceScroll || forceScroll;
    if (activeSyncScheduled) return;
    activeSyncScheduled = true;

    requestAnimationFrame(() => {
      activeSyncScheduled = false;
      const force = activeSyncForceScroll;
      activeSyncForceScroll = false;

      if (document.hidden || !settings.enabled || !isLyricsViewActive()) return;
      if (isUserScrolling && !force) return;
      if (isProgrammaticScrolling && !force) return;

      const current = findActiveLyricLine();
      if (!current) return;

      const changed = current !== lastActiveLineEl;
      if (changed) {
        lastActiveLineEl = current;
        syncActiveLineAttribute(current);
      }

      if (!settings.autoScrollSync) return;
      if (changed || force) {
        syncActiveLineScroll(force, current);
        return;
      }

      const targetCenterY = getVisibleLyricsViewportCenter(current);
      const lineRect = current.getBoundingClientRect();
      const lineCenterY = lineRect.top + (lineRect.height / 2);
      if (Math.abs(lineCenterY - targetCenterY) > 8) {
        syncActiveLineScroll(false, current);
      }
    });
  }

  /**
   * Mark active line with data-slt-active="true" for hardware-accelerated CSS magnification & blur
   */
  function syncActiveLineAttribute(preferredLine) {
    const lines = getLyricLineElements();
    if (!lines || lines.length === 0) return;

    const activeLine = preferredLine || findActiveLyricLine() || lines[0];
    lastActiveLineEl = activeLine;

    for (const line of lines) {
      const isActive = (line === activeLine);
      if (isActive) {
        line.setAttribute('data-slt-active', 'true');
      } else {
        line.removeAttribute('data-slt-active');
      }
      // Also sync data-slt-active to child text nodes so no descendant selector dims them
      const subNodes = line.querySelectorAll('*:not(.slt-translation):not(.slt-pronunciation)');
      for (const sub of subNodes) {
        if (sub.id === 'slt-lyrics-header' || sub.id === 'slt-floating-toggle') continue;
        if (isActive) {
          sub.setAttribute('data-slt-active', 'true');
        } else {
          sub.removeAttribute('data-slt-active');
        }
      }
    }
  }

  /**
   * Schedule processing using requestAnimationFrame (Non-blocking with error recovery)
   */
  function scheduleBatchProcess() {
    if (isProcessing) return;
    isProcessing = true;

    requestAnimationFrame(() => {
      try {
        const lines = getLyricLineElements();
        if (lines && lines.length > 0) {
          layoutLyricsStage(lines);
          processLyricsLines(lines);
          if (pendingTrackReset) {
            const detected = findActiveLyricLine();
            if (detected && detected !== lines[0] && isSpotifyActiveElement(detected)) {
              pendingTrackReset = false;
              syncActiveLineAttribute(detected);
              syncActiveLineScroll(false);
              finishTrackSwitching();
            } else {
              pendingTrackReset = false;
              syncActiveLineAttribute(lines[0]);
              syncActiveLineScroll(true);
              setTimeout(() => { finishTrackSwitching(); }, 60);
            }
          } else {
            syncActiveLineAttribute();
          }
        }
        neutralizeSpotifyBackgrounds();
        updateCoverAndTrackMedia();
      } catch (err) {
        console.warn('[SLT] scheduleBatchProcess error:', err);
      } finally {
        isProcessing = false;
      }
    });
  }

  /**
   * Determine whether a DOM node is marked active by Spotify (100% ignoring extension classes)
   */
  function isSpotifyActiveElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el.id === 'slt-floating-toggle' || el.id === 'slt-lyrics-header') return false;
    if (el.classList.contains('slt-translation') || el.classList.contains('slt-pronunciation')) return false;

    const ariaCurrent = el.getAttribute('aria-current');
    if (ariaCurrent && ariaCurrent !== 'false') return true;

    if (el.dataset) {
      if (el.dataset.active === 'true' || el.dataset.state === 'active' || el.dataset.isActive === 'true' || el.dataset.highlight === 'true' || el.dataset.current === 'true') {
        return true;
      }
    }

    const rawClass = typeof el.className === 'string' ? el.className : (el.getAttribute('class') || '');
    if (rawClass) {
      const cleanClass = rawClass.replace(/\bslt-[a-zA-Z0-9_-]+/g, ' ').trim();
      if (cleanClass) {
        if (cleanClass.includes('lyrics-lyricsContent-active')) return true;
        if (/(?:^|[\s_-])(?:active|highlight|current)(?:[\s_-]|$)|lyrics-lyricsContent-active|\bis-active\b/i.test(cleanClass)) {
          if (!/(?:inactive|not-active|non-active)/i.test(cleanClass)) {
            return true;
          }
        }
      }
    }

    return false;
  }

  /**
   * Query all lyric line elements across Spotify layouts (prioritizing main view to avoid right sidebar)
   */
  function getLyricLineElements() {
    // If external virtual stage is active and eligible, return virtual stage lines
    if (isLrcStageActive && canUseVirtualStage()) {
      const vStage = document.getElementById('slt-virtual-lyrics-stage');
      if (vStage) {
        const vLines = vStage.querySelectorAll('[data-testid="lyrics-line"]');
        if (vLines.length > 0) return Array.from(vLines);
      }
    }

    const selectors = [
      '[data-testid="fullscreen-lyric"]',
      '[data-testid="lyrics-line"]',
      '.lyrics-lyricsContent-lyric',
      '[class*="LyricsLine"]',
      '[class*="lyricsLine"]'
    ];

    // Search document for native lines (strictly excluding virtual stage AND right sidebar preview card)
    let rawElements = Array.from(document.querySelectorAll(selectors.join(', '))).filter(
      el => !el.closest('#slt-virtual-lyrics-stage') && !el.closest(SIDEBAR_EXCLUDE_SELECTOR)
    );

    if (rawElements.length === 0) {
      const container = document.querySelector(
        '[data-testid="lyrics-container"], .lyrics-lyrics-container'
      );
      if (container && !container.closest('#slt-virtual-lyrics-stage') && !container.closest(SIDEBAR_EXCLUDE_SELECTOR) && isElementVisible(container)) {
        const containerText = (container.textContent || '').trim();
        if (containerText && !isNoLyricsText(containerText)) {
          const candidates = container.querySelectorAll('div, p');
          const validCandidates = Array.from(candidates).filter(el => {
            if (el.closest('#slt-virtual-lyrics-stage') || el.closest(SIDEBAR_EXCLUDE_SELECTOR)) return false;
            if (el.classList.contains('slt-translation') || el.classList.contains('slt-pronunciation') || el.id === 'slt-floating-toggle') return false;
            if (el.children.length > 3 || !isElementVisible(el)) return false;
            const text = extractCleanText(el);
            return text.length > 0 && text.length < 300 && !isNoLyricsText(text);
          });
          // Require at least 2 visible lines in fallback mode so empty-state / title cards never trigger Folia stage
          if (validCandidates.length >= 2) {
            rawElements = validCandidates;
          }
        }
      }
    }

    // Filter out our own visual elements, right sidebar elements, hidden/empty nodes, no-lyrics notices, and unsynced banners
    const filtered = rawElements.filter(el => {
      if (!el || el.id === 'slt-floating-toggle') return false;
      if (el.closest('#slt-virtual-lyrics-stage') || el.closest(SIDEBAR_EXCLUDE_SELECTOR)) return false;
      if (el.classList.contains('slt-translation') || el.classList.contains('slt-pronunciation')) return false;
      if (!isElementVisible(el)) return false;
      const text = extractCleanText(el);
      if (!text) return false;
      if (isNoLyricsText(text) || UNSYNCED_PHRASES.some(phrase => text.includes(phrase))) {
        return false;
      }
      return true;
    });

    // Deduplicate in O(N * depth) using a Set: keep only outermost line containers
    const filteredSet = new Set(filtered);
    const elements = filtered.filter(el => {
      let parent = el.parentElement;
      while (parent) {
        if (filteredSet.has(parent)) return false;
        parent = parent.parentElement;
      }
      return true;
    });

    return elements;
  }

  /**
   * Compute accurate multiset/bigram similarity between two cleaned lyric strings.
   * Uses bigram Dice for Latin/alphabetic lyrics (prevents 26-letter alphabet false positives)
   * and multiset character overlap for CJK (handles Traditional <-> Simplified differences without double-counting).
   */
  function charOverlapRatio(s1, s2) {
    if (!s1 || !s2) return 0;
    if (s1 === s2) return 1;

    // For alphabetic (English/European/Romaji) lines, use bigram Dice coefficient
    const isLatin = /[a-z]{3,}/.test(s1) && /[a-z]{3,}/.test(s2);
    if (isLatin && s1.length >= 2 && s2.length >= 2) {
      const bigrams = new Map();
      for (let i = 0; i < s1.length - 1; i++) {
        const bg = s1.slice(i, i + 2);
        bigrams.set(bg, (bigrams.get(bg) || 0) + 1);
      }
      let matches = 0;
      for (let i = 0; i < s2.length - 1; i++) {
        const bg = s2.slice(i, i + 2);
        const count = bigrams.get(bg) || 0;
        if (count > 0) {
          matches++;
          bigrams.set(bg, count - 1);
        }
      }
      return (2 * matches) / (s1.length - 1 + s2.length - 1);
    }

    // For CJK / short strings, use multiset character overlap (no duplicate inflation)
    const counts = new Map();
    for (const ch of s1) {
      counts.set(ch, (counts.get(ch) || 0) + 1);
    }
    let common = 0;
    for (const ch of s2) {
      const c = counts.get(ch) || 0;
      if (c > 0) {
        common++;
        counts.set(ch, c - 1);
      }
    }
    return common / Math.max(s1.length, s2.length);
  }

  function isLrcCreditLine(text) {
    if (!text) return false;
    return /^(?:作词|作詞|作曲|编曲|編曲|制作人|製作人|混音|母带|母帶|录音|錄音|监制|監製|出品|演唱|歌手|词|詞|曲|Lyricist|Composer|Arranger|Producer)\s*[:：]/i.test(text.trim());
  }

  function scoreLyricLineMatch(sc, lrcClean) {
    if (!sc || !lrcClean) return 0;
    if (sc === lrcClean) return 1.0;
    const minLen = Math.min(sc.length, lrcClean.length);
    const maxLen = Math.max(sc.length, lrcClean.length);
    // Avoid false positives from 1-2 char interjections substring-matching long lines
    if (minLen >= 3 && (lrcClean.includes(sc) || sc.includes(lrcClean))) {
      return 0.7 + 0.3 * (minLen / maxLen);
    }
    const overlap = charOverlapRatio(sc, lrcClean);
    const isLatin = /[a-z]{3,}/.test(sc) && /[a-z]{3,}/.test(lrcClean);
    const minThreshold = isLatin ? 0.5 : 0.42;
    return overlap >= minThreshold ? overlap : 0;
  }

  /**
   * Map external LRC line indices to Spotify native DOM line elements for unsynced songs.
   * Strictly monotonic forward alignment with credit-line filtering and confidence gating,
   * eliminating backward chorus teleports and end-of-song jumps back to line 0.
   */
  function buildLrcToSpotifyMapping(spotifyLines, lrcLines) {
    if (!spotifyLines || spotifyLines.length === 0 || !lrcLines || lrcLines.length === 0) {
      return { valid: false, spans: [], spotifyCount: 0, lrcCount: 0 };
    }

    function cleanText(str) {
      return (str || '').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
    }

    const spotifyClean = spotifyLines.map(el => cleanText(extractCleanText(el)));
    const rawSpans = new Array(lrcLines.length).fill(null);
    let curSpotifyIdx = 0;
    let nonEmptyLrcCount = 0;
    let matchedCount = 0;

    for (let i = 0; i < lrcLines.length; i++) {
      const rawLrcText = (lrcLines[i].text || '').trim();
      const lrcClean = cleanText(rawLrcText);
      if (!lrcClean || isLrcCreditLine(rawLrcText)) {
        continue;
      }
      nonEmptyLrcCount++;

      while (curSpotifyIdx < spotifyLines.length && !spotifyClean[curSpotifyIdx]) {
        curSpotifyIdx++;
      }
      if (curSpotifyIdx >= spotifyLines.length) break;

      // Forward-only window search (never jump backwards to j = 0)
      const searchEnd = Math.min(spotifyLines.length, curSpotifyIdx + 12);
      let bestIdx = -1;
      let bestScore = 0;
      for (let j = curSpotifyIdx; j < searchEnd; j++) {
        const sc = spotifyClean[j];
        if (!sc) continue;
        // Slight penalty for skipping far ahead so nearest chorus occurrence wins
        const rawScore = scoreLyricLineMatch(sc, lrcClean);
        if (rawScore <= 0) continue;
        const penalized = rawScore - (j - curSpotifyIdx) * 0.02;
        if (penalized > bestScore) {
          bestScore = penalized;
          bestIdx = j;
        }
      }

      if (bestIdx === -1) {
        continue;
      }

      const startIdx = bestIdx;
      let endIdx = bestIdx;
      let accumulated = spotifyClean[startIdx];
      let bestOverlap = charOverlapRatio(accumulated, lrcClean);

      // Consume up to 2 additional consecutive Spotify lines ONLY if they genuinely belong to this LRC sentence
      let nextJ = startIdx + 1;
      while (nextJ < spotifyLines.length && nextJ - startIdx < 3) {
        const nextSc = spotifyClean[nextJ];
        if (!nextSc) {
          nextJ++;
          continue;
        }
        const combined = accumulated + nextSc;
        const combinedOverlap = charOverlapRatio(combined, lrcClean);
        if (nextSc.length >= 2 && lrcClean.includes(nextSc) && combinedOverlap > bestOverlap + 0.05) {
          accumulated = combined;
          bestOverlap = combinedOverlap;
          endIdx = nextJ;
          nextJ++;
        } else {
          break;
        }
      }

      const lineLengths = [];
      for (let k = startIdx; k <= endIdx; k++) {
        lineLengths.push(Math.max(1, (spotifyClean[k] || '').length));
      }

      rawSpans[i] = { startIdx, endIdx, lineLengths };
      curSpotifyIdx = endIdx + 1;
      matchedCount++;
    }

    const matchRatio = nonEmptyLrcCount > 0 ? matchedCount / nonEmptyLrcCount : 0;
    const valid = matchedCount >= 3 && matchRatio >= 0.25;

    // Fill unmatched slots monotonically (holding previous matched endIdx, clamped within valid bounds)
    const maxIdx = spotifyLines.length - 1;
    const spans = new Array(lrcLines.length);
    let lastValidIdx = 0;
    for (let i = 0; i < lrcLines.length; i++) {
      if (rawSpans[i]) {
        const s = Math.max(lastValidIdx, Math.min(maxIdx, rawSpans[i].startIdx));
        const e = Math.max(s, Math.min(maxIdx, rawSpans[i].endIdx));
        spans[i] = { startIdx: s, endIdx: e, lineLengths: rawSpans[i].lineLengths };
        lastValidIdx = e;
      } else {
        spans[i] = { startIdx: lastValidIdx, endIdx: lastValidIdx, lineLengths: [1] };
      }
    }

    return {
      valid,
      spans,
      spotifyCount: spotifyLines.length,
      lrcCount: lrcLines.length
    };
  }

  /**
   * Search for Spotify's native active line highlight
   */
  function findSpotifyNativeActiveLine(lines) {
    if (!lines || lines.length === 0) return null;

    // 1. Direct match on line element or any descendant element via Spotify classes/attributes
    for (const line of lines) {
      if (isSpotifyActiveElement(line)) {
        return line;
      }
      const activeChild = line.querySelector(
        '.lyrics-lyricsContent-active, [aria-current="true"], [aria-current="step"], [data-active="true"], [data-state="active"], [data-highlight="true"], [data-current="true"]'
      );
      if (activeChild && !activeChild.classList.contains('slt-translation') && !activeChild.classList.contains('slt-pronunciation') && activeChild.id !== 'slt-lyrics-header') {
        return line;
      }
      const allChildren = line.querySelectorAll('*');
      for (const child of allChildren) {
        if (isSpotifyActiveElement(child)) {
          return line;
        }
      }
    }

    // 2. Class Frequency Scoring: Mathematical solution for Spotify Web's obfuscated CSS modules
    if (lines.length > 1) {
      const lineClassSets = lines.map(line => {
        const classes = new Set();
        if (line.classList) {
          for (const c of line.classList) {
            if (!c.startsWith('slt-')) classes.add(c);
          }
        }
        const children = line.querySelectorAll('*:not(.slt-translation):not(.slt-pronunciation)');
        for (const ch of children) {
          if (ch.id === 'slt-lyrics-header' || ch.id === 'slt-floating-toggle') continue;
          if (ch.classList) {
            for (const c of ch.classList) {
              if (!c.startsWith('slt-')) classes.add(c);
            }
          }
        }
        return classes;
      });

      const classFrequency = new Map();
      for (const cSet of lineClassSets) {
        for (const c of cSet) {
          classFrequency.set(c, (classFrequency.get(c) || 0) + 1);
        }
      }

      let bestLine = null;
      let bestScore = 0;

      for (let i = 0; i < lines.length; i++) {
        const cSet = lineClassSets[i];
        let score = 0;
        for (const c of cSet) {
          const count = classFrequency.get(c) || 0;
          if (count === 1) {
            score += 10;
          } else if (count === 2) {
            score += 3;
          }
        }
        if (score > bestScore) {
          bestScore = score;
          bestLine = lines[i];
        }
      }

      if (bestLine && bestScore >= 10) {
        return bestLine;
      }
    }

    // 3. Style-based detection: pure white color, opacity 1, or --lyrics-color-active
    for (const line of lines) {
      const styleAttr = line.getAttribute('style') || '';
      if (/--lyrics-color-active|var\(\s*--lyrics-color-active\s*\)|color:\s*rgb\(\s*255\s*,\s*255\s*,\s*255\s*\)/i.test(styleAttr)) {
        return line;
      }
      const children = line.querySelectorAll('span, div, p');
      for (const ch of children) {
        if (ch.classList.contains('slt-translation') || ch.classList.contains('slt-pronunciation')) continue;
        const chStyle = ch.getAttribute('style') || '';
        if (/--lyrics-color-active|var\(\s*--lyrics-color-active\s*\)|color:\s*rgb\(\s*255\s*,\s*255\s*,\s*255\s*\)/i.test(chStyle) && !chStyle.includes('opacity: 0')) {
          return line;
        }
      }
    }

    return null;
  }

  /**
   * Find the currently active lyric line element strictly within the lyric line elements
   */
  function findActiveLyricLine() {
    const lines = getLyricLineElements();
    if (!lines || lines.length === 0) return null;

    // Case 1: External virtual stage is active
    if (isLrcStageActive && currentLrcData && currentLrcData.isSynced && currentLrcData.parsedLines.length > 0) {
      const currentMs = getSpotifyPlaybackTimeMs();
      const activeIdx = findActiveLrcIndex(currentLrcData.parsedLines, currentMs);
      if (activeIdx >= 0 && activeIdx < lines.length) {
        return lines[activeIdx];
      }
      return lines[0] || null;
    }

    // Case 2: Spotify native active line (when NOT unsynced)
    let nativeActive = null;
    if (!isUnsyncedLyrics()) {
      nativeActive = findSpotifyNativeActiveLine(lines);
    }
    if (nativeActive) {
      return nativeActive;
    }

    // Case 3: Spotify is unsynced OR has no native active line, but external LRC has synced timing!
    if (currentLrcData && currentLrcData.isSynced && currentLrcData.parsedLines.length > 0) {
      const currentMs = getSpotifyPlaybackTimeMs();
      const activeLrcIdx = findActiveLrcIndex(currentLrcData.parsedLines, currentMs);
      if (!lrcToSpotifyMapping ||
          lrcToSpotifyMapping.lrcCount !== currentLrcData.parsedLines.length ||
          lrcToSpotifyMapping.spotifyCount !== lines.length) {
        lrcToSpotifyMapping = buildLrcToSpotifyMapping(lines, currentLrcData.parsedLines);
      }
      if (lrcToSpotifyMapping && lrcToSpotifyMapping.valid) {
        if (activeLrcIdx < 0) {
          return lines[0] || null;
        }
        const span = lrcToSpotifyMapping.spans[Math.min(activeLrcIdx, lrcToSpotifyMapping.spans.length - 1)];
        if (span) {
          if (span.startIdx === span.endIdx) {
            return lines[Math.max(0, Math.min(lines.length - 1, span.startIdx))];
          }
          // Interpolate sub-line based on elapsed milliseconds within this LRC sentence
          const curTime = currentLrcData.parsedLines[activeLrcIdx].timeMs;
          const nextTime = (activeLrcIdx + 1 < currentLrcData.parsedLines.length)
            ? currentLrcData.parsedLines[activeLrcIdx + 1].timeMs
            : curTime + 5000;
          const duration = Math.max(1000, nextTime - curTime);
          const elapsed = Math.max(0, currentMs - curTime);
          const progress = Math.min(0.99, elapsed / duration);

          const totalChars = span.lineLengths.reduce((a, b) => a + b, 0);
          const targetChars = progress * totalChars;

          let accChars = 0;
          let chosenIdx = span.startIdx;
          for (let k = 0; k < span.lineLengths.length; k++) {
            accChars += span.lineLengths[k];
            if (targetChars <= accChars) {
              chosenIdx = span.startIdx + k;
              break;
            }
          }
          return lines[Math.max(0, Math.min(lines.length - 1, chosenIdx))];
        }
      }
    }

    // Case 4: Spotify is unsynced and no external synced timing, fallback to character-weighted progress scroll
    if (isUnsyncedLyrics() && settings.autoScrollSync) {
      const currentMs = getSpotifyPlaybackTimeMs();
      const totalSec = getSpotifyDurationSec();
      if (totalSec > 10 && currentMs >= 0) {
        const totalMs = totalSec * 1000;
        // Music intro and outro considerations (intro: 4-6% of song, min 4s, max 18s; outro: 5%, min 5s, max 15s)
        const introMs = Math.min(18000, Math.max(4000, totalMs * 0.05));
        const outroMs = Math.min(15000, Math.max(5000, totalMs * 0.05));
        const vocalMs = Math.max(1000, totalMs - introMs - outroMs);

        if (currentMs < introMs) {
          return lines[0];
        }
        if (currentMs >= totalMs - outroMs) {
          return lines[lines.length - 1];
        }

        const elapsedVocal = Math.max(0, currentMs - introMs);
        const progress = Math.min(0.999, elapsedVocal / vocalMs);

        // Character-length weighted distribution: longer lines take more time to sing!
        let totalWeight = 0;
        const weights = lines.map(line => {
          const len = (extractCleanText(line) || '').length;
          const w = Math.min(50, Math.max(6, len)) + 10;
          totalWeight += w;
          return w;
        });

        const targetWeight = progress * totalWeight;
        let accWeight = 0;
        let chosenIdx = 0;
        for (let i = 0; i < weights.length; i++) {
          accWeight += weights[i];
          if (targetWeight <= accWeight) {
            chosenIdx = i;
            break;
          }
        }
        return lines[chosenIdx] || lines[lines.length - 1];
      }
    }

    // Case 5: Fallback during instrumental breaks: preserve lastActiveLineEl if still part of current song
    if (lastActiveLineEl && document.body.contains(lastActiveLineEl) && lines.includes(lastActiveLineEl)) {
      return lastActiveLineEl;
    }

    // Case 6: Default to first line
    return lines[0] || null;
  }

  /**
   * Determine physical height of bottom playback bar (defaults to 90px if hidden or measuring 0)
   */
  function getBottomBarHeight() {
    const bottomBar = document.querySelector(
      '[data-testid="now-playing-bar"], .Root__now-playing-bar, footer, [class*="nowPlayingBar"]'
    );
    if (bottomBar) {
      const h = bottomBar.offsetHeight;
      if (h > 40 && h < 200) return h;
    }
    return 90; // Standard Spotify Web playback bar height
  }

  /**
   * Determine if top navigation bar is currently visible and occupying screen space
   */
  function isTopBarVisible(topBar) {
    if (!topBar || !document.body.contains(topBar)) return false;
    const style = window.getComputedStyle(topBar);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (parseFloat(style.opacity || '1') <= 0.05) return false;
    const rect = topBar.getBoundingClientRect();
    if (rect.height < 10) return false;
    if (rect.bottom <= 5 || rect.bottom > window.innerHeight * 0.35) return false;
    return true;
  }

  /**
   * Compute the exact vertical center of the visible lyrics viewport in screen coordinates.
   * Consistently reserves the bottom playback bar height (~90px) across both shown and hidden states,
   * completely eliminating position disparity and avoiding the "偏下" offset when the bar auto-hides.
   */
  function getVisibleLyricsViewportCenter(activeLine) {
    let topBoundary = 0;

    const topBar = document.querySelector(
      '[data-testid="top-bar"], .Root__globalNav, header'
    );
    if (isTopBarVisible(topBar)) {
      const topRect = topBar.getBoundingClientRect();
      topBoundary = Math.max(0, topRect.bottom);
    }

    // Always reserve bottom playback bar height so the visual vertical center is 100% identical
    // whether the bottom playback bar is currently shown or auto-hidden in Fullscreen mode!
    const barHeight = getBottomBarHeight();
    const bottomBoundary = Math.max(topBoundary + 100, window.innerHeight - barHeight);

    const visibleHeight = Math.max(80, bottomBoundary - topBoundary);
    return topBoundary + (visibleHeight / 2);
  }

  /**
   * Search for the scrollable container parent
   */
  function findScrollContainer(element) {
    if (!element) return null;
    let cur = element.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const style = window.getComputedStyle(cur);
      const overflowY = style.overflowY;
      if ((overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') && (cur.scrollHeight > cur.clientHeight + 20)) {
        return cur;
      }
      cur = cur.parentElement;
    }

    cur = element.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (cur.scrollHeight > cur.clientHeight + 20 && cur.clientHeight > 100) {
        return cur;
      }
      cur = cur.parentElement;
    }

    const fallbackSelectors = [
      '.main-view-container .os-viewport',
      '.main-view-container__scroll-node',
      '[data-testid="lyrics-container"]',
      '[data-testid="fullscreen-video-player"]',
      '.Root__main-view',
      'main'
    ];
    for (const sel of fallbackSelectors) {
      const el = document.querySelector(sel);
      if (el && el.scrollHeight > el.clientHeight + 20) {
        return el;
      }
    }

    const firstFallback = document.querySelector(
      '.main-view-container .os-viewport, .main-view-container__scroll-node, [data-testid="lyrics-container"], .Root__main-view, main'
    );
    if (firstFallback) return firstFallback;

    return window;
  }

  let hasPendingScroll = false;

  /**
   * Synchronize scroll position:
   * Keep the active line strictly positioned at the exact vertical center of the visible lyrics viewport,
   * regardless of bottom playback bar toggles, window resize, or dynamic layout shifts.
   */
  function syncActiveLineScroll(force = false, knownActiveLine = null) {
    if (!settings.enabled || !settings.autoScrollSync) return;
    if (isUserScrolling && !force) return;
    if (isUnsyncedLyrics() && (!currentLrcData || !currentLrcData.isSynced) && getSpotifyDurationSec() <= 0 && !force) return;

    if (scrollThrottleTimer) {
      hasPendingScroll = true;
      return;
    }
    scrollThrottleTimer = setTimeout(() => {
      scrollThrottleTimer = null;
      if (hasPendingScroll) {
        hasPendingScroll = false;
        syncActiveLineScroll(false);
      }
    }, 60);

    const activeLine = (knownActiveLine && document.body.contains(knownActiveLine))
      ? knownActiveLine
      : findActiveLyricLine();
    if (!activeLine) {
      return;
    }

    lastActiveLineEl = activeLine;

    // Smoothly scroll active line to exact visible vertical center (严格居中，无视底栏显示/隐藏)
    const targetCenterY = getVisibleLyricsViewportCenter(activeLine);
    const lineRect = activeLine.getBoundingClientRect();
    const lineCenterY = lineRect.top + (lineRect.height / 2);
    const deltaY = lineCenterY - targetCenterY;

    // If already within 2px of vertical center, skip redundant scroll
    if (Math.abs(deltaY) < 2 && !force) return;

    const container = findScrollContainer(activeLine);
    isProgrammaticScrolling = true;
    if (programmaticScrollTimer) clearTimeout(programmaticScrollTimer);

    if (!container || container === window || container === document.documentElement || container === document.body) {
      const scrollTarget = document.scrollingElement || document.documentElement || window;
      scrollTarget.scrollTo({
        top: Math.max(0, (scrollTarget.scrollTop || window.scrollY || 0) + deltaY),
        behavior: force ? 'auto' : 'smooth'
      });
    } else {
      container.scrollTo({
        top: Math.max(0, container.scrollTop + deltaY),
        behavior: force ? 'auto' : 'smooth'
      });
    }

    programmaticScrollTimer = setTimeout(() => {
      isProgrammaticScrolling = false;
      programmaticScrollTimer = null;
    }, 520);
  }

  /**
   * Safely extract original lyric text without including our injected translation or pronunciation.
   * Reads live child nodes every time so React DOM node recycling across tracks never returns stale text.
   */
  function extractCleanText(element) {
    let text = '';
    for (const child of element.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        text += child.textContent;
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        if (!child.classList.contains('slt-translation') &&
            !child.classList.contains('slt-pronunciation') &&
            child.id !== 'slt-floating-toggle') {
          text += child.textContent;
        }
      }
    }

    return text.replace(/\s+/g, ' ').trim();
  }

  /**
   * Apply pronunciation and translation DOM nodes to a single lyric line
   * Enforces layout hierarchy: Original Text -> Pronunciation -> Translation
   */
  function applyLineDecorations(lineEl, transText, pronText) {
    // 1. Manage Pronunciation Node
    let pronNode = lineEl.querySelector('.slt-pronunciation');
    if (settings.showJapanesePronunciation && pronText) {
      if (!pronNode) {
        pronNode = document.createElement('div');
        pronNode.className = 'slt-pronunciation';
        pronNode.setAttribute('translate', 'no');
        lineEl.appendChild(pronNode);
      }
      if (pronNode.textContent !== pronText) {
        pronNode.textContent = pronText;
      }
    } else if (pronNode) {
      pronNode.remove();
      pronNode = null;
    }

    // 2. Manage Translation Node
    let transNode = lineEl.querySelector('.slt-translation');
    if (transText) {
      if (!transNode) {
        transNode = document.createElement('div');
        transNode.className = 'slt-translation';
        transNode.setAttribute('translate', 'no');
        lineEl.appendChild(transNode);
      }
      if (transNode.textContent !== transText) {
        transNode.textContent = transText;
      }
    } else if (transNode) {
      transNode.remove();
      transNode = null;
    }

    // Toggle helper class for CSS styling (e.g. translation-only mode)
    lineEl.classList.toggle('slt-has-translation', Boolean(transText));

    // 3. Ensure Strict Hierarchy: Original Lyric -> Pronunciation -> Translation
    if (pronNode && transNode && transNode.parentElement === lineEl) {
      if (pronNode.nextSibling !== transNode) {
        lineEl.insertBefore(pronNode, transNode);
      }
    }
  }

  /**
   * Compare two texts ignoring whitespace, punctuation, and case
   */
  function cleanCompare(str) {
    if (!str || typeof str !== 'string') return '';
    return str
      .toLowerCase()
      .replace(/[\s\p{P}\p{S}]/gu, '')
      .trim();
  }

  /**
   * Detect whether a line should receive Japanese pronunciation.
   * Only genuine Japanese lines (containing Kana, or containing Kanji when overall language is ja)
   * should receive Hiragana/Romaji annotations.
   */
  function isJapaneseText(text, detectedLang = '') {
    if (!text || typeof text !== 'string') return false;
    if (/[\u3040-\u309F\u30A0-\u30FF]/.test(text)) {
      return true;
    }
    const isJaLang = typeof detectedLang === 'string' && detectedLang.toLowerCase().trim().startsWith('ja');
    if (isJaLang && /[\u4E00-\u9FAF]/.test(text)) {
      return true;
    }
    return false;
  }

  /**
   * Debounced batch translation request to background service worker
   */
  function translationKey(targetLang, text) {
    return `${targetLang}\u0000${text}`;
  }

  function getCachedDecorationTexts(cached, origText = '') {
    if (typeof cached === 'string') {
      let trans = cached;
      if (origText && cleanCompare(origText) === cleanCompare(trans)) {
        trans = '';
      }
      return { transText: trans, pronText: '' };
    }
    if (cached && typeof cached === 'object') {
      let trans = cached.translation || '';
      let pron = (settings.pronunciationType === 'romaji' ? cached.romaji : cached.pronunciation) || '';

      // Client-side guard 1: If translation is identical to original, drop translation
      if (origText && trans && cleanCompare(origText) === cleanCompare(trans)) {
        trans = '';
      }

      // Client-side guard 2: Pronunciation is ONLY for genuine Japanese text
      if (origText && pron) {
        const detectedLang = cached.detectedLang || '';
        if (!isJapaneseText(origText, detectedLang)) {
          pron = '';
        }
      }

      return {
        transText: trans,
        pronText: pron
      };
    }
    return { transText: '', pronText: '' };
  }

  function invalidateTranslationQueue() {
    translationGeneration += 1;
    pendingBatch.clear();
    inFlightTranslations.clear();
    translationRetryCounts.clear();
    if (batchTimer) {
      clearTimeout(batchTimer);
      batchTimer = null;
    }
  }

  /**
   * Lookup human-translated Chinese lyrics from NetEase/QQ `tlyric`/`trans` when targetLang is zh-CN
   */
  function getHumanLrcTranslation(origText) {
    if (settings.targetLang !== 'zh-CN' || lrcTransMap.size === 0 || !origText) return '';
    return lrcTransMap.get(origText) || lrcTransMap.get(cleanCompare(origText)) || '';
  }

  /**
   * Process all found lyric lines:
   * 1. Prefer NetEase/QQ human Chinese translation when available
   * 2. Inject cached translation and pronunciation immediately
   * 3. Collect remaining uncached lines for batch network request
   */
  function processLyricsLines(providedLines) {
    const lines = providedLines || getLyricLineElements();
    if (lines.length === 0) return;

    const uncachedTexts = [];

    for (const lineEl of lines) {
      if (!settings.enabled) {
        const existingTrans = lineEl.querySelector('.slt-translation');
        if (existingTrans) existingTrans.remove();
        const existingPron = lineEl.querySelector('.slt-pronunciation');
        if (existingPron) existingPron.remove();
        lineEl.classList.remove('slt-has-translation');
        continue;
      }

      const text = extractCleanText(lineEl);
      if (!text) continue;

      const humanTrans = getHumanLrcTranslation(text);
      const needsPron = settings.showJapanesePronunciation && isJapaneseText(text, '');

      if (sessionCache.has(text)) {
        const cached = sessionCache.get(text);
        const { transText, pronText } = getCachedDecorationTexts(cached, text);
        applyLineDecorations(lineEl, humanTrans || transText, pronText);
      } else if (humanTrans && !needsPron) {
        applyLineDecorations(lineEl, humanTrans, '');
      } else {
        if (humanTrans) {
          applyLineDecorations(lineEl, humanTrans, '');
        }
        if (!inFlightTranslations.has(translationKey(settings.targetLang, text))) {
          uncachedTexts.push(text);
        }
      }
    }

    if (settings.enabled && uncachedTexts.length > 0) {
      for (const t of uncachedTexts) {
        pendingBatch.add(t);
      }
      triggerBatchTranslation();
    }
  }

  function queueTranslationRetry(texts) {
    let retryDelay = null;
    for (const text of texts) {
      const retryCount = (translationRetryCounts.get(text) || 0) + 1;
      if (retryCount > 3) continue;
      translationRetryCounts.set(text, retryCount);
      pendingBatch.add(text);
      retryDelay = Math.max(retryDelay || 0, Math.min(5000, 500 * retryCount));
    }
    return retryDelay;
  }

  /**
   * Debounced, de-duplicated batch translation request to the background worker.
   */
  function triggerBatchTranslation(delay = 10) {
    if (batchTimer) clearTimeout(batchTimer);

    batchTimer = setTimeout(async () => {
      batchTimer = null;

      const generation = translationGeneration;
      const targetLang = settings.targetLang;
      const requestedTexts = Array.from(pendingBatch).filter(text =>
        !inFlightTranslations.has(translationKey(targetLang, text))
      );

      if (requestedTexts.length === 0) return;

      const batchId = ++batchSequence;
      const batchKeys = new Map();
      for (const text of requestedTexts) {
        const key = translationKey(targetLang, text);
        batchKeys.set(text, key);
        inFlightTranslations.set(key, batchId);
        pendingBatch.delete(text);
      }

      const releaseBatch = () => {
        for (const key of batchKeys.values()) {
          if (inFlightTranslations.get(key) === batchId) {
            inFlightTranslations.delete(key);
          }
        }
      };

      let response;
      try {
        response = await chrome.runtime.sendMessage({
          action: 'translateBatch',
          texts: requestedTexts,
          targetLang
        });
      } catch (err) {
        releaseBatch();
        if (generation === translationGeneration && targetLang === settings.targetLang && settings.enabled) {
          const retryDelay = queueTranslationRetry(requestedTexts);
          if (retryDelay) triggerBatchTranslation(retryDelay);
        }
        console.error('[SLT] Error in batch translation message:', err);
        return;
      }

      releaseBatch();

      const isCurrent = generation === translationGeneration &&
                        targetLang === settings.targetLang &&
                        settings.enabled;
      if (!isCurrent) return;

      const responseData = response && response.success ? response.data : null;
      if (!responseData) {
        const retryDelay = queueTranslationRetry(requestedTexts);
        if (retryDelay) triggerBatchTranslation(retryDelay);
        return;
      }

      for (const [orig, item] of Object.entries(responseData)) {
        sessionCache.set(orig, item);
        pendingBatch.delete(orig);
        translationRetryCounts.delete(orig);
      }

      const missingTexts = requestedTexts.filter((text) =>
        !Object.prototype.hasOwnProperty.call(responseData, text) && !sessionCache.has(text)
      );
      const retryDelay = missingTexts.length > 0 ? queueTranslationRetry(missingTexts) : null;

      requestAnimationFrame(() => {
        if (!settings.enabled || generation !== translationGeneration || targetLang !== settings.targetLang) return;

        const lines = getLyricLineElements();
        for (const lineEl of lines) {
          const orig = extractCleanText(lineEl);
          if (orig && sessionCache.has(orig)) {
            const cached = sessionCache.get(orig);
            const { transText, pronText } = getCachedDecorationTexts(cached, orig);
            const humanTrans = getHumanLrcTranslation(orig);
            applyLineDecorations(lineEl, humanTrans || transText, pronText);
          }
        }

        if (settings.autoScrollSync) {
          syncActiveLineScroll(false);
        }
      });

      if (retryDelay) {
        triggerBatchTranslation(retryDelay);
      }
    }, delay);
  }

  /**
   * Floating quick-toggle button
   */
  function checkAndInjectFloatingButton() {
    if (isLyricsViewActive() && settings.showFloatingButton) {
      if (!floatingButtonEl || !document.body.contains(floatingButtonEl)) {
        createFloatingButton();
      }
      if (floatingButtonEl) floatingButtonEl.style.display = 'flex';
    } else if (floatingButtonEl) {
      floatingButtonEl.style.display = 'none';
    }
  }

  function createFloatingButton() {
    if (document.getElementById('slt-floating-toggle')) return;

    floatingButtonEl = document.createElement('div');
    floatingButtonEl.id = 'slt-floating-toggle';
    floatingButtonEl.title = '点击切换歌词翻译开关';

    updateFloatingButtonUI();

    floatingButtonEl.addEventListener('click', async (e) => {
      e.stopPropagation();
      settings.enabled = !settings.enabled;
      await chrome.storage.local.set({ settings });
      updateFloatingButtonUI();
      scheduleBatchProcess();
      if (settings.enabled && settings.autoScrollSync) {
        syncActiveLineScroll(true);
      }
    });

    document.body.appendChild(floatingButtonEl);
  }

  function updateFloatingButtonUI() {
    if (!floatingButtonEl) return;

    const langMap = {
      'zh-CN': '中',
      'zh-TW': '繁',
      'en': 'EN',
      'ja': '日',
      'ko': '韩',
      'es': '西',
      'fr': '法',
      'de': '德',
      'ru': '俄'
    };

    const langName = langMap[settings.targetLang] || settings.targetLang;

    floatingButtonEl.className = settings.enabled ? '' : 'slt-disabled';
    floatingButtonEl.innerHTML = `
      <span class="slt-dot"></span>
      <span>${settings.enabled ? '译' : '原'}</span>
      <span class="slt-lang-badge">${langName}</span>
    `;
  }

  // Message listener for popup queries and manual re-search
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === 'getLyricsStatus') {
      sendResponse({
        success: true,
        data: {
          trackTitle: getCurrentTrackTitle(),
          trackArtist: getCurrentTrackArtist(),
          duration: getSpotifyDurationSec(),
          hasExternalLyrics: !!currentLrcData,
          source: currentLrcData?.source || 'none',
          sourceName: currentLrcData?.sourceName || '未匹配',
          isSynced: !!currentLrcData?.isSynced,
          isNativeUnsynced: isUnsyncedLyrics(),
          isLrcStageActive
        }
      });
      return true;
    }

    if (message.action === 'forceSearchLyrics') {
      const source = message.source || settings.lyricSource || 'auto';
      const title = getCurrentTrackTitle();
      const artist = getCurrentTrackArtist();
      const duration = getSpotifyDurationSec();
      const requestedTrackId = `${title} - ${artist}`;
      const requestId = invalidateLyricsRequests();

      // Update & persist preferred lyric source in one place so storage.onChanged does not trigger a duplicate search
      if (settings.lyricSource !== source) {
        settings.lyricSource = source;
        chrome.storage.local.set({ settings }).catch(() => {});
      }

      activeLrcRequestKey = getLyricsRequestKey(title, artist, source);
      isFetchingLrc = true;
      currentLrcData = null;
      lrcTransMap.clear();
      lrcToSpotifyMapping = null;

      (async () => {
        try {
          const res = await chrome.runtime.sendMessage({
            action: 'searchLyricsManual',
            trackName: title,
            artistName: artist,
            duration: duration || 0,
            source
          });

          if (requestId !== lrcRequestSeq || `${getCurrentTrackTitle()} - ${getCurrentTrackArtist()}` !== requestedTrackId) {
            sendResponse({ success: false, error: '歌曲已切换，已忽略旧搜索结果' });
            return;
          }

          if (res && res.success && res.data) {
            applyExternalLyricsData(res.data, title, artist, source);
            if (!hasNativeSpotifyLyrics() && hasRealExternalLyrics() && (isLrcStageActive || shouldAutoResumeVirtualStage || isSpotifyLyricsDockActive() || document.body.classList.contains('slt-in-lyrics-view'))) {
              isLrcStageActive = true;
              shouldAutoResumeVirtualStage = false;
              updateLyricsButtonLrcState();
            }
            updateVisualStage();
            updateCoverAndTrackMedia();
            if (isLrcStageActive || lrcTransMap.size > 0) {
              scheduleBatchProcess();
            }
            sendResponse({ success: true, data: currentLrcData });
          } else {
            sendResponse({ success: false, error: '未找到匹配歌词' });
          }
        } catch (e) {
          sendResponse({ success: false, error: e?.message || '搜索失败' });
        } finally {
          if (requestId === lrcRequestSeq) {
            activeLrcRequestKey = '';
            isFetchingLrc = false;
          }
        }
      })();
      return true;
    }
  });

})();
