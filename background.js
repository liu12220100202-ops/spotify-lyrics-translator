// Spotify Lyrics Translator - Background Service Worker (Manifest V3, Version 1.4.2)

const DEFAULT_SETTINGS = {
  enabled: true,
  targetLang: 'zh-CN',
  displayMode: 'bilingual',        // 'bilingual' | 'translation-only'
  displayLayout: 'sub',            // 'sub' (上下分行) | 'inline' (同行显示)
  autoScrollSync: true,            // 智能居中滚动同步，解决多行高度导致的滚动脱节
  showJapanesePronunciation: true, // 开启日语读音注音
  pronunciationType: 'hiragana',   // 'hiragana' (平假名) | 'romaji' (罗马音)
  fontSize: 75,                    // percentage of original font size
  opacity: 85,                     // opacity percentage
  showFloatingButton: true,
  foliaMode: true,
  lyricSource: 'auto'              // 'auto' (网易云->QQ->LRCLIB) | 'netease' | 'qq' | 'lrclib'
};

const CACHE_SCHEMA_VERSION = 4;
const CACHE_DB_NAME = 'slt_translation_cache';
const CACHE_DB_VERSION = 1;
const CACHE_STORE_NAME = 'translations';
const CACHE_MAX_ENTRIES_PER_LANG = 5000;
const CACHE_TRIM_TARGET = 4000;
const FETCH_TIMEOUT_MS = 6000;
const LRC_CACHE_MAX_ENTRIES = 100;

let cacheDbPromise = null;

function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
  return fetch(url, signal ? { ...options, signal } : options);
}

function openCacheDb() {
  if (cacheDbPromise) return cacheDbPromise;

  cacheDbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(CACHE_DB_NAME, CACHE_DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(CACHE_STORE_NAME)) {
        const store = db.createObjectStore(CACHE_STORE_NAME, { keyPath: ['targetLang', 'text'] });
        store.createIndex('by_lang', 'targetLang', { unique: false });
        store.createIndex('by_lang_last_used', ['targetLang', 'lastUsedAt'], { unique: false });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        cacheDbPromise = null;
      };
      db.onclose = () => {
        cacheDbPromise = null;
      };
      resolve(db);
    };

    request.onerror = () => reject(request.error || new Error('Could not open translation cache database'));
  }).catch((err) => {
    cacheDbPromise = null;
    throw err;
  });

  return cacheDbPromise;
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('Translation cache transaction aborted'));
  });
}

async function getCachedTranslations(targetLang, texts) {
  const result = new Map();
  if (!Array.isArray(texts) || texts.length === 0) return result;

  const db = await openCacheDb();
  const transaction = db.transaction(CACHE_STORE_NAME, 'readonly');
  const store = transaction.objectStore(CACHE_STORE_NAME);
  const done = transactionDone(transaction);

  await Promise.all(texts.map(async (text) => {
    const record = await requestToPromise(store.get([targetLang, text]));
    if (!record || record.schemaVersion !== CACHE_SCHEMA_VERSION || !record.value) {
      return;
    }
    result.set(text, record.value);
  }));

  await done;
  return result;
}

async function putCachedTranslations(targetLang, entries) {
  if (!(entries instanceof Map) || entries.size === 0) return;

  const db = await openCacheDb();
  const transaction = db.transaction(CACHE_STORE_NAME, 'readwrite');
  const store = transaction.objectStore(CACHE_STORE_NAME);
  const now = Date.now();
  const done = transactionDone(transaction);

  for (const [text, value] of entries) {
    store.put({
      targetLang,
      text,
      value,
      schemaVersion: CACHE_SCHEMA_VERSION,
      createdAt: now,
      lastUsedAt: now
    });
  }

  await done;
  await trimTranslationCache(targetLang);
}

async function trimTranslationCache(targetLang) {
  const db = await openCacheDb();
  const countTransaction = db.transaction(CACHE_STORE_NAME, 'readonly');
  const count = await requestToPromise(
    countTransaction.objectStore(CACHE_STORE_NAME)
      .index('by_lang')
      .count(IDBKeyRange.only(targetLang))
  );

  if (count <= CACHE_MAX_ENTRIES_PER_LANG) return;

  const deleteCount = count - CACHE_TRIM_TARGET;
  const range = IDBKeyRange.bound(
    [targetLang, 0],
    [targetLang, Number.MAX_SAFE_INTEGER]
  );
  const transaction = db.transaction(CACHE_STORE_NAME, 'readwrite');
  const done = transactionDone(transaction);
  const index = transaction.objectStore(CACHE_STORE_NAME).index('by_lang_last_used');
  let removed = 0;

  await new Promise((resolve, reject) => {
    const cursorRequest = index.openCursor(range, 'next');
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor || removed >= deleteCount) {
        resolve();
        return;
      }
      cursor.delete();
      removed += 1;
      cursor.continue();
    };
    cursorRequest.onerror = () => reject(cursorRequest.error);
  });

  await done;
}

async function clearTranslationCache() {
  const db = await openCacheDb();
  const transaction = db.transaction(CACHE_STORE_NAME, 'readwrite');
  const done = transactionDone(transaction);
  transaction.objectStore(CACHE_STORE_NAME).clear();
  await done;

  const allData = await chrome.storage.local.get(null);
  const legacyKeys = Object.keys(allData).filter((key) => key.startsWith('cache_'));
  if (legacyKeys.length > 0) {
    await chrome.storage.local.remove(legacyKeys);
  }
}

async function countTranslationCache() {
  const db = await openCacheDb();
  const transaction = db.transaction(CACHE_STORE_NAME, 'readonly');
  return requestToPromise(transaction.objectStore(CACHE_STORE_NAME).count());
}

// Initialize settings on install or update
chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get('settings');
  if (!stored.settings) {
    await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  } else {
    await chrome.storage.local.set({ settings: { ...DEFAULT_SETTINGS, ...stored.settings } });
  }
});

// Message listener for translation requests and cache management
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      if (message.action === 'translateBatch') {
        const results = await handleBatchTranslation(message.texts, message.targetLang || 'zh-CN');
        sendResponse({ success: true, data: results });
      } else if (message.action === 'translateSingle') {
        const result = await handleSingleTranslation(message.text, message.targetLang || 'zh-CN');
        sendResponse({ success: true, data: result });
      } else if (message.action === 'clearCache') {
        await clearAllCache();
        sendResponse({ success: true });
      } else if (message.action === 'getCacheStats') {
        const stats = await getCacheStats();
        sendResponse({ success: true, stats });
      } else if (message.action === 'extractPalette') {
        const palette = await extractPaletteFromUrl(message.imageUrl);
        sendResponse({ success: true, palette });
      } else if (message.action === 'fetchLrcLyrics') {
        const lyrics = await handleFetchLrcLyrics(message.trackName, message.artistName, message.duration, message.preferredSource);
        sendResponse({ success: true, data: lyrics });
      } else if (message.action === 'searchLyricsManual') {
        const lyrics = await handleManualLyricsSearch(message.trackName, message.artistName, message.duration, message.source);
        sendResponse({ success: true, data: lyrics });
      } else {
        sendResponse({ success: false, error: 'Unknown action: ' + message.action });
      }
    } catch (err) {
      console.error('[SLT Background Error]:', err);
      sendResponse({ success: false, error: err?.message || String(err) });
    }
  })();
  return true; // Keep message channel open for async response
});

/**
 * Handle batch translation with atomic IndexedDB caching and 1-shot transliteration.
 * Never caches failed translations so transient errors recover automatically.
 */
async function handleBatchTranslation(texts, targetLang) {
  if (!Array.isArray(texts) || texts.length === 0) {
    return {};
  }

  const cleanTexts = [...new Set(texts.map(t => (t || '').replace(/\r?\n/g, ' ').trim()).filter(Boolean))];
  if (cleanTexts.length === 0) return {};

  let cachedItems = new Map();
  try {
    cachedItems = await getCachedTranslations(targetLang, cleanTexts);
  } catch (cacheErr) {
    console.warn('[SLT] Could not read translation cache:', cacheErr);
  }

  const results = {};
  const uncachedTexts = [];

  for (const text of cleanTexts) {
    if (cachedItems.has(text)) {
      results[text] = cachedItems.get(text);
    } else {
      uncachedTexts.push(text);
    }
  }

  const newEntries = new Map();

  if (uncachedTexts.length > 0) {
    const CHUNK_SIZE = 25;
    const chunkPromises = [];

    for (let i = 0; i < uncachedTexts.length; i += CHUNK_SIZE) {
      const chunk = uncachedTexts.slice(i, i + CHUNK_SIZE);
      chunkPromises.push((async () => {
        try {
          return await fetchChunkTranslationAndRomaji(chunk, targetLang);
        } catch (err) {
          console.warn('[SLT] Chunk translation failed, attempting single fallback:', err);
          const fallbackMap = {};
          for (const line of chunk) {
            try {
              const single = await fetchSingleGoogle(line, targetLang);
              fallbackMap[line] = single;
            } catch (singleErr) {
              console.error('[SLT] Single translation fallback failed for:', line, singleErr);
              // Intentionally omit failed line so it is not persisted to IndexedDB and can retry
            }
          }
          return fallbackMap;
        }
      })());
    }

    const chunkResultsList = await Promise.all(chunkPromises);
    for (const chunkResults of chunkResultsList) {
      for (const [orig, item] of Object.entries(chunkResults)) {
        results[orig] = item;
        newEntries.set(orig, item);
      }
    }
  }

  if (newEntries.size > 0) {
    try {
      await putCachedTranslations(targetLang, newEntries);
    } catch (storageErr) {
      console.warn('[SLT] Could not save translation cache:', storageErr);
    }
  }

  return results;
}

/**
 * Handle single line translation.
 */
async function handleSingleTranslation(text, targetLang) {
  const clean = (text || '').replace(/\r?\n/g, ' ').trim();
  if (!clean) return { translation: '', pronunciation: '', romaji: '' };

  try {
    const cachedItems = await getCachedTranslations(targetLang, [clean]);
    if (cachedItems.has(clean)) {
      return cachedItems.get(clean);
    }
  } catch (cacheErr) {
    console.warn('[SLT] Could not read translation cache:', cacheErr);
  }

  const result = await fetchSingleGoogle(clean, targetLang);
  try {
    await putCachedTranslations(targetLang, new Map([[clean, result]]));
  } catch (storageErr) {
    console.warn('[SLT] Could not save translation cache:', storageErr);
  }
  return result;
}

/**
 * Determine whether a line's translation should be dropped as redundant.
 * Handles mixed-language songs safely in batch mode instead of blanking out foreign lines.
 */
function shouldSkipTranslation(orig, trans, detectedLang, targetLang, isBatch) {
  if (!trans || cleanCompare(trans) === cleanCompare(orig)) {
    return true;
  }

  if (!isSameLanguage(detectedLang, targetLang)) {
    return false;
  }

  if (!isBatch) {
    return true;
  }

  // In multi-line batches, detectedLang reflects only the dominant language of the chunk.
  // If the target language is CJK/non-Latin, keep translations for lines with foreign scripts.
  const t = (targetLang || '').toLowerCase();
  if (t.startsWith('zh')) {
    const hasKanaOrHangul = /[\u3040-\u30FF\uAC00-\uD7AF]/.test(orig);
    const hasLatinWords = /[a-zA-Z]{2,}/.test(orig);
    const hasHanzi = /[\u4E00-\u9FAF]/.test(orig);
    if (hasKanaOrHangul || (hasLatinWords && !hasHanzi)) {
      return false;
    }
  } else if (t.startsWith('ja')) {
    if (!isJapaneseText(orig, '')) {
      return false;
    }
  } else if (t.startsWith('ko')) {
    if (!/[\uAC00-\uD7AF]/.test(orig)) {
      return false;
    }
  }

  return true;
}

/**
 * Extract source romanization string from Google Translate `dt=rm` payload.
 */
function extractRomajiFromPayload(segments) {
  if (!Array.isArray(segments)) return '';
  for (const item of segments) {
    if (Array.isArray(item) && item[0] === null) {
      for (let j = item.length - 1; j >= 0; j--) {
        if (typeof item[j] === 'string' && item[j].trim()) {
          return item[j];
        }
      }
    }
  }
  return '';
}

/**
 * 1-Shot Unified Fetch: Retrieves both Translation and Romanization/Hiragana in a SINGLE request.
 * Uses newline-delimited lines with strict line-count verification to prevent ellipsis/offset corruption.
 */
async function fetchChunkTranslationAndRomaji(lines, targetLang) {
  const sanitizedLines = lines.map(l => (l || '').replace(/\r?\n/g, ' ').trim());
  const queryText = sanitizedLines.join('\n');
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&dt=rm&q=${encodeURIComponent(queryText)}`;

  const response = await fetchWithTimeout(url, {
    headers: { 'Accept': 'application/json' }
  });

  if (!response.ok) {
    throw new Error(`Google Translate HTTP error: ${response.status}`);
  }

  const data = await response.json();
  if (!data || !Array.isArray(data[0])) {
    throw new Error('Invalid translation response format');
  }

  const detectedLang = typeof data[2] === 'string' ? data[2].toLowerCase().trim() : '';

  // 1. Extract translations preserving exact line boundaries
  const fullTranslated = data[0]
    .filter(item => Array.isArray(item) && typeof item[0] === 'string')
    .map(item => item[0])
    .join('');

  const translatedLines = fullTranslated.split(/\r?\n/).map(s => s.trim());
  if (translatedLines.length !== lines.length) {
    throw new Error(`Line count mismatch: expected ${lines.length}, got ${translatedLines.length}`);
  }

  // 2. Extract Romanizations preserving exact line boundaries
  const romajiRaw = extractRomajiFromPayload(data[0]);
  const romajiSplit = romajiRaw ? romajiRaw.split(/\r?\n/).map(s => s.trim()) : [];
  const hasAlignedRomaji = romajiSplit.length === lines.length;

  // 3. Map to lines
  const map = {};
  for (let idx = 0; idx < lines.length; idx++) {
    const orig = lines[idx];
    let trans = translatedLines[idx] || '';
    let romaji = hasAlignedRomaji ? (romajiSplit[idx] || '') : '';

    if (shouldSkipTranslation(orig, trans, detectedLang, targetLang, lines.length > 1)) {
      trans = '';
    }

    // Only genuine Japanese lines receive Japanese pronunciation
    if (!isJapaneseText(orig, detectedLang)) {
      romaji = '';
    }

    const hiragana = romaji ? romajiToHiragana(romaji, orig) : '';

    map[orig] = {
      translation: trans,
      pronunciation: hiragana,
      romaji: romaji,
      detectedLang: detectedLang
    };
  }

  return map;
}

/**
 * Single line fallback
 */
async function fetchSingleGoogle(text, targetLang) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&dt=rm&q=${encodeURIComponent(text)}`;
  const response = await fetchWithTimeout(url);
  if (!response.ok) throw new Error(`HTTP error: ${response.status}`);
  const data = await response.json();

  const detectedLang = typeof data[2] === 'string' ? data[2].toLowerCase().trim() : '';
  let translation = '';
  let romaji = '';
  let pronunciation = '';

  if (data && Array.isArray(data[0])) {
    translation = data[0]
      .filter(item => Array.isArray(item) && typeof item[0] === 'string')
      .map(item => item[0])
      .join('')
      .trim();
    romaji = extractRomajiFromPayload(data[0]).trim();
  }

  if (shouldSkipTranslation(text, translation, detectedLang, targetLang, false)) {
    translation = '';
  }

  // Only genuine Japanese lines receive Japanese pronunciation
  if (!isJapaneseText(text, detectedLang)) {
    romaji = '';
  }

  if (romaji) {
    pronunciation = romajiToHiragana(romaji, text);
  }

  return { translation, pronunciation, romaji, detectedLang };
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
 * Check if detected source language matches target language
 */
function isSameLanguage(sourceLang, targetLang) {
  if (!sourceLang || !targetLang) return false;
  const s = sourceLang.toLowerCase().trim();
  const t = targetLang.toLowerCase().trim();
  if (s === t) return true;

  if (s.startsWith('zh') && t.startsWith('zh')) {
    if (s === 'zh' || t === 'zh') return true;
    const isS_Simp = s.includes('cn') || s.includes('hans') || s.includes('sg');
    const isT_Simp = t.includes('cn') || t.includes('hans') || t.includes('sg');
    const isS_Trad = s.includes('tw') || s.includes('hk') || s.includes('hant') || s.includes('mo');
    const isT_Trad = t.includes('tw') || t.includes('hk') || t.includes('hant') || t.includes('mo');
    if (isS_Simp && isT_Simp) return true;
    if (isS_Trad && isT_Trad) return true;
    return false;
  }

  const sPrefix = s.split(/[-_]/)[0];
  const tPrefix = t.split(/[-_]/)[0];
  return Boolean(sPrefix && sPrefix === tPrefix);
}

/**
 * Detect whether a line should receive Japanese pronunciation.
 * Only genuine Japanese lines (containing Kana, or containing Kanji when detectedLang === 'ja')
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
 * High-accuracy Romaji to Hiragana Converter (with embedded English word preservation)
 */
const ROMAJI_TO_HIRAGANA_MAP = {
  'tcha': 'っちゃ', 'tchi': 'っち', 'tchu': 'っちゅ', 'tche': 'っちぇ', 'tcho': 'っちょ',
  'kya': 'きゃ', 'kyu': 'きゅ', 'kyo': 'きょ',
  'sha': 'しゃ', 'shu': 'しゅ', 'she': 'しぇ', 'sho': 'しょ',
  'cha': 'ちゃ', 'chu': 'ちゅ', 'che': 'ちぇ', 'cho': 'ちょ',
  'nya': 'にゃ', 'nyu': 'にゅ', 'nyo': 'にょ',
  'hya': 'ひゃ', 'hyu': 'ひゅ', 'hyo': 'ひょ',
  'mya': 'みゃ', 'myu': 'みゅ', 'myo': 'みょ',
  'rya': 'りゃ', 'ryu': 'りゅ', 'ryo': 'りょ',
  'gya': 'ぎゃ', 'gyu': 'ぎゅ', 'gyo': 'ぎょ',
  'jya': 'じゃ', 'jyu': 'じゅ', 'jye': 'じぇ', 'jyo': 'じょ',
  'bya': 'びゃ', 'byu': 'びゅ', 'byo': 'びょ',
  'pya': 'ぴゃ', 'pyu': 'ぴゅ', 'pyo': 'ぴょ',
  'thi': 'てぃ', 'dhi': 'でぃ', 'dyu': 'でゅ', 'tyu': 'ちゅ', 'fyu': 'ふゅ',
  'tsa': 'つぁ', 'tsi': 'つぃ', 'tse': 'つぇ', 'tso': 'つぉ',
  'shi': 'し', 'chi': 'ち', 'tsu': 'つ',
  'ja': 'じゃ', 'ju': 'じゅ', 'je': 'じぇ', 'jo': 'じょ',
  'fu': 'ふ',
  'ka': 'か', 'ki': 'き', 'ku': 'く', 'ke': 'け', 'ko': 'こ',
  'sa': 'さ', 'si': 'し', 'su': 'す', 'se': 'せ', 'so': 'そ',
  'ta': 'た', 'ti': 'ち', 'tu': 'つ', 'te': 'て', 'to': 'と',
  'na': 'な', 'ni': 'に', 'nu': 'ぬ', 'ne': 'ね', 'no': 'の',
  'ha': 'は', 'hi': 'ひ', 'hu': 'ふ', 'he': 'へ', 'ho': 'ほ',
  'ma': 'ま', 'mi': 'み', 'mu': 'む', 'me': 'め', 'mo': 'も',
  'ya': 'や', 'yu': 'ゆ', 'yo': 'よ',
  'ra': 'ら', 'ri': 'り', 'ru': 'る', 're': 'れ', 'ro': 'ろ',
  'wa': 'わ', 'wi': 'うぃ', 'we': 'うぇ', 'wo': 'を',
  'ga': 'が', 'gi': 'ぎ', 'gu': 'ぐ', 'ge': 'げ', 'go': 'ご',
  'za': 'ざ', 'zi': 'じ', 'zu': 'ず', 'ze': 'ぜ', 'zo': 'ぞ', 'ji': 'じ',
  'da': 'だ', 'di': 'ぢ', 'du': 'づ', 'de': 'で', 'do': 'ど',
  'ba': 'ば', 'bi': 'び', 'bu': 'ぶ', 'be': 'べ', 'bo': 'ぼ',
  'pa': 'ぱ', 'pi': 'ぴ', 'pu': 'ぷ', 'pe': 'ぺ', 'po': 'ぽ',
  'va': 'ゔぁ', 'vi': 'ゔぃ', 'vu': 'ゔ', 've': 'ゔぇ', 'vo': 'ゔぉ',
  'fa': 'ふぁ', 'fi': 'ふぃ', 'fe': 'ふぇ', 'fo': 'ふぉ',
  'a': 'あ', 'i': 'い', 'u': 'う', 'e': 'え', 'o': 'お',
  'n': 'ん'
};

function convertRomajiWord(word) {
  const str = word
    .replace(/ō/gi, 'ou')
    .replace(/ū/gi, 'uu')
    .replace(/ā/gi, 'aa')
    .replace(/ī/gi, 'ii')
    .replace(/ē/gi, 'ee')
    .toLowerCase();

  let res = '';
  let i = 0;
  while (i < str.length) {
    // Handle Hepburn syllabic n separator (e.g. kin'en -> きんえん, kon'ya -> こんや)
    if (str[i] === 'n' && (str[i + 1] === "'" || str[i + 1] === '’')) {
      res += 'ん';
      i += 2;
      continue;
    }

    if (i + 1 < str.length && str[i] === str[i + 1] && /[a-z]/i.test(str[i]) && !'aeioun'.includes(str[i])) {
      res += 'っ';
      i++;
      continue;
    }

    const sub4 = str.slice(i, i + 4);
    if (ROMAJI_TO_HIRAGANA_MAP[sub4]) {
      res += ROMAJI_TO_HIRAGANA_MAP[sub4];
      i += 4;
      continue;
    }
    const sub3 = str.slice(i, i + 3);
    if (ROMAJI_TO_HIRAGANA_MAP[sub3]) {
      res += ROMAJI_TO_HIRAGANA_MAP[sub3];
      i += 3;
      continue;
    }
    const sub2 = str.slice(i, i + 2);
    if (ROMAJI_TO_HIRAGANA_MAP[sub2]) {
      res += ROMAJI_TO_HIRAGANA_MAP[sub2];
      i += 2;
      continue;
    }
    const sub1 = str[i];
    if (ROMAJI_TO_HIRAGANA_MAP[sub1]) {
      res += ROMAJI_TO_HIRAGANA_MAP[sub1];
      i += 1;
      continue;
    }
    res += str[i];
    i++;
  }
  return res;
}

function romajiToHiragana(text, origText = '') {
  if (!text) return '';

  // Collect English/ASCII words present verbatim in the original line so they are not mangled into kana
  const preservedAsciiWords = new Set();
  if (origText) {
    const matches = origText.match(/[a-zA-Z][a-zA-Z'’-]*/g);
    if (matches) {
      for (const m of matches) {
        preservedAsciiWords.add(m.toLowerCase());
      }
    }
  }

  return text.replace(/[a-zA-ZōūāīēŌŪĀĪĒ'’]+/g, (token) => {
    if (preservedAsciiWords.has(token.toLowerCase())) {
      return token;
    }
    return convertRomajiWord(token);
  });
}

/**
 * Clear all translation caches
 */
async function clearAllCache() {
  lrcMemoryCache.clear();
  await clearTranslationCache();
}

async function getCacheStats() {
  const cachedLines = await countTranslationCache();
  return { cachedLines };
}

/**
 * Real-time Album Cover Vibrant Palette Extractor
 * Fetches album art using extension host permissions (bypassing CORS) and extracts genuine color clusters
 */
async function extractPaletteFromUrl(url) {
  if (!url) return null;
  let bitmap = null;
  try {
    const res = await fetchWithTimeout(url, {}, 5000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    if (typeof createImageBitmap === 'function' && typeof OffscreenCanvas === 'function') {
      bitmap = await createImageBitmap(blob);
      const canvas = new OffscreenCanvas(32, 32);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0, 32, 32);
      const imgData = ctx.getImageData(0, 0, 32, 32).data;
      return quantizePaletteFromPixels(imgData);
    }
  } catch (err) {
    console.warn('[SLT] Background palette extraction error:', err);
  } finally {
    if (bitmap && typeof bitmap.close === 'function') {
      bitmap.close();
    }
  }
  return null;
}

function quantizePaletteFromPixels(data) {
  const sectors = Array.from({ length: 12 }, (_, i) => ({
    sector: i,
    centerHue: i * 30 + 15,
    count: 0,
    totalSat: 0,
    totalLight: 0,
    r: 0, g: 0, b: 0
  }));

  let totalVibrant = 0;

  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const hsl = rgbToHsl(r, g, b);
    if (hsl.l < 0.08 || hsl.l > 0.94) continue;
    if (hsl.s < 0.10) continue; // skip washed-out neutrals

    const secIdx = Math.floor(hsl.h / 30) % 12;
    const sec = sectors[secIdx];
    sec.count++;
    sec.totalSat += hsl.s;
    sec.totalLight += hsl.l;
    sec.r += r;
    sec.g += g;
    sec.b += b;
    totalVibrant++;
  }

  // Low-saturation / Monochrome / Ice / White / Grey / Dark cover fallback
  if (totalVibrant < 20) {
    return {
      baseColor: '#121018',
      blob1: 'rgba(192, 132, 252, 0.78)',
      blob2: 'rgba(244, 114, 182, 0.68)',
      blob3: 'rgba(96, 165, 250, 0.65)',
      blob4: 'rgba(148, 163, 184, 0.58)',
      isMonochrome: true
    };
  }

  // Score each vibrant sector
  const scored = sectors.filter(s => s.count > 0).map(s => {
    const avgSat = s.totalSat / s.count;
    const avgLight = s.totalLight / s.count;
    const lightFactor = 1 - Math.abs(avgLight - 0.5) * 1.1;
    return {
      hue: Math.round(s.centerHue),
      sat: avgSat,
      light: avgLight,
      score: s.count * Math.pow(avgSat, 1.4) * Math.max(0.2, lightFactor),
      r: Math.round(s.r / s.count),
      g: Math.round(s.g / s.count),
      b: Math.round(s.b / s.count)
    };
  }).sort((a, b) => b.score - a.score);

  const primary = scored[0];
  let secondary = scored.find(s => Math.abs(s.hue - primary.hue) >= 30 && Math.abs(s.hue - primary.hue) <= 330);
  if (!secondary) {
    const secHue = (primary.hue + 40) % 360;
    const secRgb = hslToRgb(secHue, primary.sat * 0.9, primary.light);
    secondary = { hue: secHue, sat: primary.sat * 0.9, light: primary.light, ...secRgb };
  }

  let tertiary = scored.find(s =>
    Math.abs(s.hue - primary.hue) >= 25 &&
    Math.abs(s.hue - secondary.hue) >= 25
  );
  if (!tertiary) {
    const tertHue = (primary.hue + 160) % 360;
    const tertRgb = hslToRgb(tertHue, primary.sat * 0.85, 0.55);
    tertiary = { hue: tertHue, sat: primary.sat * 0.85, light: 0.55, ...tertRgb };
  }

  let quaternary = scored.find(s =>
    s !== primary && s !== secondary && s !== tertiary && s.score > primary.score * 0.1
  );
  if (!quaternary) {
    const quatHue = (secondary.hue + 60) % 360;
    const quatRgb = hslToRgb(quatHue, primary.sat * 0.75, 0.48);
    quaternary = { hue: quatHue, sat: primary.sat * 0.75, light: 0.48, ...quatRgb };
  }

  const baseSat = Math.max(35, Math.min(Math.round(primary.sat * 100), 65));
  const baseColor = `hsl(${primary.hue}, ${baseSat}%, 16%)`;
  const blob1 = `rgba(${primary.r}, ${primary.g}, ${primary.b}, 0.88)`;
  const blob2 = `rgba(${secondary.r}, ${secondary.g}, ${secondary.b}, 0.82)`;
  const blob3 = `rgba(${tertiary.r}, ${tertiary.g}, ${tertiary.b}, 0.78)`;
  const blob4 = `rgba(${quaternary.r}, ${quaternary.g}, ${quaternary.b}, 0.72)`;

  return { baseColor, blob1, blob2, blob3, blob4, primaryHsl: { h: primary.hue, s: primary.sat, l: primary.light } };
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0, l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r: h = ((g - b) / d + (g < b ? 6 : 0)) / 6; break;
      case g: h = ((b - r) / d + 2) / 6; break;
      case b: h = ((r - g) / d + 4) / 6; break;
    }
  }
  return { h: Math.round(h * 360), s, l };
}

function hslToRgb(h, s, l) {
  let r, g, b;
  h = h / 360;
  if (s === 0) {
    r = g = b = l;
  } else {
    const hue2rgb = (p, q, t) => {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hue2rgb(p, q, h + 1 / 3);
    g = hue2rgb(p, q, h);
    b = hue2rgb(p, q, h - 1 / 3);
  }
  return { r: Math.round(r * 255), g: Math.round(g * 255), b: Math.round(b * 255) };
}

// ==========================================================================
// Multi-Source Synced Lyrics Integration (NetEase -> QQ Music -> LRCLIB)
// ==========================================================================
// ponytail: in-memory cache resets when MV3 SW idles out; bounded to 100 tracks to avoid leaks
const lrcMemoryCache = new Map();

function setLrcMemoryCache(key, value) {
  if (lrcMemoryCache.has(key)) {
    lrcMemoryCache.delete(key);
  } else if (lrcMemoryCache.size >= LRC_CACHE_MAX_ENTRIES) {
    const oldestKey = lrcMemoryCache.keys().next().value;
    if (oldestKey !== undefined) lrcMemoryCache.delete(oldestKey);
  }
  lrcMemoryCache.set(key, value);
}

/**
 * Decode UTF-8 Base64 safely (avoids Latin-1 mojibake from raw atob)
 */
function decodeBase64Utf8(b64) {
  const binary = atob(b64);
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
  return new TextDecoder('utf-8').decode(bytes);
}

/**
 * Decode common HTML entities returned by QQ Music lyrics API
 */
function decodeHtmlEntities(str) {
  if (!str || typeof str !== 'string') return str || '';
  const named = {
    '&apos;': "'",
    '&quot;': '"',
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&nbsp;': ' '
  };
  return str
    .replace(/&(?:apos|quot|amp|lt|gt|nbsp);/g, m => named[m] || m)
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
}

/**
 * Detect whether LRC content represents an instrumental / no-lyrics placeholder
 * (e.g. NetEase "[99:00.00]纯音乐，请欣赏" or nolyric: true)
 */
function isInstrumentalLrc(lrcText, instrumentalFlag = false) {
  if (instrumentalFlag) return true;
  if (!lrcText || typeof lrcText !== 'string') return true;

  const placeholderRegex = /^(?:纯音乐|純音樂|此歌曲为没有填词的纯音乐|此歌曲為沒有填詞的純音樂|该歌曲为纯音乐|該歌曲為純音樂|暂无歌词|暫無歌詞|没有歌词|沒有歌詞|instrumental|no lyrics|pure music)/i;
  const creditRegex = /^(?:作词|作詞|作曲|编曲|編曲|制作人|製作人|混音|母带|母帶|录音|錄音|监制|監製|出品|演唱|歌手|词|詞|曲|Lyricist|Composer|Arranger|Producer)\s*[:：]/i;

  const meaningfulLines = lrcText
    .split(/\r?\n/)
    .map(line => line.replace(/\[\d{1,2}:\d{1,2}(?:\.\d{1,3})?\]/g, '').trim())
    .filter(line => {
      if (!line) return false;
      if (/^\[(?:ti|ar|al|by|offset|re|ve):/i.test(line)) return false;
      if (creditRegex.test(line)) return false;
      if (placeholderRegex.test(line)) return false;
      if (/纯音乐[，,\s]*请欣赏|純音樂[，,\s]*請欣賞|没有填词的纯音乐|沒有填詞的純音樂/i.test(line)) return false;
      return true;
    });

  return meaningfulLines.length === 0;
}

/**
 * Clean track title and artist by removing Spotify parenthetical extras e.g. " - Remastered 2011", "(feat. XYZ)"
 */
function sanitizeTrackQuery(str) {
  if (!str) return '';
  return str
    .replace(/\s*-\s*(?:remastered|remaster|live|mono|stereo|bonus track|deluxe|radio edit|edit|instrumental).*$/i, '')
    .replace(/\s*\(.*?(?:remaster|live|feat\.|version|deluxe|mono|stereo|edit).*?\)/gi, '')
    .replace(/\s*\[.*?(?:remaster|live|feat\.|version|deluxe|mono|stereo|edit).*?\]/gi, '')
    .trim();
}

function matchesArtist(songArtist, targetArtist) {
  if (!songArtist || !targetArtist) return true;
  const s = songArtist.toLowerCase().replace(/[\s\p{P}]/gu, '');
  const t = targetArtist.toLowerCase().replace(/[\s\p{P}]/gu, '');
  return s.includes(t) || t.includes(s);
}

/**
 * Score candidate songs by artist match and duration proximity to avoid Live/Remix/TV-size mismatches
 */
function pickBestSongCandidate(songs, cleanArtist, targetDurationSec, getArtist, getDurationSec) {
  if (!Array.isArray(songs) || songs.length === 0) return null;
  let bestSong = songs[0];
  let bestScore = -Infinity;

  for (let idx = 0; idx < songs.length; idx++) {
    const song = songs[idx];
    let score = (songs.length - idx) * 0.5; // slight preference for higher search rank

    if (cleanArtist) {
      const ar = getArtist(song);
      if (matchesArtist(ar, cleanArtist)) {
        score += 10;
      }
    }

    const durSec = getDurationSec(song);
    if (targetDurationSec > 0 && durSec > 0) {
      const diff = Math.abs(durSec - targetDurationSec);
      if (diff <= 3) score += 12;
      else if (diff <= 7) score += 8;
      else if (diff <= 15) score += 3;
      else if (diff > 30) score -= 6;
    }

    if (score > bestScore) {
      bestScore = score;
      bestSong = song;
    }
  }

  return bestSong;
}

/**
 * 1. NetEase Cloud Music (网易云音乐) Provider
 * Referer/Origin headers are injected via declarativeNetRequest (rules/headers.json).
 */
async function fetchFromNetease(cleanTrack, cleanArtist, duration) {
  if (!cleanTrack) return null;
  const query = `${cleanTrack} ${cleanArtist}`.trim();

  try {
    const searchUrl = 'https://music.163.com/api/cloudsearch/pc';
    const body = new URLSearchParams({
      s: query,
      type: '1',
      limit: '8',
      offset: '0'
    });

    const searchRes = await fetchWithTimeout(searchUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: body.toString()
    });

    if (searchRes.status !== 200) return null;
    const searchData = await searchRes.json();
    const songs = searchData?.result?.songs;
    if (!Array.isArray(songs) || songs.length === 0) return null;

    const bestSong = pickBestSongCandidate(
      songs,
      cleanArtist,
      Number(duration) || 0,
      s => (s.ar ? s.ar.map(a => a.name).join(' ') : ''),
      s => (s.dt ? s.dt / 1000 : 0)
    );

    const songId = bestSong?.id;
    if (!songId) return null;

    const lyricUrl = `https://music.163.com/api/song/lyric?os=pc&id=${songId}&lv=-1&kv=-1&tv=-1`;
    const lyricRes = await fetchWithTimeout(lyricUrl);

    if (lyricRes.status !== 200) return null;
    const lyricData = await lyricRes.json();
    const lrc = lyricData?.lrc?.lyric;
    const instrumental = isInstrumentalLrc(lrc, !!lyricData?.nolyric || !!lyricData?.uncollected);

    let coverUrl = bestSong.al?.picUrl || bestSong.album?.picUrl || null;
    if (coverUrl && coverUrl.startsWith('http://')) {
      coverUrl = 'https://' + coverUrl.slice(7);
    }

    if (instrumental || !lrc || typeof lrc !== 'string') {
      return {
        source: 'netease',
        sourceName: '网易云音乐',
        syncedLyrics: null,
        plainLyrics: null,
        transLyrics: null,
        instrumental: true,
        trackName: bestSong.name || cleanTrack,
        artistName: bestSong.ar?.[0]?.name || cleanArtist,
        songId,
        coverUrl
      };
    }

    const hasTimestamps = /\[\d{1,2}:\d{1,2}/.test(lrc);
    return {
      source: 'netease',
      sourceName: '网易云音乐',
      syncedLyrics: hasTimestamps ? lrc : null,
      plainLyrics: lrc,
      transLyrics: lyricData?.tlyric?.lyric || null,
      instrumental: false,
      trackName: bestSong.name || cleanTrack,
      artistName: bestSong.ar?.[0]?.name || cleanArtist,
      songId,
      coverUrl
    };
  } catch (e) {
    console.warn('[SLT NetEase Fetch Error]:', e);
    return null;
  }
}

/**
 * 2. QQ Music (QQ音乐) Provider
 * Referer/Origin headers are injected via declarativeNetRequest (rules/headers.json).
 */
async function fetchFromQQ(cleanTrack, cleanArtist, duration) {
  if (!cleanTrack) return null;
  const query = `${cleanTrack} ${cleanArtist}`.trim();

  try {
    const searchUrl = `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?p=1&n=8&w=${encodeURIComponent(query)}&format=json`;
    const searchRes = await fetchWithTimeout(searchUrl);

    if (searchRes.status !== 200) return null;
    const searchData = await searchRes.json();
    const list = searchData?.data?.song?.list;
    if (!Array.isArray(list) || list.length === 0) return null;

    const bestSong = pickBestSongCandidate(
      list,
      cleanArtist,
      Number(duration) || 0,
      s => (s.singer ? s.singer.map(a => a.name).join(' ') : ''),
      s => Number(s.interval) || 0
    );

    const songmid = bestSong?.songmid;
    if (!songmid) return null;

    const lyricUrl = `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(songmid)}&format=json&nobase64=1`;
    const lyricRes = await fetchWithTimeout(lyricUrl);

    if (lyricRes.status !== 200) return null;
    const lyricData = await lyricRes.json();
    let lrc = lyricData?.lyric;
    if (!lrc || typeof lrc !== 'string') return null;

    if (!lrc.includes('[00:') && !lrc.includes('\n')) {
      try {
        lrc = decodeBase64Utf8(lrc);
      } catch (e) {}
    }
    lrc = decodeHtmlEntities(lrc);

    let trans = lyricData?.trans || null;
    if (trans && typeof trans === 'string') {
      if (!trans.includes('[00:') && !trans.includes('\n')) {
        try {
          trans = decodeBase64Utf8(trans);
        } catch (e) {}
      }
      trans = decodeHtmlEntities(trans);
    }

    const instrumental = isInstrumentalLrc(lrc, false);
    const hasTimestamps = !instrumental && /\[\d{1,2}:\d{1,2}/.test(lrc);
    const coverUrl = bestSong.albummid ? `https://y.gtimg.cn/music/photo_new/T002R800x800M000${bestSong.albummid}.jpg` : null;
    return {
      source: 'qq',
      sourceName: 'QQ音乐',
      syncedLyrics: hasTimestamps ? lrc : null,
      plainLyrics: instrumental ? null : lrc,
      transLyrics: instrumental ? null : trans,
      instrumental,
      trackName: bestSong.songname || cleanTrack,
      artistName: bestSong.singer?.[0]?.name || cleanArtist,
      songId: songmid,
      coverUrl
    };
  } catch (e) {
    console.warn('[SLT QQ Music Fetch Error]:', e);
    return null;
  }
}

/**
 * 3. LRCLIB (全球开源歌词库) Provider
 */
async function fetchFromLrclib(cleanTrack, cleanArtist, duration) {
  const userAgent = 'SpotifyLyricsTranslator/1.4.2 (https://github.com)';

  async function fetchJson(url) {
    try {
      const res = await fetchWithTimeout(url, { headers: { 'User-Agent': userAgent } });
      if (res.status === 200) return await res.json();
    } catch (e) {}
    return null;
  }

  let queryUrl = `https://lrclib.net/api/get?track_name=${encodeURIComponent(cleanTrack)}&artist_name=${encodeURIComponent(cleanArtist)}`;
  if (duration && Number(duration) > 0) {
    queryUrl += `&duration=${Math.round(Number(duration))}`;
  }

  let data = await fetchJson(queryUrl);

  if (!data) {
    const searchUrl = `https://lrclib.net/api/search?q=${encodeURIComponent(cleanTrack + ' ' + cleanArtist)}`;
    const searchResults = await fetchJson(searchUrl);
    if (Array.isArray(searchResults) && searchResults.length > 0) {
      const targetDur = Number(duration) || 0;
      const synced = searchResults.filter(r => r.syncedLyrics);
      const pool = synced.length > 0 ? synced : searchResults;
      data = pickBestSongCandidate(
        pool,
        cleanArtist,
        targetDur,
        r => r.artistName || '',
        r => Number(r.duration) || 0
      );
    }
  }

  if (!data) return null;

  const instrumental = isInstrumentalLrc(data.syncedLyrics || data.plainLyrics, !!data.instrumental);

  return {
    source: 'lrclib',
    sourceName: 'LRCLIB (开源)',
    syncedLyrics: instrumental ? null : (data.syncedLyrics || null),
    plainLyrics: instrumental ? null : (data.plainLyrics || null),
    transLyrics: null,
    instrumental,
    trackName: data.trackName || cleanTrack,
    artistName: data.artistName || cleanArtist
  };
}

/**
 * Multi-Source Cascading Search Engine (Folia-Major Strategy: NetEase -> QQ -> LRCLIB)
 */
async function handleFetchLrcLyrics(rawTrackName, rawArtistName, duration, preferredSource) {
  if (!rawTrackName) return null;

  const trackName = (rawTrackName || '').trim();
  const artistName = (rawArtistName || '').trim();
  const cleanTrack = sanitizeTrackQuery(trackName);
  const cleanArtist = sanitizeTrackQuery(artistName);

  const source = preferredSource || 'auto';
  const cacheKey = `${trackName}___${artistName}___${source}`;
  if (lrcMemoryCache.has(cacheKey)) {
    return lrcMemoryCache.get(cacheKey);
  }

  let result = null;

  if (source === 'netease') {
    result = await fetchFromNetease(cleanTrack, cleanArtist, duration);
  } else if (source === 'qq') {
    result = await fetchFromQQ(cleanTrack, cleanArtist, duration);
  } else if (source === 'lrclib') {
    result = await fetchFromLrclib(cleanTrack, cleanArtist, duration);
  } else {
    // Folia-Major Strategy: NetEase -> QQ Music -> LRCLIB
    const neteaseResult = await fetchFromNetease(cleanTrack, cleanArtist, duration);
    result = neteaseResult;
    let fallbackCoverUrl = neteaseResult?.coverUrl || null;

    if (!result || !result.syncedLyrics) {
      const qqResult = await fetchFromQQ(cleanTrack, cleanArtist, duration);
      if (!fallbackCoverUrl && qqResult?.coverUrl) {
        fallbackCoverUrl = qqResult.coverUrl;
      }
      if (qqResult && qqResult.syncedLyrics) {
        result = qqResult;
      } else if (!result && qqResult) {
        result = qqResult;
      }
    }
    if (!result || !result.syncedLyrics) {
      const lrcResult = await fetchFromLrclib(cleanTrack, cleanArtist, duration);
      if (lrcResult && lrcResult.syncedLyrics) {
        result = lrcResult;
      } else if (!result && lrcResult) {
        result = lrcResult;
      }
    }
    if (result && !result.coverUrl && fallbackCoverUrl) {
      result.coverUrl = fallbackCoverUrl;
    }
  }

  if (!result) {
    // Do NOT cache 'none' so transient network hiccups can recover on retry
    return {
      source: 'none',
      sourceName: '未找到匹配歌词',
      syncedLyrics: null,
      plainLyrics: null,
      transLyrics: null,
      instrumental: false,
      trackName,
      artistName
    };
  }

  setLrcMemoryCache(cacheKey, result);
  return result;
}

/**
 * Handle manual lyrics search or force provider switch
 */
async function handleManualLyricsSearch(rawTrackName, rawArtistName, duration, source) {
  const trackName = (rawTrackName || '').trim();
  const artistName = (rawArtistName || '').trim();
  const prefix = `${trackName}___${artistName}___`;
  for (const k of [...lrcMemoryCache.keys()]) {
    if (k.startsWith(prefix)) {
      lrcMemoryCache.delete(k);
    }
  }
  return await handleFetchLrcLyrics(trackName, artistName, duration, source);
}
