(() => {
  const launcher = document.querySelector('[data-sprite-host]');
  if (!launcher) return;

  const art = JSON.parse(launcher.dataset.spriteArt);
  const root = launcher.dataset.spriteRoot;
  const post = launcher.dataset.spriteHost === 'post';
  const hub = launcher.dataset.spriteHost === 'desktop' ? document.getElementById('panel-fidgets') : null;
  const launch = launcher.querySelector('[data-sprite-launch]');
  const note = launcher.querySelector('#sprite-note');
  const shuffle = note.querySelector('[data-sprite-shuffle]');
  const grip = note.querySelector('[data-sprite-grip]');
  const resize = note.querySelector('[data-sprite-resize]');
  const status = note.querySelector('[data-sprite-state]');
  const railViewport = matchMedia('(min-width: 1260px) and (min-height: 420px)');
  const viewport = hub ? matchMedia('(min-width: 769px) and (min-height: 320px)') : railViewport;
  const storageKey = 'me0wberry_sprite_note_v1';
  const id = 'sprite-note';
  const defaultSize = 224;
  const minSize = 176;
  const maxSize = 288;
  const clamp = (value, min, max) => Math.min(Math.max(value, min), Math.max(min, max));

  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(storageKey)) || {}; } catch { /* Optional. */ }
  let state = !hub && ['open', 'minimized'].includes(saved.state) ? saved.state : 'closed';
  let size = Number.isFinite(saved.size) ? clamp(saved.size, minSize, maxSize) : defaultSize;
  let x;
  let y;
  let index = 0;
  let image;
  let drag;
  let frame = null;

  if (post && !document.getElementById('bottom-taskbar')) {
    const dock = document.createElement('nav');
    dock.id = 'bottom-taskbar';
    dock.className = 'sprite-post-dock';
    dock.setAttribute('aria-label', 'desktop taskbar');
    dock.innerHTML = '<div class="taskbar-inner"><div class="taskbar-pinned" aria-label="quick launch"></div><div class="taskbar-open-apps" id="taskbar-open-apps" aria-label="open windows"></div></div>';
    const pinned = dock.querySelector('.taskbar-pinned');
    const home = document.createElement('a');
    home.className = 'taskbar-start';
    home.href = `${root}index.html`;
    home.title = 'home';
    home.setAttribute('aria-label', 'home');
    const player = document.createElement('button');
    player.type = 'button';
    player.className = 'taskbar-app';
    player.dataset.opens = 'panel-player';
    player.title = 'player';
    player.setAttribute('aria-label', 'open player');
    player.addEventListener('click', () => window.openPanel?.('panel-player'));
    for (const [control, name] of [[home, 'favs'], [player, 'player']]) {
      const icon = document.createElement('img');
      icon.className = 'taskbar-icon-img';
      icon.src = `${root}images/ui-icons/${name}.png`;
      icon.alt = '';
      control.append(icon);
    }
    pinned.append(home, player);
    document.body.append(dock);
  }

  function store() {
    try { localStorage.setItem(storageKey, JSON.stringify({ state, size })); } catch { /* Optional. */ }
  }

  function showExpression() {
    if (!image) {
      image = document.createElement('img');
      image.draggable = false;
      image.decoding = 'async';
      note.querySelector('[data-sprite-artwork]').append(image);
    }
    image.alt = art[index].alt;
    image.src = art[index].image;
    status.textContent = `${art[index].title} expression`;
  }

  function movementBounds() {
    const workspace = post ? document.body : document.getElementById('main');
    const rect = workspace.getBoundingClientRect();
    const width = hub ? rect.width : parseFloat(getComputedStyle(workspace).getPropertyValue('--sprite-rail-width'));
    const taskbar = document.getElementById('bottom-taskbar');
    const bottom = taskbar?.getBoundingClientRect().top || innerHeight;
    return {
      left: rect.left + 12,
      right: rect.left + width - 12,
      top: (document.getElementById('topbar')?.getBoundingClientRect().bottom || 0) + 16,
      bottom: bottom - 12,
    };
  }

  function position() {
    const floating = state === 'open' && viewport.matches;
    const nextParent = floating ? document.body : launcher;
    if (note.parentNode !== nextParent) nextParent.append(note);
    note.classList.toggle('is-floating', floating);
    if (floating && railViewport.matches) document.body.dataset.spriteRail = launcher.dataset.spriteHost;
    else delete document.body.dataset.spriteRail;
    grip.tabIndex = floating ? 0 : -1;

    if (!floating) {
      note.style.setProperty('--sprite-size', `${size}px`);
      return;
    }
    const bounds = movementBounds();
    const available = Math.min(bounds.right - bounds.left, bounds.bottom - bounds.top, maxSize);
    const displayed = Math.min(size, available);
    const left = clamp(x ?? bounds.left, bounds.left, bounds.right - displayed);
    const defaultTop = hub && !railViewport.matches ? bounds.bottom - displayed : bounds.top;
    const top = clamp(y ?? defaultTop, bounds.top, bounds.bottom - displayed);
    note.style.setProperty('--sprite-size', `${displayed}px`);
    note.style.left = `${left}px`;
    note.style.top = `${top}px`;
  }

  const refreshTaskbar = window.me0wberryRegisterTaskbarWindow?.({
    id,
    label: 'sprite note',
    icon: `${root}images/ui-icons/sprite-note.svg`,
    order: 120,
    isOpen: () => state !== 'closed',
    isMinimized: () => state === 'minimized',
    activate: () => changeState('open', true),
    close: () => changeState('closed', true),
  });

  function sync() {
    note.hidden = state !== 'open';
    launch.setAttribute('aria-expanded', String(state === 'open'));
    launch.querySelector('span').textContent = state === 'open' ? 'focus sprite note'
      : state === 'minimized' ? 'restore sprite note' : 'open sprite note';
    if (state === 'open' && !image) showExpression();
    position();
    refreshTaskbar?.();
  }

  function changeState(next, focus) {
    finishDrag();
    if (next === 'open' && hub && !viewport.matches && !hub.classList.contains('open')) window.openPanel?.(hub.id);
    state = next;
    sync();
    store();
    if (!focus) return;
    const taskbar = document.querySelector(`[data-taskbar-window="${id}"] .taskbar-window`);
    if (state === 'open') shuffle.focus();
    else if (state === 'minimized' && taskbar?.getClientRects().length) taskbar.focus({ preventScroll: true });
    else {
      const target = launch.getClientRects().length ? launch : document.querySelector('.taskbar-pinned [data-opens="panel-fidgets"]');
      target?.focus({ preventScroll: true });
    }
  }

  launch.addEventListener('click', () => changeState('open', true));
  note.querySelector('[data-sprite-minimize]').addEventListener('click', () => changeState('minimized', true));
  note.querySelector('[data-sprite-close]').addEventListener('click', () => changeState('closed', true));
  note.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    changeState('closed', true);
  });
  shuffle.addEventListener('click', () => {
    index = (index + 1 + Math.floor(Math.random() * (art.length - 1))) % art.length;
    showExpression();
  });

  function setSize(value) {
    size = clamp(Math.round(value), minSize, maxSize);
    position();
  }

  function finishDrag() {
    if (!drag) return;
    const { handle, id, resizing, left, top } = drag;
    drag = undefined;
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
    if (resizing) {
      store();
    } else {
      x = left;
      y = top;
      note.style.transform = '';
      note.classList.remove('is-dragging');
      position();
    }
  }

  function bindPointer(handle, resizing) {
    handle.addEventListener('pointerdown', (event) => {
      if (drag || !event.isPrimary || event.button !== 0 || (!resizing && !note.classList.contains('is-floating'))) return;
      const rect = note.getBoundingClientRect();
      drag = {
        handle, resizing, id: event.pointerId, x: event.clientX, y: event.clientY,
        startLeft: rect.left, startTop: rect.top, left: rect.left, top: rect.top, size: rect.width,
        bounds: resizing ? null : movementBounds(),
      };
      handle.setPointerCapture(event.pointerId);
      if (!resizing) note.classList.add('is-dragging');
    });
    handle.addEventListener('pointermove', (event) => {
      if (drag?.id !== event.pointerId) return;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (resizing) {
        setSize(drag.size + (Math.abs(dx) > Math.abs(dy) ? dx : dy));
      } else {
        const { bounds, size, startLeft, startTop } = drag;
        drag.left = clamp(startLeft + dx, bounds.left, bounds.right - size);
        drag.top = clamp(startTop + dy, bounds.top, bounds.bottom - size);
        if (frame !== null) return;
        frame = requestAnimationFrame(() => {
          frame = null;
          note.style.transform = `translate3d(${drag.left - startLeft}px, ${drag.top - startTop}px, 0)`;
        });
      }
    });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      handle.addEventListener(type, (event) => {
        if (drag?.handle === handle && drag.id === event.pointerId) finishDrag();
      });
    }
  }

  grip.addEventListener('keydown', (event) => {
    if (drag || !note.classList.contains('is-floating') || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'Home') x = y = undefined;
    else {
      const rect = note.getBoundingClientRect();
      const bounds = movementBounds();
      x = clamp(rect.left + (event.key === 'ArrowLeft' ? -12 : event.key === 'ArrowRight' ? 12 : 0), bounds.left, bounds.right - rect.width);
      y = clamp(rect.top + (event.key === 'ArrowUp' ? -12 : event.key === 'ArrowDown' ? 12 : 0), bounds.top, bounds.bottom - rect.height);
    }
    position();
  });
  resize.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home'].includes(event.key)) return;
    event.preventDefault();
    setSize(event.key === 'Home' ? defaultSize : size + (['ArrowLeft', 'ArrowUp'].includes(event.key) ? -12 : 12));
    store();
    status.textContent = `sprite note size ${Math.round(note.getBoundingClientRect().width)} pixels`;
  });
  bindPointer(grip, false);
  bindPointer(resize, true);
  window.addEventListener('blur', finishDrag);
  window.addEventListener('resize', () => {
    finishDrag();
    position();
  });
  launcher.hidden = false;
  sync();
})();
