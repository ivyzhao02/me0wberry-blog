const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const { renderCollection, validateCollection } = require('./persona-collection');
const published = require('../persona/collection.json');

const fixture = () => ({ featured: 'minecraft-skin', works: [structuredClone(published.works.find((work) => work.id === 'minecraft-skin'))] });

test('published Persona artwork validates and includes its credit in static HTML', () => {
  const html = renderCollection(published, path.resolve(__dirname, '..'));
  const folderCount = published.works.filter((work) => work.kind !== 'expression mascot').length;
  assert.ok(html.includes(`collection folder / ${folderCount} pieces`));
  assert.match(html, /art by <a class="persona-artist"/);
  assert.match(html, /href="\.\.\/images\/persona\/me0wberry-minecraft-skin-yoursleepywitch.webp"/);
  assert.match(html, /width="960" height="540"/);
  assert.match(html, /datetime="2026-07">july 2026/);
  assert.match(html, /persona-piece-card--wide/);
  assert.match(html, /kailynvrse/);
});

test('the trainer work links to its credited shrine display', () => {
  const html = renderCollection(published, path.resolve(__dirname, '..'));
  const trainer = html.slice(html.indexOf('id="work-pokemon-trainer"')).split('</li>')[0];
  assert.match(trainer, /art by <a class="persona-artist" href="https:\/\/vgen\.co\/r_ramenoodles"/);
  assert.match(trainer, /href="\.\.\/shrines\/pokemon\/index\.html#trainer-card"/);
});

test('Kailyn’s reference posts appear only with the public character sheet', () => {
  const html = renderCollection(published);
  const gallery = html.split('id="persona-gallery-title"')[1].split('</section>')[0];
  const posts = published.works.find((work) => work.id === 'character-reference').instagramPosts;
  assert.equal(posts.length, 2);
  for (const { url } of posts) {
    assert.ok(gallery.includes(`href="${url}"`));
    assert.ok(gallery.includes(`data-persona-instagram="${url}embed/" hidden`));
  }
  assert.doesNotMatch(gallery, /<iframe|<script|[?&](?:gwpx|bqrl)=/);
});

test('all six mascot expressions are grouped as credited, transparent website exports', async () => {
  const fs = require('node:fs');
  const sharp = require('sharp');
  const root = path.resolve(__dirname, '..');
  const expressions = published.works.filter((work) => work.kind === 'expression mascot');
  const html = renderCollection(published, root);
  const shelf = html.split('aria-labelledby="persona-expression-title"')[1].split('</section>')[0];
  assert.deepEqual(expressions.map((work) => work.title), ['friendly', 'excited', 'thoughtful', 'playful', 'surprised', 'concerned']);
  assert.doesNotMatch(shelf, /drive\.google\.com|\.png|HB001-Final/);
  assert.ok(shelf.includes(`href="${published.expressionPost}"`));
  assert.ok(shelf.includes(`data-persona-instagram="${published.expressionPost}embed/" hidden`));
  assert.doesNotMatch(shelf, /<iframe|<script|avpt=/);
  for (const work of expressions) {
    const file = path.resolve(root, work.image);
    const { format, width, height, hasAlpha, exif, icc } = await sharp(file).metadata();
    assert.deepEqual([format, width, height, hasAlpha], ['webp', 1200, 1200, true]);
    assert.equal(exif, undefined);
    assert.equal(icc, undefined);
    assert.ok(fs.statSync(file).size < 300_000);
    const card = shelf.split(`id="work-${work.id}"`)[1].split('</li>')[0];
    assert.match(card, /art by <a class="persona-artist" href="https:\/\/www.instagram.com\/kailynvrse"/);
  }
});

test('the sprite note gets credited expression artwork from the same collection at either page depth', () => {
  const { renderSprite } = require('./persona-sprite');
  for (const [file, root] of [['index.html', ''], ['persona/index.html', '../'], ['posts/games/example.html', '../../']]) {
    const html = renderSprite(published, file);
    assert.match(html, /aria-expanded="false" data-sprite-launch/);
    assert.match(html, /id="sprite-note" aria-labelledby="sprite-note-title" hidden/);
    assert.match(html, /href="https:\/\/www.instagram.com\/kailynvrse".+aria-label="art by kailynvrse"/);
    assert.doesNotMatch(html, /<img[^>]+me0wberry-expression|<iframe\b|drive\.google\.com/);
    const expressions = published.works.filter((work) => work.kind === 'expression mascot');
    assert.equal(expressions.length, 6);
    for (const { image } of expressions) assert.ok(html.includes(root + image));
  }
  assert.throws(() => renderSprite(published, 'rights/index.html'), /not supported/);
  assert.throws(() => renderSprite(fixture(), 'persona/index.html'), /square, consistently credited/);
});

test('Post Studio opts in per post and never enables the sprite from a truthy string', () => {
  const { START, END } = require('./persona-sprite');
  const { buildPostHtml } = require('./post-studio/post-generator');
  const post = { category: 'games', title: 'draft', date: 'december 2026', content: 'article copy', images: [] };
  assert.ok(!buildPostHtml(post).includes(START));
  assert.ok(!buildPostHtml({ ...post, spriteNote: 'true' }).includes(START));
  const enabled = buildPostHtml({ ...post, spriteNote: true });
  assert.ok(enabled.includes(START + END));
  assert.ok(enabled.includes('<p>article copy</p>'));
});

test('the reference sheet is an optimized, uncropped export without private image metadata', async () => {
  const sharp = require('sharp');
  const fs = require('node:fs');
  const work = published.works.find((entry) => entry.id === 'character-reference');
  const file = path.resolve(__dirname, '..', work.image);
  const metadata = await sharp(file).metadata();
  assert.equal(metadata.width, work.width);
  assert.equal(metadata.height, work.height);
  assert.equal(metadata.width / metadata.height, 9000 / 3150);
  assert.ok(fs.statSync(file).size < 2 * 1024 * 1024);
  assert.equal(metadata.exif, undefined);
  assert.equal(metadata.icc, undefined);
  assert.equal(work.artist.url, 'https://www.instagram.com/kailynvrse');
});

test('the approved portrait and bonus exports preserve transparency and adjacent credit', async () => {
  const sharp = require('sharp');
  const html = renderCollection(published, path.resolve(__dirname, '..'));
  for (const id of ['full-body', 'bonus-doodle']) {
    const work = published.works.find((entry) => entry.id === id);
    const metadata = await sharp(path.resolve(__dirname, '..', work.image)).metadata();
    assert.equal(metadata.width, work.width);
    assert.equal(metadata.height, work.height);
    assert.equal(metadata.hasAlpha, true);
    assert.equal(metadata.exif, undefined);
    assert.equal(metadata.icc, undefined);
    assert.equal(work.artist.name, 'kailynvrse');
    const card = html.slice(html.indexOf(`id="work-${id}"`)).split('</li>')[0];
    assert.match(card, /art by <a class="persona-artist" href="https:\/\/www.instagram.com\/kailynvrse"/);
  }
});

test('the private reference teaser contains colour only, not a readable sheet or access link', async () => {
  const fs = require('node:fs');
  const sharp = require('sharp');
  const file = path.resolve(__dirname, '../images/persona/me0wberry-private-reference-frosted.webp');
  const metadata = await sharp(file).metadata();
  assert.equal(metadata.width, 520);
  assert.equal(metadata.height, 200);
  assert.equal(metadata.hasAlpha, false);
  assert.equal(metadata.exif, undefined);
  assert.equal(metadata.icc, undefined);
  assert.ok(fs.statSync(file).size < 4096);
  const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const rowSize = info.width * info.channels;
  const firstRow = data.subarray(0, rowSize);
  for (let row = 1; row < info.height; row += 1) {
    assert.deepEqual(data.subarray(row * rowSize, (row + 1) * rowSize), firstRow, 'no vertical drawing detail may survive in the public colour field');
  }
  assert.ok(!published.works.some((work) => /tattoo|private-reference/.test(work.id + work.image)));
  const page = fs.readFileSync(path.resolve(__dirname, '../persona/index.html'), 'utf8');
  const section = /<section class="persona-private-shelf"[\s\S]*?<\/section>/.exec(page)?.[0];
  assert.ok(section);
  assert.match(section, /private-reference-frosted\.webp/);
  assert.match(section, /info\/index\.html#find-me-title/);
  assert.doesNotMatch(section, /data-persona-open|drive\.google\.com|data-src=|srcset=|\.png|instagram\.com\/(?:p|reel)\//);
});

test('new portrait or square pieces can be added without changing the page', () => {
  const collection = fixture();
  collection.works.push({ ...collection.works[0], id: 'portrait', title: 'portrait', width: 600, height: 900 });
  collection.featured = 'portrait';
  const html = renderCollection(collection);
  assert.match(html, /collection folder \/ 2 pieces/);
  assert.match(html, /class="persona-piece-title">portrait/);
  assert.match(html, /id="work-minecraft-skin"/);
  assert.match(html, /id="work-portrait"/);
  assert.match(html, /width="600" height="900"/);
});

test('text and attributes are escaped rather than interpreted as markup', () => {
  const collection = fixture();
  collection.works[0].title = '<script>"art" & more</script>';
  collection.works[0].description = '" onmouseover="alert(1)';
  collection.works[0].artist.name = '<b>artist</b>';
  const html = renderCollection(collection);
  assert.doesNotMatch(html, /<script>|<b>artist| onmouseover="/);
  assert.match(html, /&lt;script&gt;&quot;art&quot; &amp; more/);
  assert.match(html, /&lt;b&gt;artist&lt;\/b&gt;/);
});

test('unknown features, duplicate ids, unsafe paths and missing credits fail the build', () => {
  const mutations = [
    (value) => { value.featured = 'unpublished'; },
    (value) => { value.works.push(value.works[0]); },
    (value) => { value.works[0].id = '../private'; },
    (value) => { value.works[0].image = 'images/persona/../../private.png'; },
    (value) => { value.works[0].image = 'https://example.com/art.png'; },
    (value) => { value.works[0].artist.name = ''; },
    (value) => { value.works[0].artist.url = 'javascript:alert(1)'; },
    (value) => { value.works[0].showcaseUrl = 'http://example.com'; },
    (value) => { value.works[0].shrinePath = 'shrines/../private/index.html#artwork'; },
    (value) => { value.works[0].date = '2026-13'; },
    (value) => { value.works[0].width = 0; },
    (value) => { value.works[0].alt = ''; },
    (value) => { value.expressionPost = 'https://www.instagram.com/p/test/?avpt=tracking'; },
    (value) => { value.expressionPost = 'https://www.instagram.com.fake/p/test/'; },
    (value) => { value.works = []; },
  ];
  for (const mutate of mutations) {
    const collection = fixture();
    mutate(collection);
    assert.throws(() => validateCollection(collection));
  }
  const missing = fixture();
  missing.works[0].image = 'images/persona/no-such-artwork.png';
  assert.throws(() => validateCollection(missing, path.resolve(__dirname, '..')), /not found/);
});

test('artist names without public profile URLs still have a visible credit', () => {
  const collection = fixture();
  delete collection.works[0].artist.url;
  delete collection.works[0].showcaseUrl;
  const html = renderCollection(collection);
  assert.match(html, /art by <span class="persona-artist">yoursleepywitch<\/span>/);
  assert.doesNotMatch(html, /href="undefined"|artist showcase/);
});
