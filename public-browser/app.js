(function () {
  'use strict';

  const tabsContainer = document.getElementById('tabsContainer');
  const newTabBtn = document.getElementById('newTabBtn');
  const backBtn = document.getElementById('backBtn');
  const forwardBtn = document.getElementById('forwardBtn');
  const reloadBtn = document.getElementById('reloadBtn');
  const homeBtn = document.getElementById('homeBtn');
  const addressForm = document.getElementById('addressForm');
  const addressInput = document.getElementById('addressInput');
  const qualityBtn = document.getElementById('qualityBtn');
  const popupBtn = document.getElementById('popupBtn');
  const clearSessionBtn = document.getElementById('clearSessionBtn');
  const statusDot = document.getElementById('statusDot');
  const viewportEl = document.getElementById('viewport');
  const canvas = document.getElementById('screen');
  const ctx = canvas.getContext('2d');
  const overlay = document.getElementById('overlay');

  let ws = null;
  let rendering = false;
  let pendingBlob = null;
  let remoteWidth = 1280;
  let remoteHeight = 720;
  let resizeTimer = null;
  let qualityMode = 'fast';
  let blockPopups = true;

  function send(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  function resolveInputToUrl(raw) {
    const text = (raw || '').trim();
    if (!text) return null;
    if (/^https?:\/\//i.test(text)) return text;
    if (!/\s/.test(text) && /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/.*)?$/i.test(text)) {
      return 'https://' + text;
    }
    return 'https://www.google.com/search?q=' + encodeURIComponent(text);
  }

  function sendResize() {
    const rect = viewportEl.getBoundingClientRect();
    const w = Math.max(400, Math.min(1280, Math.round(rect.width)));
    const h = Math.max(300, Math.min(720, Math.round(rect.height)));
    remoteWidth = w;
    remoteHeight = h;
    canvas.width = w;
    canvas.height = h;
    send({ type: 'resize', width: w, height: h });
  }

  async function drawBlob(blob) {
    if (rendering) {
      pendingBlob = blob;
      return;
    }
    rendering = true;
    try {
      const bitmap = await createImageBitmap(blob);
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        remoteWidth = bitmap.width;
        remoteHeight = bitmap.height;
      }
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      overlay.classList.add('hidden');
    } catch {
      // ignore corrupted frame
    } finally {
      rendering = false;
      if (pendingBlob) {
        const next = pendingBlob;
        pendingBlob = null;
        drawBlob(next);
      }
    }
  }

  function renderTabs(tabs, activeId) {
    tabsContainer.innerHTML = '';
    for (const t of tabs) {
      const el = document.createElement('div');
      el.className = 'tab' + (t.id === activeId ? ' active' : '');
      el.addEventListener('click', () => {
        send({ type: 'switch-tab', id: t.id });
        canvas.focus();
      });

      const title = document.createElement('span');
      title.className = 'tab-title';
      title.textContent = t.title || 'New Tab';

      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'tab-close';
      close.textContent = '×';
      close.addEventListener('click', (e) => {
        e.stopPropagation();
        send({ type: 'close-tab', id: t.id });
      });

      el.appendChild(title);
      el.appendChild(close);
      tabsContainer.appendChild(el);

      if (t.id === activeId && document.activeElement !== addressInput) {
        addressInput.value = t.url || '';
      }
    }
  }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}/ws`);
    ws.binaryType = 'blob';

    statusDot.className = 'status-dot';
    statusDot.title = 'Connecting...';

    ws.onopen = () => {
      statusDot.className = 'status-dot connected';
      statusDot.title = 'Connected';
      sendResize();
    };

    ws.onmessage = (event) => {
      if (event.data instanceof Blob) {
        drawBlob(event.data);
      } else if (typeof event.data === 'string') {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'tabs') {
            renderTabs(msg.tabs || [], msg.activeId);
          }
        } catch {
          // ignore
        }
      }
    };

    ws.onclose = () => {
      statusDot.className = 'status-dot disconnected';
      statusDot.title = 'Reconnecting...';
      overlay.textContent = 'Reconnecting...';
      overlay.classList.remove('hidden');
      setTimeout(connect, 1500);
    };
  }

  // Coordinate mapping from canvas CSS pixels to remote Chrome viewport pixels
  function getCoords(e) {
    const rect = canvas.getBoundingClientRect();
    const scaleX = remoteWidth / rect.width;
    const scaleY = remoteHeight / rect.height;
    return {
      x: Math.round((e.clientX - rect.left) * scaleX),
      y: Math.round((e.clientY - rect.top) * scaleY)
    };
  }

  function getModifiers(e) {
    return (
      (e.altKey ? 1 : 0) |
      (e.ctrlKey ? 2 : 0) |
      (e.metaKey ? 4 : 0) |
      (e.shiftKey ? 8 : 0)
    );
  }

  function getButtonName(btn) {
    if (btn === 2) return 'right';
    if (btn === 1) return 'middle';
    return 'left';
  }

  // Throttle mousemove to ~16fps so clicks/typing stay snappy with low latency
  let lastMoveTs = 0;
  canvas.addEventListener('mousemove', (e) => {
    const now = performance.now();
    if (now - lastMoveTs < 60) return;
    lastMoveTs = now;
    const { x, y } = getCoords(e);
    send({ type: 'mouse', action: 'mouseMoved', x, y, modifiers: getModifiers(e) });
  });

  canvas.addEventListener('mousedown', (e) => {
    canvas.focus();
    const { x, y } = getCoords(e);
    send({
      type: 'mouse',
      action: 'mousePressed',
      x,
      y,
      button: getButtonName(e.button),
      clickCount: e.detail || 1,
      modifiers: getModifiers(e)
    });
  });

  canvas.addEventListener('mouseup', (e) => {
    const { x, y } = getCoords(e);
    send({
      type: 'mouse',
      action: 'mouseReleased',
      x,
      y,
      button: getButtonName(e.button),
      clickCount: e.detail || 1,
      modifiers: getModifiers(e)
    });
  });

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const { x, y } = getCoords(e);
      send({
        type: 'mouse',
        action: 'mouseWheel',
        x,
        y,
        deltaX: Math.round(e.deltaX),
        deltaY: Math.round(e.deltaY),
        modifiers: getModifiers(e)
      });
    },
    { passive: false }
  );

  // Keyboard handling when canvas is focused
  canvas.addEventListener('keydown', (e) => {
    // Allow browser paste (Ctrl+V / Cmd+V) to fire the paste event
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
      return;
    }

    e.preventDefault();
    const modifiers = getModifiers(e);
    const isPrintable = e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;

    if (isPrintable) {
      send({ type: 'key', action: 'insertText', text: e.key });
    } else {
      send({
        type: 'key',
        action: 'rawKeyDown',
        key: e.key,
        code: e.code,
        keyCode: e.keyCode || e.which || 0,
        modifiers
      });
    }
  });

  canvas.addEventListener('keyup', (e) => {
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) return;
    e.preventDefault();
    send({
      type: 'key',
      action: 'keyUp',
      key: e.key,
      code: e.code,
      keyCode: e.keyCode || e.which || 0,
      modifiers: getModifiers(e)
    });
  });

  window.addEventListener('paste', (e) => {
    if (document.activeElement === addressInput) return;
    const text = e.clipboardData && e.clipboardData.getData('text/plain');
    if (text) {
      e.preventDefault();
      send({ type: 'key', action: 'insertText', text });
    }
  });

  // Toolbar controls
  newTabBtn.addEventListener('click', () => {
    send({ type: 'new-tab', url: 'https://www.google.com' });
    canvas.focus();
  });
  backBtn.addEventListener('click', () => {
    send({ type: 'back' });
    canvas.focus();
  });
  forwardBtn.addEventListener('click', () => {
    send({ type: 'forward' });
    canvas.focus();
  });
  reloadBtn.addEventListener('click', () => {
    send({ type: 'reload' });
    canvas.focus();
  });
  homeBtn.addEventListener('click', () => {
    send({ type: 'navigate', url: 'https://www.google.com' });
    canvas.focus();
  });

  addressForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const url = resolveInputToUrl(addressInput.value);
    if (url) {
      send({ type: 'navigate', url });
      canvas.focus();
    }
  });

  qualityBtn.addEventListener('click', () => {
    qualityMode = qualityMode === 'fast' ? 'hd' : 'fast';
    qualityBtn.textContent = qualityMode === 'fast' ? 'Fast' : 'HD';
    send({ type: 'set-quality', quality: qualityMode });
    canvas.focus();
  });

  popupBtn.addEventListener('click', () => {
    blockPopups = !blockPopups;
    popupBtn.textContent = blockPopups ? 'Popups: Off' : 'Popups: On';
    send({ type: 'set-block-popups', enabled: blockPopups });
    canvas.focus();
  });

  clearSessionBtn.addEventListener('click', () => {
    send({ type: 'clear-session' });
    canvas.focus();
  });

  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(sendResize, 200);
  });

  connect();
})();
