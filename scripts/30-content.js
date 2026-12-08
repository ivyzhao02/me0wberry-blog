    // ── Stubby Slideshow ──
    (function() {
      let current = 0;
      let timer = null;
      let images = [];
      let track = null;
      let dotsEl = null;

      function ensureLoaded(index) {
        if (!images.length) return;
        const normalized = ((index % images.length) + images.length) % images.length;
        const image = images[normalized];
        if (!image.getAttribute('src') && image.dataset.src) {
          image.setAttribute('src', image.dataset.src);
        }
      }

      function goTo(n) {
        if (!images.length || !track) return;
        current = (n + images.length) % images.length;
        ensureLoaded(current);
        ensureLoaded(current + 1);
        track.style.transform = `translateX(-${current * 100}%)`;
        dotsEl.querySelectorAll('.slide-dot').forEach((dot, index) => {
          const isActive = index === current;
          dot.classList.toggle('active', isActive);
          dot.setAttribute('aria-current', isActive ? 'true' : 'false');
        });
      }

      function startTimer() {
        if (timer) clearInterval(timer);
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        timer = setInterval(() => goTo(current + 1), 8000);
      }

      window.stubbyNext = function() { goTo(current + 1); startTimer(); };
      window.stubbyPrev = function() { goTo(current - 1); startTimer(); };

      // Init dots
      document.addEventListener('DOMContentLoaded', function() {
        track = document.getElementById('stubby-track');
        dotsEl = document.getElementById('stubby-dots');
        if (!track || !dotsEl) return;

        images = Array.from(track.querySelectorAll('.slide-img'));
        if (!images.length) return;

        for (let i = 0; i < images.length; i++) {
          const dot = document.createElement('button');
          dot.type = 'button';
          dot.className = 'slide-dot' + (i === 0 ? ' active' : '');
          dot.setAttribute('aria-label', `show stubby photo ${i + 1}`);
          dot.setAttribute('aria-current', i === 0 ? 'true' : 'false');
          dot.onclick = () => { goTo(i); startTimer(); };
          dotsEl.appendChild(dot);
        }

        ensureLoaded(0);
        track.style.transform = 'translateX(0)';
        if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) startTimer();
      });
    })();

    // ── Init: open default panels ──
    if (!isMobileViewport()) {
      // bio opens at top-left
      openPanel('panel-bio');
    }

    document.addEventListener('DOMContentLoaded', function() {
      const cactus = document.getElementById('panel-cactus');
      if (!cactus) return;

      document.querySelectorAll('[data-cactus-link]').forEach(link => {
        link.addEventListener('click', event => {
          if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          openPanel('panel-cactus');
        });
      });

      // Pages without the easter egg link back to the home desktop to open it.
      const url = new URL(window.location.href);
      if (url.searchParams.get('cactus') === '1') {
        openPanel('panel-cactus');
        url.searchParams.delete('cactus');
        history.replaceState(null, '', url.href);
      }
      if (url.searchParams.get('fidgets') === '1') {
        openPanel('panel-fidgets');
        url.searchParams.delete('fidgets');
        history.replaceState(null, '', url.href);
      }
    });

    // The player defaults open, but an explicit close remains in effect for this browser session.
    subscribeToPlayerVisibility(function(isOpen) {
      const player = document.getElementById('panel-player');
      document.documentElement.classList.add('player-visibility-ready');
      if (!player) return;

      player.toggleAttribute('hidden', !isOpen);
      if (!isOpen) {
        player.classList.remove('open');
        const popout = clearUtilityPopout('player');
        if (popout && !popout.popup.closed) popout.popup.close();
        updateTaskbar();
        return;
      }

      if (!isMobileViewport()) {
        player.classList.add('open');
        positionUtilityPanel(player, {
          width: 280,
          rightOffset: 20,
          bottomOffset: UTILITY_PANEL_BOTTOM_OFFSET,
        });
        bringToFront(player);
      }
      updateTaskbar();
    });

    // ── Update category panel after post ──
    function updateCategoryPanel(category, posts) {
      const linkedPosts = (Array.isArray(posts) ? posts : []).map((post) => {
        if (!post || typeof post !== 'object') return null;
        const path = post.url || post.file;
        const href = safePostHref(path);
        return href ? { ...post, href } : null;
      }).filter(Boolean);
      if (!linkedPosts.length) return;

      const latest = linkedPosts[0];
      const latestEl = document.getElementById(`latest-${category}`);
      const postsEl  = document.getElementById(`posts-${category}`);

      if (latestEl) {
        const label = document.createElement('div');
        label.className = 'panel-px-label';
        label.style.marginBottom = '6px';
        label.textContent = 'latest ✦';
        const title = document.createElement('div');
        title.className = 'text-body';
        title.style.cssText = 'font-weight:500;color:var(--heading);margin-bottom:2px;';
        title.textContent = latest.title;
        const date = document.createElement('div');
        date.className = 'text-meta';
        date.style.cssText = 'color:var(--muted);font-style:italic;margin-bottom:10px;';
        date.textContent = latest.date;
        const read = document.createElement('a');
        read.href = latest.href;
        read.className = 'pixel-btn';
        read.style.fontSize = '11px';
        read.textContent = 'read ↗';
        latestEl.replaceChildren(label, title, date, read);
      }

      if (postsEl) {
        postsEl.replaceChildren(...linkedPosts.slice(1).map((post) => {
          const item = document.createElement('li');
          const link = document.createElement('a');
          link.href = post.href;
          link.className = 'text-body';
          link.style.cssText = 'color:var(--pink);text-decoration:none;border-bottom:1px dotted rgba(224,112,144,0.4);';
          link.textContent = post.title;
          const date = document.createElement('span');
          date.className = 'text-meta';
          date.style.color = 'var(--muted)';
          date.textContent = `· ${post.date}`;
          item.append(link, ' ', date);
          return item;
        }));
      }
    }

    let postGalleryState = null;

    function ensurePostSlideLoaded(index) {
      if (!postGalleryState) return;
      const total = postGalleryState.images.length;
      if (!total) return;

      const normalized = ((index % total) + total) % total;
      const image = postGalleryState.images[normalized];
      if (image && !image.getAttribute('src')) {
        const deferredSrc = image.dataset.src;
        if (deferredSrc) {
          image.setAttribute('src', deferredSrc);
        }
      }
    }

    function syncPostSlideDots() {
      if (!postGalleryState) return;
      postGalleryState.dots.forEach((dot, index) => {
        const isActive = index === postGalleryState.current;
        dot.classList.toggle('active', isActive);
        dot.setAttribute('aria-current', isActive ? 'true' : 'false');
      });
    }

    function goToPostSlide(index) {
      if (!postGalleryState) return;
      const total = postGalleryState.images.length;
      if (!total) return;

      postGalleryState.current = ((index % total) + total) % total;
      ensurePostSlideLoaded(postGalleryState.current);
      ensurePostSlideLoaded(postGalleryState.current + 1);
      ensurePostSlideLoaded(postGalleryState.current - 1);
      postGalleryState.track.style.transform = `translateX(-${postGalleryState.current * 100}%)`;
      syncPostSlideDots();
    }

    window.postSlideNext = function() {
      goToPostSlide((postGalleryState ? postGalleryState.current : 0) + 1);
    };

    window.postSlidePrev = function() {
      goToPostSlide((postGalleryState ? postGalleryState.current : 0) - 1);
    };

    function initPostGallery() {
      const track = document.getElementById('post-slide-track');
      const dotsEl = document.getElementById('post-slide-dots');
      if (!track || !dotsEl) return;

      const images = Array.from(track.querySelectorAll('.slide-img'));
      if (!images.length) return;

      postGalleryState = {
        current: 0,
        track,
        dots: [],
        images,
      };

      dotsEl.innerHTML = '';
      images.forEach((_, index) => {
        const dot = document.createElement('button');
        dot.type = 'button';
        dot.className = 'slide-dot';
        dot.setAttribute('aria-label', `show photo ${index + 1}`);
        dot.addEventListener('click', function() {
          goToPostSlide(index);
        });
        dotsEl.appendChild(dot);
        postGalleryState.dots.push(dot);
      });

      ensurePostSlideLoaded(0);
      ensurePostSlideLoaded(1);
      postGalleryState.track.style.transform = 'translateX(0)';
      syncPostSlideDots();
    }

    // ── Load posts from index.json on page load ──
    async function loadAllPosts() {
      const categories = ['games','music','food','stubby','beauty','lately'];
      const hasPostTargets = categories.some(category =>
        document.getElementById(`latest-${category}`) || document.getElementById(`posts-${category}`)
      );
      if (!hasPostTargets) return;

      const bundledPosts = window.me0wberrySearchIndex?.posts;
      const cacheBust = Date.now();
      await Promise.all(categories.map(async (cat) => {
        let posts;
        try {
          const res = await fetch(sitePath(`/posts/${cat}/index.json?t=${cacheBust}`), { cache: 'no-store' });
          if (!res.ok) throw new Error(`${cat} post index returned ${res.status}`);
          posts = await res.json();
        } catch(e) {
          if (!Array.isArray(bundledPosts)) return;
          const displayCategory = cat === 'lately' ? 'now' : cat;
          posts = bundledPosts.filter((post) => post.category === displayCategory);
        }
        updateCategoryPanel(cat, posts);
      }));
    }

    // Call on page load
    document.addEventListener('DOMContentLoaded', loadAllPosts);
    document.addEventListener('DOMContentLoaded', initPostGallery);
