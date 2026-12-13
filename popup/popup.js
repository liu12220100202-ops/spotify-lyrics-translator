// Spotify Lyrics Translator - Popup Controller (Version 1.4.2)

document.addEventListener('DOMContentLoaded', async () => {
  const enabledToggle = document.getElementById('enabled-toggle');
  const targetLangSelect = document.getElementById('target-lang');
  const modeButtons = document.querySelectorAll('.mode-btn');
  const foliaModeToggle = document.getElementById('folia-mode-toggle');
  const japanesePronToggle = document.getElementById('japanese-pron-toggle');
  const pronTypeSelect = document.getElementById('pron-type-select');
  const autoScrollToggle = document.getElementById('auto-scroll-toggle');
  const fontSizeSlider = document.getElementById('font-size-slider');
  const fontSizeVal = document.getElementById('font-size-val');
  const opacitySlider = document.getElementById('opacity-slider');
  const opacityVal = document.getElementById('opacity-val');
  const floatingBtnToggle = document.getElementById('floating-btn-toggle');
  const cacheStatsText = document.getElementById('cache-stats-text');
  const clearCacheBtn = document.getElementById('clear-cache-btn');
  const lyricsSourceBadge = document.getElementById('lyrics-source-badge');
  const sourceButtons = document.querySelectorAll('.source-btn');
  const manualSearchBtn = document.getElementById('manual-search-btn');
  const searchBtnText = document.getElementById('search-btn-text');

  // Default settings template
  let settings = {
    enabled: true,
    targetLang: 'zh-CN',
    displayMode: 'bilingual',
    displayLayout: 'sub',
    autoScrollSync: true,
    showJapanesePronunciation: true,
    pronunciationType: 'hiragana',
    fontSize: 75,
    opacity: 85,
    showFloatingButton: true,
    foliaMode: true,
    lyricSource: 'auto'
  };

  let sliderSaveTimer = null;

  function scheduleSliderSave() {
    if (sliderSaveTimer) clearTimeout(sliderSaveTimer);
    sliderSaveTimer = setTimeout(() => {
      sliderSaveTimer = null;
      saveSettings();
    }, 100);
  }

  async function flushSliderSave() {
    if (sliderSaveTimer) {
      clearTimeout(sliderSaveTimer);
      sliderSaveTimer = null;
    }
    await saveSettings();
  }

  // Load existing settings
  try {
    const stored = await chrome.storage.local.get('settings');
    if (stored && stored.settings) {
      settings = { ...settings, ...stored.settings };
    }
  } catch (err) {
    console.error('Error loading settings:', err);
  }

  // Populate UI
  enabledToggle.checked = Boolean(settings.enabled);
  targetLangSelect.value = settings.targetLang || 'zh-CN';
  autoScrollToggle.checked = settings.autoScrollSync !== false;
  japanesePronToggle.checked = settings.showJapanesePronunciation !== false;
  pronTypeSelect.value = settings.pronunciationType || 'hiragana';
  if (foliaModeToggle) {
    foliaModeToggle.checked = settings.foliaMode !== false;
  }

  updateModeButtons();
  updateSourceButtons();

  fontSizeSlider.value = settings.fontSize || 75;
  fontSizeVal.textContent = `${settings.fontSize || 75}%`;

  opacitySlider.value = settings.opacity || 85;
  opacityVal.textContent = `${settings.opacity || 85}%`;

  floatingBtnToggle.checked = Boolean(settings.showFloatingButton);

  // Update Cache Info & Current Lyrics Status
  await Promise.all([updateCacheStats(), queryLyricsStatus()]);

  // Event Listeners
  enabledToggle.addEventListener('change', async () => {
    settings.enabled = enabledToggle.checked;
    await saveSettings();
  });

  if (foliaModeToggle) {
    foliaModeToggle.addEventListener('change', async () => {
      settings.foliaMode = foliaModeToggle.checked;
      await saveSettings();
    });
  }

  targetLangSelect.addEventListener('change', async () => {
    settings.targetLang = targetLangSelect.value;
    await saveSettings();
  });

  japanesePronToggle.addEventListener('change', async () => {
    settings.showJapanesePronunciation = japanesePronToggle.checked;
    await saveSettings();
  });

  pronTypeSelect.addEventListener('change', async () => {
    settings.pronunciationType = pronTypeSelect.value;
    await saveSettings();
  });

  autoScrollToggle.addEventListener('change', async () => {
    settings.autoScrollSync = autoScrollToggle.checked;
    await saveSettings();
  });

  modeButtons.forEach(btn => {
    btn.addEventListener('click', async () => {
      settings.displayMode = btn.dataset.mode;
      settings.displayLayout = btn.dataset.layout;
      updateModeButtons();
      await saveSettings();
    });
  });

  fontSizeSlider.addEventListener('input', () => {
    const val = fontSizeSlider.value;
    fontSizeVal.textContent = `${val}%`;
    settings.fontSize = parseInt(val, 10);
    scheduleSliderSave();
  });

  fontSizeSlider.addEventListener('change', async () => {
    settings.fontSize = parseInt(fontSizeSlider.value, 10);
    await flushSliderSave();
  });

  opacitySlider.addEventListener('input', () => {
    const val = opacitySlider.value;
    opacityVal.textContent = `${val}%`;
    settings.opacity = parseInt(val, 10);
    scheduleSliderSave();
  });

  opacitySlider.addEventListener('change', async () => {
    settings.opacity = parseInt(opacitySlider.value, 10);
    await flushSliderSave();
  });

  floatingBtnToggle.addEventListener('change', async () => {
    settings.showFloatingButton = floatingBtnToggle.checked;
    await saveSettings();
  });

  clearCacheBtn.addEventListener('click', async () => {
    clearCacheBtn.disabled = true;
    clearCacheBtn.textContent = '清理中...';
    try {
      const res = await chrome.runtime.sendMessage({ action: 'clearCache' });
      if (res && res.success) {
        cacheStatsText.textContent = '已缓存 0 行歌词';
        clearCacheBtn.textContent = '已清空！';
      } else {
        clearCacheBtn.textContent = '失败';
      }
    } catch (err) {
      console.error('Error clearing cache:', err);
      clearCacheBtn.textContent = '出错';
    }
    setTimeout(() => {
      clearCacheBtn.disabled = false;
      clearCacheBtn.textContent = '清空缓存';
    }, 1500);
  });

  sourceButtons.forEach(btn => {
    btn.addEventListener('click', async () => {
      settings.lyricSource = btn.dataset.source;
      updateSourceButtons();
      const tab = await findSpotifyTab();
      if (tab) {
        // Content script updates & persists lyricSource inside forceSearchLyrics to avoid double search
        await triggerSearchForSource(settings.lyricSource, tab);
      } else {
        await saveSettings();
      }
    });
  });

  if (manualSearchBtn) {
    manualSearchBtn.addEventListener('click', async () => {
      await triggerSearchForSource(settings.lyricSource || 'auto');
    });
  }

  function updateModeButtons() {
    modeButtons.forEach(btn => {
      const isMatch = (btn.dataset.mode === settings.displayMode) &&
                      (btn.dataset.layout === (settings.displayLayout || 'sub'));
      btn.classList.toggle('active', isMatch);
    });
  }

  function updateSourceButtons() {
    const current = settings.lyricSource || 'auto';
    sourceButtons.forEach(btn => {
      btn.classList.toggle('active', btn.dataset.source === current);
    });
  }

  /**
   * Locate the best Spotify Web Player tab:
   * prioritizes active tab in current window -> audible tab -> any active tab -> first match.
   */
  async function findSpotifyTab() {
    const [activeCurrent] = await chrome.tabs.query({
      url: 'https://open.spotify.com/*',
      active: true,
      currentWindow: true
    });
    if (activeCurrent) return activeCurrent;

    const tabs = await chrome.tabs.query({ url: 'https://open.spotify.com/*' });
    if (!tabs || tabs.length === 0) return null;

    return tabs.find(t => t.audible) || tabs.find(t => t.active) || tabs[0];
  }

  async function triggerSearchForSource(source, preResolvedTab = null) {
    if (!manualSearchBtn) return;
    manualSearchBtn.disabled = true;
    searchBtnText.textContent = '正在精准搜索歌词...';
    if (lyricsSourceBadge) {
      lyricsSourceBadge.textContent = '搜索中...';
      lyricsSourceBadge.className = 'source-badge';
    }

    try {
      const tab = preResolvedTab || await findSpotifyTab();
      if (tab) {
        const response = await chrome.tabs.sendMessage(tab.id, {
          action: 'forceSearchLyrics',
          source: source || settings.lyricSource || 'auto'
        });
        if (response && response.success && response.data && response.data.source !== 'none') {
          updateLyricsSourceBadge(response.data);
          searchBtnText.textContent = response.data.isSynced ? '已匹配同步歌词！' : '已匹配纯文本歌词';
        } else {
          if (lyricsSourceBadge) {
            lyricsSourceBadge.textContent = '未找到';
            lyricsSourceBadge.className = 'source-badge';
          }
          searchBtnText.textContent = '未找到匹配，可换源重试';
        }
      } else {
        searchBtnText.textContent = '请打开 Spotify 页面';
      }
    } catch (e) {
      console.warn('Manual search error:', e);
      searchBtnText.textContent = '请刷新 Spotify 页面后重试';
    } finally {
      setTimeout(() => {
        manualSearchBtn.disabled = false;
        searchBtnText.textContent = '一键重新精准搜索当前歌曲';
      }, 1800);
    }
  }

  function updateLyricsSourceBadge(data) {
    if (!lyricsSourceBadge) return;
    if (!data || !data.sourceName || data.source === 'none') {
      lyricsSourceBadge.textContent = '未匹配';
      lyricsSourceBadge.className = 'source-badge';
      return;
    }

    const name = data.sourceName.replace(/（.*）|\(.*\)/g, '').trim();
    const isSynced = data.isSynced ? ' · 已同步' : ' · 纯文本';
    lyricsSourceBadge.textContent = `${name}${isSynced}`;

    lyricsSourceBadge.className = 'source-badge';
    if (data.source === 'netease') {
      lyricsSourceBadge.classList.add('badge-netease');
    } else if (data.source === 'qq') {
      lyricsSourceBadge.classList.add('badge-qq');
    } else if (data.source === 'lrclib') {
      lyricsSourceBadge.classList.add('badge-lrclib');
    }
  }

  async function queryLyricsStatus() {
    try {
      const tab = await findSpotifyTab();
      if (tab) {
        const res = await chrome.tabs.sendMessage(tab.id, { action: 'getLyricsStatus' });
        if (res && res.success && res.data) {
          updateLyricsSourceBadge(res.data);
        }
      }
    } catch (e) {
      // Tab may not be active or content script not injected yet
    }
  }

  async function saveSettings() {
    try {
      await chrome.storage.local.set({ settings });
    } catch (err) {
      console.error('Error saving settings:', err);
    }
  }

  async function updateCacheStats() {
    try {
      const res = await chrome.runtime.sendMessage({ action: 'getCacheStats' });
      if (res && res.success && res.stats) {
        cacheStatsText.textContent = `已缓存 ${res.stats.cachedLines || 0} 行歌词`;
      } else {
        cacheStatsText.textContent = '缓存就绪';
      }
    } catch (err) {
      cacheStatsText.textContent = '缓存就绪';
    }
  }
});
