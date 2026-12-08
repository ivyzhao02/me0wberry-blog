const { escapeHtml, isExpression } = require('./persona-collection');

const START = '<!-- generated-persona-sprite:start -->';
const END = '<!-- generated-persona-sprite:end -->';

function renderSprite(collection, page) {
  const post = /^posts\/[a-z-]+\/[^/]+\.html$/.test(page);
  const desktop = page === 'index.html';
  if (!post && !desktop && page !== 'persona/index.html') throw new Error(`Sprite note is not supported on ${page}.`);
  const root = desktop ? '' : post ? '../../' : '../';
  const host = desktop ? 'desktop' : post ? 'post' : 'persona';
  const works = collection.works.filter(isExpression);
  const credit = works[0]?.artist;
  if (works.length < 2 || !credit?.url || works.some((work) => work.width !== work.height
    || work.artist.name !== credit.name || work.artist.url !== credit.url)) {
    throw new Error('The sprite note needs square, consistently credited Persona expressions.');
  }
  const art = works.map(({ title, image, alt }) => ({ title, image: root + image, alt }));
  return [
    START,
    `    <link rel="stylesheet" href="${root}persona/companion.css">`,
    `    <div class="sprite-launcher" data-sprite-host="${host}" data-sprite-art="${escapeHtml(JSON.stringify(art))}" data-sprite-root="${root}" hidden>`,
    '      <button class="sprite-launch" type="button" aria-controls="sprite-note" aria-expanded="false" data-sprite-launch>',
    `        <img src="${root}images/ui-icons/sprite-note.svg" width="22" height="22" alt=""> <span>open sprite note</span>`,
    '      </button>',
    '      <section class="sprite-note" id="sprite-note" aria-labelledby="sprite-note-title" hidden>',
    '        <div class="sprite-titlebar">',
    '          <h2 id="sprite-note-title" data-sprite-grip aria-describedby="sprite-move-hint">tiny me0wberry</h2>',
    '          <button class="sprite-chrome" type="button" aria-label="minimize sprite note" title="minimize" data-sprite-minimize>&minus;</button>',
    '          <button class="sprite-chrome" type="button" aria-label="close sprite note" title="close" data-sprite-close>&times;</button>',
    '        </div>',
    '        <div class="sprite-art" data-sprite-artwork></div>',
    '        <div class="sprite-footer">',
    `          <a class="sprite-credit" href="${escapeHtml(credit.url)}" target="_blank" rel="noopener" aria-label="art by ${escapeHtml(credit.name)}">${escapeHtml(credit.name)}</a>`,
    '          <button class="sprite-shuffle" type="button" data-sprite-shuffle>shuffle</button>',
    '          <button class="sprite-resize" type="button" aria-label="resize sprite note" title="drag or use arrow keys to resize" aria-describedby="sprite-size-hint" data-sprite-resize><span aria-hidden="true">&#x25E2;</span></button>',
    '        </div>',
    '        <p class="sprite-sr" role="status" data-sprite-state></p>',
    '        <p class="sprite-sr" id="sprite-move-hint">Drag the title or use arrow keys to move the note. Home resets its position.</p>',
    '        <p class="sprite-sr" id="sprite-size-hint">Drag the corner or use arrow keys to change the size. Home resets the size.</p>',
    '      </section>',
    '    </div>',
    `    <script src="${root}persona/companion.js" defer></script>`,
    `    ${END}`,
  ].join('\n');
}

module.exports = { START, END, renderSprite };
