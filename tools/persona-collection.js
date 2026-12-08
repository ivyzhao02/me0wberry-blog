const fs = require('fs');
const path = require('path');

const START = '<!-- generated-persona-collection:start -->';
const END = '<!-- generated-persona-collection:end -->';
const isExpression = (work) => work.kind === 'expression mascot';
const isInstagramPost = (url) => typeof url === 'string'
  && /^https:\/\/www\.instagram\.com\/(?:p|reel)\/[A-Za-z0-9_-]+\/$/.test(url);

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function validateCollection(collection, root) {
  if (!Array.isArray(collection.works) || !collection.works.length) {
    throw new Error('Persona collection needs at least one published work.');
  }
  if (collection.expressionPost !== undefined && !isInstagramPost(collection.expressionPost)) {
    throw new Error('Persona expression post needs a canonical Instagram post URL.');
  }
  const ids = new Set();
  for (const work of collection.works) {
    if (!/^[a-z][a-z0-9-]*$/.test(work.id) || ids.has(work.id)) {
      throw new Error(`Invalid or duplicate Persona work id: ${work.id}`);
    }
    ids.add(work.id);
    for (const field of ['title', 'kind', 'view', 'description', 'alt']) {
      if (typeof work[field] !== 'string' || !work[field].trim()) {
        throw new Error(`Persona ${work.id} needs ${field}.`);
      }
    }
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(work.date)) {
      throw new Error(`Persona ${work.id} needs a YYYY-MM date.`);
    }
    if (!Number.isInteger(work.width) || work.width < 1 || !Number.isInteger(work.height) || work.height < 1) {
      throw new Error(`Persona ${work.id} needs positive image dimensions.`);
    }
    if (typeof work.image !== 'string' || !/^images\/persona\/[a-zA-Z0-9_-]+\.(webp|png|jpe?g|gif)$/.test(work.image)) {
      throw new Error(`Persona ${work.id} needs a local images/persona/ file.`);
    }
    if (root && !fs.existsSync(path.join(root, work.image))) {
      throw new Error(`Persona artwork not found: ${work.image}`);
    }
    if (typeof work.artist?.name !== 'string' || !work.artist.name.trim()) {
      throw new Error(`Persona ${work.id} needs an artist credit.`);
    }
    if (work.instagramPosts !== undefined && (!Array.isArray(work.instagramPosts) || !work.instagramPosts.length
      || work.instagramPosts.some((post) => typeof post?.title !== 'string' || !post.title.trim() || !isInstagramPost(post.url)))) {
      throw new Error(`Persona ${work.id} needs titled, canonical Instagram post links.`);
    }
    if (work.shrinePath !== undefined && (typeof work.shrinePath !== 'string'
      || !/^shrines\/[a-z0-9-]+\/index\.html#[a-z0-9-]+$/.test(work.shrinePath))) {
      throw new Error(`Persona ${work.id} needs a local shrine section link.`);
    }
    for (const url of [work.artist.url, work.showcaseUrl].filter((value) => value !== undefined)) {
      let parsed;
      try { parsed = new URL(url); } catch { /* Report one actionable validation error below. */ }
      if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) {
        throw new Error(`Persona ${work.id} credit links must use HTTPS.`);
      }
    }
  }
  if (!ids.has(collection.featured)) throw new Error('Persona featured work is not in the collection.');
}

function renderCollection(collection, root) {
  validateCollection(collection, root);
  const featured = collection.works.find((work) => work.id === collection.featured);
  const dateLabel = (date) => new Intl.DateTimeFormat('en', {
    month: 'long', year: 'numeric', timeZone: 'UTC',
  }).format(new Date(`${date}-01T00:00:00Z`)).toLowerCase();
  const artistLink = (work) => work.artist.url
    ? `<a class="persona-artist" href="${escapeHtml(work.artist.url)}" target="_blank" rel="noopener">${escapeHtml(work.artist.name)} ↗</a>`
    : `<span class="persona-artist">${escapeHtml(work.artist.name)}</span>`;
  const image = (work, lazy = false) => `<img src="../${escapeHtml(work.image)}" alt="${escapeHtml(work.alt)}" width="${work.width}" height="${work.height}"${lazy ? ' loading="lazy"' : ''} decoding="async">`;
  const shrineLink = (work, className) => `<a class="${className}" href="../${escapeHtml(work.shrinePath)}">see in the shrine ↗</a>`;
  const expressions = collection.works.filter(isExpression);
  const otherWorks = collection.works.filter((work) => !isExpression(work));
  const renderInstagram = (post, id) => [
    '              <div class="persona-instagram-card">',
    `                <p class="persona-instagram-post-title" id="${id}-title">${escapeHtml(post.title)}</p>`,
    '                <div class="persona-expression-post-actions">',
    `                  <button class="pixel-btn" type="button" aria-expanded="false" aria-controls="${id}" aria-describedby="${id}-title" data-persona-instagram="${escapeHtml(post.url)}embed/" hidden>load instagram post</button>`,
    `                  <a href="${escapeHtml(post.url)}" aria-describedby="${id}-title" target="_blank" rel="noopener noreferrer">open on instagram ↗</a>`,
    '                </div>',
    '                <p class="persona-expression-post-note" data-persona-instagram-note hidden>loading this post connects to instagram .</p>',
    `                <div class="persona-instagram-frame" id="${id}" data-frame-title="${escapeHtml(post.title)} by ${escapeHtml(post.artist)} on Instagram" hidden></div>`,
    '              </div>',
  ].join('\n');
  const renderArtistPosts = (work) => work.instagramPosts ? [
    '            <div class="persona-expression-post">',
    `              <p>more from ${artistLink(work)} about this piece :</p>`,
    '              <div class="persona-instagram-posts">',
    ...work.instagramPosts.map((post, index) => renderInstagram({ ...post, artist: work.artist.name }, `persona-${work.id}-post-${index + 1}`)),
    '              </div>',
    '            </div>',
  ] : [];
  const renderWork = (work) => [
    `              <li class="persona-collection-item" id="work-${work.id}" data-persona-description="${escapeHtml(work.description)}">`,
    `                <a class="persona-collection-open" href="../${escapeHtml(work.image)}" data-persona-open="${work.id}">`,
    `                  ${image(work, true)}`,
    `                  <span><strong class="persona-collection-title">${escapeHtml(work.title)}</strong><span class="persona-collection-date">${escapeHtml(work.kind)} / <time datetime="${work.date}">${dateLabel(work.date)}</time></span></span>`,
    '                  <span class="persona-collection-arrow" aria-hidden="true">↗</span>',
    '                </a>',
    `                <span class="persona-collection-credit">art by ${artistLink(work)}</span>`,
    ...(work.showcaseUrl ? [`                <a class="persona-showcase" href="${escapeHtml(work.showcaseUrl)}" target="_blank" rel="noopener">artist showcase ↗</a>`] : []),
    ...(work.shrinePath ? [`                ${shrineLink(work, 'persona-showcase')}`] : []),
    ...(work.id === featured.id ? [] : renderArtistPosts(work)),
    '              </li>',
  ].join('\n');
  const count = otherWorks.length;
  const openLink = `href="../${escapeHtml(featured.image)}" data-persona-open="${featured.id}"`;
  return [
    START,
    '          <section class="persona-gallery" aria-labelledby="persona-gallery-title">',
    '            <h2 class="persona-section-title" id="persona-gallery-title">featured artwork <span aria-hidden="true">✧˖°</span></h2>',
    `            <article class="persona-piece-card${featured.width / featured.height > 2.2 ? ' persona-piece-card--wide' : ''}">`,
    '              <div class="persona-art-window">',
    '                <div class="persona-window-bar"><span>image viewer</span><span aria-hidden="true">♡</span></div>',
    `                <a class="persona-piece-art" ${openLink} aria-label="enlarge ${escapeHtml(featured.title)}">${image(featured)}</a>`,
    `                <div class="persona-window-status"><span>${featured.width} × ${featured.height} / full image</span><a ${openLink}>open artwork ↗</a></div>`,
    '              </div>',
    '              <div class="persona-piece-details">',
    `                <span class="persona-piece-kicker">${escapeHtml(featured.kind)} / <time datetime="${featured.date}">${dateLabel(featured.date)}</time></span>`,
    `                <h3 class="persona-piece-title">${escapeHtml(featured.title)}</h3>`,
    `                <p>${escapeHtml(featured.description)}</p>`,
    '                <dl class="persona-piece-meta">',
    `                  <div><dt>artist</dt><dd>${artistLink(featured)}</dd></div>`,
    `                  <div><dt>view</dt><dd>${escapeHtml(featured.view)}</dd></div>`,
    '                </dl>',
    '                <div class="persona-piece-actions">',
    `                  <a class="pixel-btn" ${openLink}>enlarge artwork ↗</a>`,
    ...(featured.showcaseUrl ? [`                  <a class="pixel-btn" href="${escapeHtml(featured.showcaseUrl)}" target="_blank" rel="noopener">artist showcase ↗</a>`] : []),
    ...(featured.shrinePath ? [`                  ${shrineLink(featured, 'pixel-btn')}`] : []),
    '                </div>',
    '              </div>',
    '            </article>',
    ...renderArtistPosts(featured),
    '          </section>',
    '          <section class="persona-collection" aria-labelledby="persona-collection-title">',
    `            <h2 class="persona-section-title" id="persona-collection-title">collection folder / ${count} ${count === 1 ? 'piece' : 'pieces'}</h2>`,
    '            <p class="persona-collection-hint">open a piece for a closer look . artist credits stay with the artwork ♡</p>',
    '            <ul class="persona-collection-list">',
    ...otherWorks.map(renderWork),
    '            </ul>',
    '          </section>',
    ...(expressions.length ? [
      '          <section class="persona-collection" aria-labelledby="persona-expression-title">',
      `            <h2 class="persona-section-title" id="persona-expression-title">expression mascots / ${expressions.length}</h2>`,
      '            <p class="persona-collection-hint">tiny me has a lot of feelings ! click a face for a closer look ♡</p>',
      '            <ul class="persona-collection-list persona-expression-list">',
      ...expressions.map(renderWork),
      '            </ul>',
      ...(collection.expressionPost ? [
        '            <div class="persona-expression-post">',
        '              <p>kailynvrse made a little expression roulette ! pause or take a screenshot to see which one you get ♡</p>',
        renderInstagram({ title: 'which expression are you ?', url: collection.expressionPost, artist: 'kailynvrse' }, 'persona-instagram-frame'),
        '            </div>',
      ] : []),
      '          </section>',
    ] : []),
    `          ${END}`,
  ].join('\n');
}

module.exports = { START, END, escapeHtml, isExpression, renderCollection, validateCollection };
