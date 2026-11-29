(function () {
  'use strict';

  const XOR_KEY = 0x5a;
  const encoder = new TextEncoder();

  function encodeUrl(rawUrl) {
    const bytes = encoder.encode(String(rawUrl));
    let bin = '';
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i] ^ XOR_KEY);
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  const SEARCH_ENGINES = {
    google: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}`,
    ddg: (q) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
    bing: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}`,
    wiki: (q) => `https://en.wikipedia.org/w/index.php?search=${encodeURIComponent(q)}`
  };

  function resolveInputToUrl(raw, engine) {
    const text = (raw || '').trim();
    if (!text) return null;

    // Explicit protocol
    if (/^https?:\/\//i.test(text)) {
      return text;
    }

    // Looks like a domain (e.g. example.com, sub.domain.co.uk/path) with no spaces
    if (!/\s/.test(text) && /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/.*)?$/i.test(text)) {
      return 'https://' + text;
    }

    // Otherwise treat as search query
    const builder = SEARCH_ENGINES[engine] || SEARCH_ENGINES.google;
    return builder(text);
  }

  // DOM references
  const tabsContainer = document.getElementById('tabsContainer');
  const newTabBtn = document.getElementById('newTabBtn');
  const backBtn = document.getElementById('backBtn');
  const forwardBtn = document.getElementById('forwardBtn');
  const reloadBtn = document.getElementById('reloadBtn');
  const homeBtn = document.getElementById('homeBtn');
  const addressForm = document.getElementById('addressForm');
  const addressInput = document.getElementById('addressInput');
  const engineSelect = document.getElementById('engineSelect');
  const clearSessionBtn = document.getElementById('clearSessionBtn');
  const homeScreen = document.getElementById('homeScreen');
  const homeSearchForm = document.getElementById('homeSearchForm');
  const homeSearchInput = document.getElementById('homeSearchInput');
  const iframesContainer = document.getElementById('iframesContainer');
  const lanBox = document.getElementById('lanBox');
  const lanUrlsEl = document.getElementById('lanUrls');

  let nextTabId = 1;
  const tabs = [];
  let activeTabId = null;

  function getActiveTab() {
    return tabs.find((t) => t.id === activeTabId) || null;
  }

  function createTab(initialUrl) {
    const id = nextTabId++;
    const iframe = document.createElement('iframe');
    iframe.className = 'proxy-frame';
    iframe.setAttribute(
      'sandbox',
      'allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads'
    );
    iframe.dataset.tabId = String(id);
    iframesContainer.appendChild(iframe);

    const tab = {
      id,
      title: 'New Tab',
      url: null,
      history: [],
      historyIndex: -1,
      iframe
    };

    tabs.push(tab);
    switchTab(id);

    if (initialUrl) {
      navigateTab(tab, initialUrl, true);
    }
    return tab;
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
      const next = tabs[Math.max(0, idx - 1)];
      switchTab(next.id);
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

  function navigateTab(tab, realUrl, pushHistory) {
    if (!tab || !realUrl) return;
    tab.url = realUrl;

    if (pushHistory) {
      if (tab.historyIndex < tab.history.length - 1) {
        tab.history = tab.history.slice(0, tab.historyIndex + 1);
      }
      if (tab.history[tab.history.length - 1] !== realUrl) {
        tab.history.push(realUrl);
        tab.historyIndex = tab.history.length - 1;
      }
    }

    try {
      const host = new URL(realUrl).hostname;
      tab.title = host;
    } catch {
      tab.title = 'Loading...';
    }

    const proxyPath = '/x/' + encodeUrl(realUrl);
    // Use location.replace on iframe contentWindow when possible to avoid browser history entries
    try {
      if (tab.iframe.contentWindow && tab.iframe.src) {
        tab.iframe.contentWindow.location.replace(proxyPath);
      } else {
        tab.iframe.src = proxyPath;
      }
    } catch {
      tab.iframe.src = proxyPath;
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
      closeBtn.title = 'Close Tab';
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
    addressInput.value = tab.url || '';
    backBtn.disabled = tab.historyIndex <= 0;
    forwardBtn.disabled = tab.historyIndex >= tab.history.length - 1;
  }

  // Receive navigation/title/new-tab events from proxied iframes
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || typeof data !== 'object') return;

    const sourceTab = tabs.find((t) => t.iframe.contentWindow === event.source);
    if (!sourceTab) return;

    if (data.type === 'proxy:state') {
      if (data.url && data.url !== sourceTab.url) {
        sourceTab.url = data.url;
        if (sourceTab.historyIndex < sourceTab.history.length - 1) {
          sourceTab.history = sourceTab.history.slice(0, sourceTab.historyIndex + 1);
        }
        if (sourceTab.history[sourceTab.history.length - 1] !== data.url) {
          sourceTab.history.push(data.url);
          sourceTab.historyIndex = sourceTab.history.length - 1;
        }
      }
      if (data.title) {
        sourceTab.title = data.title;
      }
      renderTabs();
      if (sourceTab.id === activeTabId) {
        syncToolbar();
      }
    } else if (data.type === 'proxy:open-tab' && data.url) {
      createTab(data.url);
    }
  });

  // Toolbar events
  newTabBtn.addEventListener('click', () => createTab(null));

  backBtn.addEventListener('click', () => {
    const tab = getActiveTab();
    if (!tab || tab.historyIndex <= 0) return;
    tab.historyIndex--;
    navigateTab(tab, tab.history[tab.historyIndex], false);
  });

  forwardBtn.addEventListener('click', () => {
    const tab = getActiveTab();
    if (!tab || tab.historyIndex >= tab.history.length - 1) return;
    tab.historyIndex++;
    navigateTab(tab, tab.history[tab.historyIndex], false);
  });

  reloadBtn.addEventListener('click', () => {
    const tab = getActiveTab();
    if (!tab || !tab.url) return;
    navigateTab(tab, tab.url, false);
  });

  homeBtn.addEventListener('click', () => goHome(getActiveTab()));

  addressForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const url = resolveInputToUrl(addressInput.value, engineSelect.value);
    if (url) {
      navigateTab(getActiveTab(), url, true);
    }
  });

  homeSearchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const url = resolveInputToUrl(homeSearchInput.value, engineSelect.value);
    if (url) {
      navigateTab(getActiveTab(), url, true);
    }
  });

  document.querySelectorAll('.chip[data-url]').forEach((btn) => {
    btn.addEventListener('click', () => {
      navigateTab(getActiveTab(), btn.dataset.url, true);
    });
  });

  clearSessionBtn.addEventListener('click', async () => {
    try {
      await fetch('/api/clear-session', { method: 'POST' });
    } catch {
      // ignore
    }
    while (tabs.length > 0) {
      const t = tabs.pop();
      t.iframe.remove();
    }
    createTab(null);
  });

  // Load LAN URLs so user knows what to type on their other PC
  fetch('/api/info')
    .then((r) => r.json())
    .then((info) => {
      if (info && Array.isArray(info.lanUrls) && info.lanUrls.length > 0) {
        lanUrlsEl.innerHTML = '';
        for (const u of info.lanUrls) {
          const pill = document.createElement('span');
          pill.className = 'lan-url-pill';
          pill.textContent = u;
          lanUrlsEl.appendChild(pill);
        }
        lanBox.hidden = false;
      }
    })
    .catch(() => {});

  // Start with one clean tab
  createTab(null);
})();
