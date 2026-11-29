(function () {
  'use strict';

  const SEARCH_ENGINES = {
    google: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}`,
    ddg: (q) => `https://duckduckgo.com/?q=${encodeURIComponent(q)}`,
    bing: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}`
  };

  function resolveInputToUrl(raw, engine) {
    const text = (raw || '').trim();
    if (!text) return null;
    if (/^https?:\/\//i.test(text)) return text;
    if (!/\s/.test(text) && /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/.*)?$/i.test(text)) {
      return 'https://' + text;
    }
    const builder = SEARCH_ENGINES[engine] || SEARCH_ENGINES.ddg;
    return builder(text);
  }

  const tabsContainer = document.getElementById('tabsContainer');
  const newTabBtn = document.getElementById('newTabBtn');
  const backBtn = document.getElementById('backBtn');
  const forwardBtn = document.getElementById('forwardBtn');
  const reloadBtn = document.getElementById('reloadBtn');
  const homeBtn = document.getElementById('homeBtn');
  const addressForm = document.getElementById('addressForm');
  const addressInput = document.getElementById('addressInput');
  const engineSelect = document.getElementById('engineSelect');
  const fullscreenBtn = document.getElementById('fullscreenBtn');
  const homeScreen = document.getElementById('homeScreen');
  const homeSearchForm = document.getElementById('homeSearchForm');
  const homeSearchInput = document.getElementById('homeSearchInput');
  const suggestionsList = document.getElementById('suggestionsList');
  const luckyBtn = document.getElementById('luckyBtn');
  const iframesContainer = document.getElementById('iframesContainer');
  const errorBanner = document.getElementById('errorBanner');

  let swReadyPromise = null;
  let activeApiBase = '';
  let nextTabId = 1;
  const tabs = [];
  let activeTabId = null;

  async function pingBare(origin, timeoutMs = 2000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(origin.replace(/\/$/, '') + '/bare/', { signal: ctrl.signal });
      clearTimeout(timer);
      return r.ok;
    } catch {
      clearTimeout(timer);
      return false;
    }
  }

  async function pickBestBackend() {
    let cloudUrl = '';
    try {
      const cfg = await fetch('/backends.json', { cache: 'no-store' }).then((r) => r.json());
      if (cfg && typeof cfg.cloudUrl === 'string') {
        cloudUrl = cfg.cloudUrl.trim().replace(/\/$/, '');
      }
    } catch {
      // fallback to same origin
    }

    // Single-server mode (local PC or running directly on cloud host)
    if (!cloudUrl) {
      activeApiBase = '';
      return location.origin + '/bare/';
    }

    // Hybrid mode: check if Home PC is online first, otherwise fall back to Cloud
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      const info = await fetch(cloudUrl + '/api/backends', { signal: ctrl.signal }).then((r) => r.json());
      clearTimeout(timer);

      if (info && info.homeUrl) {
        const homeAlive = await pingBare(info.homeUrl, 2000);
        if (homeAlive) {
          activeApiBase = info.homeUrl.replace(/\/$/, '');
          return activeApiBase + '/bare/';
        }
      }
    } catch {
      // cloud discovery failed or home offline; fall through to cloudUrl
    }

    activeApiBase = cloudUrl;
    return cloudUrl + '/bare/';
  }

  async function initProxyEngine() {
    if (!('serviceWorker' in navigator)) {
      throw new Error('Service Workers require HTTPS or localhost.');
    }

    const bareUrl = await pickBestBackend();
    const connection = new BareMux.BareMuxConnection('/baremux/worker.js');
    await connection.setTransport('/baremod/index.mjs', [bareUrl]);

    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;

    // Wait until this page is controlled by the service worker
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        const done = () => resolve();
        navigator.serviceWorker.addEventListener('controllerchange', done, { once: true });
        if (reg.active) setTimeout(done, 400);
      });
    }
  }

  swReadyPromise = initProxyEngine().catch((err) => {
    errorBanner.textContent = 'Proxy setup failed: ' + err.message;
    errorBanner.hidden = false;
    throw err;
  });

  function getActiveTab() {
    return tabs.find((t) => t.id === activeTabId) || null;
  }

  function decodeFrameUrl(pathname) {
    if (!pathname || !pathname.startsWith(__uv$config.prefix)) return null;
    try {
      const encoded = pathname.slice(__uv$config.prefix.length);
      return __uv$config.decodeUrl(encoded);
    } catch {
      return null;
    }
  }

  function createTab(initialUrl) {
    const id = nextTabId++;
    const iframe = document.createElement('iframe');
    iframe.className = 'proxy-frame';
    iframe.setAttribute('allow', 'autoplay; fullscreen; clipboard-read; clipboard-write; encrypted-media; picture-in-picture');
    iframe.setAttribute('allowfullscreen', '');
    iframesContainer.appendChild(iframe);

    const tab = {
      id,
      title: 'New Tab',
      url: null,
      iframe
    };

    iframe.addEventListener('load', () => syncTabFromIframe(tab));

    tabs.push(tab);
    switchTab(id);

    if (initialUrl) {
      navigateTab(tab, initialUrl);
    }
    return tab;
  }

  function syncTabFromIframe(tab) {
    if (!tab || !tab.url) return;
    try {
      const win = tab.iframe.contentWindow;
      const doc = tab.iframe.contentDocument;
      if (win && win.location && win.location.pathname) {
        const realUrl = decodeFrameUrl(win.location.pathname);
        if (realUrl) tab.url = realUrl;
      }
      if (doc && doc.title) {
        tab.title = doc.title;
      }
    } catch {
      // ignore if inaccessible
    }
    renderTabs();
    if (tab.id === activeTabId && document.activeElement !== addressInput) {
      addressInput.value = tab.url || '';
    }
  }

  function closeTab(id) {
    const idx = tabs.findIndex((t) => t.id === id);
    if (idx === -1) return;
    const [removed] = tabs.splice(idx, 1);
    removed.iframe.remove();

    if (tabs.length === 0) {
      createTab(null);
      return;
    }
    if (activeTabId === id) {
      switchTab(tabs[Math.max(0, idx - 1)].id);
    } else {
      renderTabs();
    }
  }

  function switchTab(id) {
    activeTabId = id;
    for (const t of tabs) {
      t.iframe.classList.toggle('active', t.id === id && Boolean(t.url));
    }
    renderTabs();
    syncToolbar();
  }

  async function navigateTab(tab, realUrl) {
    if (!tab || !realUrl) return;
    try {
      await swReadyPromise;
    } catch {
      return;
    }

    tab.url = realUrl;
    try {
      tab.title = new URL(realUrl).hostname;
    } catch {
      tab.title = 'Loading...';
    }

    const proxied = __uv$config.prefix + __uv$config.encodeUrl(realUrl);
    try {
      if (tab.iframe.contentWindow && tab.iframe.src && tab.iframe.src !== 'about:blank') {
        tab.iframe.contentWindow.location.replace(proxied);
      } else {
        tab.iframe.src = proxied;
      }
    } catch {
      tab.iframe.src = proxied;
    }

    if (tab.id === activeTabId) {
      tab.iframe.classList.add('active');
    }
    renderTabs();
    syncToolbar();
  }

  function goHome(tab) {
    if (!tab) return;
    tab.url = null;
    tab.title = 'New Tab';
    tab.iframe.src = 'about:blank';
    tab.iframe.classList.remove('active');
    renderTabs();
    syncToolbar();
    homeSearchInput.value = '';
    homeSearchInput.focus();
  }

  function renderTabs() {
    tabsContainer.innerHTML = '';
    for (const tab of tabs) {
      const el = document.createElement('div');
      el.className = 'tab' + (tab.id === activeTabId ? ' active' : '');
      el.addEventListener('click', () => switchTab(tab.id));

      const titleSpan = document.createElement('span');
      titleSpan.className = 'tab-title';
      titleSpan.textContent = tab.title || 'New Tab';

      const closeBtn = document.createElement('button');
      closeBtn.className = 'tab-close';
      closeBtn.type = 'button';
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeTab(tab.id);
      });

      el.appendChild(titleSpan);
      el.appendChild(closeBtn);
      tabsContainer.appendChild(el);
    }
  }

  function syncToolbar() {
    const tab = getActiveTab();
    if (!tab) return;
    const showingHome = !tab.url;
    homeScreen.classList.toggle('hidden', !showingHome);
    if (document.activeElement !== addressInput) {
      addressInput.value = tab.url || '';
    }
  }

  // Keep active tab title & URL synced for SPA navigations
  setInterval(() => {
    const tab = getActiveTab();
    if (tab && tab.url) syncTabFromIframe(tab);
  }, 1000);

  newTabBtn.addEventListener('click', () => createTab(null));

  backBtn.addEventListener('click', () => {
    const tab = getActiveTab();
    if (!tab || !tab.url) return;
    try { tab.iframe.contentWindow.history.back(); } catch {}
  });

  forwardBtn.addEventListener('click', () => {
    const tab = getActiveTab();
    if (!tab || !tab.url) return;
    try { tab.iframe.contentWindow.history.forward(); } catch {}
  });

  reloadBtn.addEventListener('click', () => {
    const tab = getActiveTab();
    if (!tab || !tab.url) return;
    try { tab.iframe.contentWindow.location.reload(); } catch { navigateTab(tab, tab.url); }
  });

  homeBtn.addEventListener('click', () => goHome(getActiveTab()));

  addressForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const url = resolveInputToUrl(addressInput.value, engineSelect.value);
    if (url) navigateTab(getActiveTab(), url);
  });

  // Live Google Autocomplete suggestions on the home search bar
  let suggestTimer = null;
  let selectedSuggestIdx = -1;
  let currentSuggestions = [];

  function hideSuggestions() {
    suggestionsList.hidden = true;
    suggestionsList.innerHTML = '';
    currentSuggestions = [];
    selectedSuggestIdx = -1;
  }

  function renderSuggestions(items) {
    currentSuggestions = items;
    selectedSuggestIdx = -1;
    if (!items || items.length === 0) {
      hideSuggestions();
      return;
    }
    suggestionsList.innerHTML = '';
    items.forEach((text) => {
      const li = document.createElement('li');
      li.textContent = text;
      li.addEventListener('mousedown', (e) => {
        e.preventDefault();
        homeSearchInput.value = text;
        hideSuggestions();
        const url = resolveInputToUrl(text, engineSelect.value);
        if (url) navigateTab(getActiveTab(), url);
      });
      suggestionsList.appendChild(li);
    });
    suggestionsList.hidden = false;
  }

  homeSearchInput.addEventListener('input', () => {
    const q = homeSearchInput.value.trim();
    clearTimeout(suggestTimer);
    if (!q || /^https?:\/\//i.test(q)) {
      hideSuggestions();
      return;
    }
    suggestTimer = setTimeout(async () => {
      try {
        const r = await fetch(activeApiBase + '/api/suggest?q=' + encodeURIComponent(q));
        const items = await r.json();
        if (homeSearchInput.value.trim() === q) {
          renderSuggestions(items);
        }
      } catch {
        hideSuggestions();
      }
    }, 150);
  });

  homeSearchInput.addEventListener('keydown', (e) => {
    if (suggestionsList.hidden || currentSuggestions.length === 0) return;
    const lis = suggestionsList.querySelectorAll('li');
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      selectedSuggestIdx = (selectedSuggestIdx + 1) % currentSuggestions.length;
      lis.forEach((li, i) => li.classList.toggle('selected', i === selectedSuggestIdx));
      homeSearchInput.value = currentSuggestions[selectedSuggestIdx];
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      selectedSuggestIdx = (selectedSuggestIdx - 1 + currentSuggestions.length) % currentSuggestions.length;
      lis.forEach((li, i) => li.classList.toggle('selected', i === selectedSuggestIdx));
      homeSearchInput.value = currentSuggestions[selectedSuggestIdx];
    } else if (e.key === 'Escape') {
      hideSuggestions();
    }
  });

  homeSearchInput.addEventListener('blur', () => {
    setTimeout(hideSuggestions, 150);
  });

  homeSearchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    hideSuggestions();
    const url = resolveInputToUrl(homeSearchInput.value, engineSelect.value);
    if (url) navigateTab(getActiveTab(), url);
  });

  if (luckyBtn) {
    luckyBtn.addEventListener('click', () => {
      hideSuggestions();
      const q = homeSearchInput.value.trim();
      const url = q
        ? `https://duckduckgo.com/?q=%5C${encodeURIComponent(q)}`
        : 'https://duckduckgo.com';
      navigateTab(getActiveTab(), url);
    });
  }

  function updateFullscreenButton() {
    const isFs = Boolean(document.fullscreenElement);
    fullscreenBtn.innerHTML = isFs ? '&#x2715;' : '&#x26F6;';
    fullscreenBtn.title = isFs ? 'Exit Fullscreen (Esc)' : 'Toggle Fullscreen';
  }

  fullscreenBtn.addEventListener('click', async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // ignore if browser blocks fullscreen
    }
  });

  document.addEventListener('fullscreenchange', updateFullscreenButton);

  createTab(null);
})();
