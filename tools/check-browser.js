const fs = require('fs');
const http = require('http');
const path = require('path');
const { randomBytes } = require('crypto');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright-core');
const { listPublicHtmlFiles } = require('./google-tag');
const { ARCHIVE_CATEGORIES } = require('./site-config');
const { createStudioServer } = require('./post-studio/server');
const { securePublicHtml } = require('./site-security');
const { buildPostHtml } = require('./post-studio/post-generator');
const personaCollection = require('../persona/collection.json');
const giftShelfData = require('../data/gift-shelf.json');
const { TYPOGRAPHY_ROLES } = require('./typography-contract');

const ROOT = path.resolve(__dirname, '..');
const CONTENT_TYPES = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.gif', 'image/gif'],
  ['.html', 'text/html; charset=utf-8'],
  ['.ico', 'image/x-icon'],
  ['.jpeg', 'image/jpeg'],
  ['.jpg', 'image/jpeg'],
  ['.js', 'application/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.mp3', 'audio/mpeg'],
  ['.mp4', 'video/mp4'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.webp', 'image/webp'],
  ['.xml', 'application/xml; charset=utf-8'],
  ['.xsl', 'application/xml; charset=utf-8'],
]);

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function localFileForRequest(requestUrl) {
  const pathname = decodeURIComponent(new URL(requestUrl, 'http://127.0.0.1').pathname);
  const relativePath = pathname.endsWith('/') ? `${pathname}index.html` : pathname;
  const filePath = path.resolve(ROOT, `.${relativePath}`);
  return filePath.startsWith(ROOT) ? filePath : null;
}

function startServer() {
  const server = http.createServer((request, response) => {
    const filePath = localFileForRequest(request.url);
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      response.writeHead(404, {
        'Cache-Control': 'no-store',
        'Content-Type': 'text/html; charset=utf-8',
      });
      fs.createReadStream(path.join(ROOT, '404.html')).pipe(response);
      return;
    }

    response.writeHead(200, {
      'Cache-Control': 'no-store',
      'Content-Type': CONTENT_TYPES.get(path.extname(filePath).toLowerCase()) || 'application/octet-stream',
    });
    fs.createReadStream(filePath).pipe(response);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function browserOptions() {
  const options = { headless: true };
  const configuredPath = process.env.ME0WBERRY_BROWSER_PATH;
  const edgePaths = process.platform === 'win32' ? [
    configuredPath,
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.PROGRAMFILES || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean) : [configuredPath].filter(Boolean);
  const executablePath = edgePaths.find((candidate) => fs.existsSync(candidate));

  if (executablePath) options.executablePath = executablePath;
  else options.channel = 'msedge';
  return options;
}

async function blockExternalRequests(page) {
  await page.route(/^https?:\/\/(?!127\.0\.0\.1(?::\d+)?(?:\/|$))/i, route => route.abort());
  await page.addInitScript(() => {
    window.sitePolicyViolations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      window.sitePolicyViolations.push(`${event.effectiveDirective}: ${event.blockedURI}`);
    });
  });
}

async function openCheckedPage(browser, url, viewport, setup) {
  const page = await browser.newPage({ viewport });
  await blockExternalRequests(page);
  const problems = [];
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('response', (response) => {
    if (response.url().startsWith('http://127.0.0.1') && response.status() >= 400) {
      problems.push(`${response.status()} ${response.url()}`);
    }
  });
  if (setup) await setup(page);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(250);
  assert(problems.length === 0, `${url} reported browser problems:\n${problems.join('\n')}`);
  return page;
}

function recordPetRequests(page) {
  const pets = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/gifypet/pet.html')) pets.push(url.searchParams.get('name'));
  });
  return pets;
}

async function checkCreditedPersona(page, selector, workId) {
  const figure = page.locator(selector);
  const work = personaCollection.works.find((entry) => entry.id === workId);
  assert(await figure.isVisible(), `${selector} is hidden`);
  const image = figure.locator('img');
  await image.scrollIntoViewIfNeeded();
  await image.evaluate((element) => element.decode());
  assert(await image.getAttribute('src').then((src) => src.endsWith(work.image)), `${selector} uses the wrong artwork`);
  assert(await image.getAttribute('alt').then(Boolean), `${selector} lost its image description`);
  const credit = figure.locator('figcaption a');
  assert(await credit.getAttribute('href') === work.artist.url, `${selector} lost its artist link`);
  assert((await credit.textContent()).includes(work.artist.name), `${selector} lost its artist name`);
  await credit.scrollIntoViewIfNeeded();
  await credit.focus();
  assert(await credit.evaluate((element) => element === document.activeElement), `${selector} credit is not keyboard reachable`);
  await credit.click({ trial: true });
  assert(await figure.evaluate((element) => {
    const frame = element.getBoundingClientRect();
    const caption = element.querySelector('figcaption').getBoundingClientRect();
    const image = element.querySelector('img').getBoundingClientRect();
    return [caption, image].every((bounds) => bounds.left >= frame.left && bounds.right <= frame.right);
  }), `${selector} artwork or credit overflows its frame`);
}

async function checkPokemonMerch(page) {
  const owned = page.locator('#pokemon-merch-owned');
  const ownedIds = await owned.locator('[data-pokemon-merch-item]').evaluateAll((items) => (
    items.map((item) => item.dataset.pokemonMerchItem)
  ));
  const expectedOwned = [
    '8809644509670', '8809644503258', '8809644504989',
    '8809644504101', '8800305760874', '8800305760997', '196566198340',
  ];
  assert(expectedOwned.every((id) => ownedIds.includes(id)), 'Pokémon shelf lost a tag-identified plush');
  assert(ownedIds.length === expectedOwned.length, 'Pokémon owned plush total does not match the inventory');
  assert((await owned.locator('.pokemon-collection-preview-heading p').textContent()).startsWith(`${ownedIds.length} plush friends`), 'Pokémon shelf count is stale');
  assert((await owned.locator('[data-pokemon-merch-item="196566198340"]').textContent()).includes('14 in.'), 'Sprigatito Squishmallow lost its tag size');
  assert(await owned.getAttribute('data-merch-status') === 'at-home', 'Owned Pokémon plushies were incorrectly marked as incoming');
  assert(await owned.locator('img').count() === 0, 'Pokémon collection should stay a text-only inventory');

  const additions = page.locator('#pokemon-merch-additions');
  const productIds = await additions.locator('[data-pokemon-merch-item]').evaluateAll((items) => (
    items.map((item) => item.dataset.pokemonMerchItem)
  ));
  const expectedProducts = [
    '701E13307', '701E13508', '73-10138-101', '701E12644', '701E12216',
    '701-97065', '72-10020-101', '72-10896-101', '72-10169-101', '701E13737',
    're-ment-terrarium-12-03', 're-ment-terrarium-ex-paldea-04',
    're-ment-romantic-collection-03', 're-ment-terrarium-14-01',
  ];
  assert(productIds.length === expectedProducts.length && expectedProducts.every((id) => productIds.includes(id)), 'Pokémon shelf does not match the public order list');
  assert((await additions.locator('.pokemon-collection-preview-heading p').textContent()).startsWith(`${productIds.length} additions`), 'Pokémon incoming shelf count is stale');
  assert(new Set(productIds).size === productIds.length, 'Pokémon shelf duplicates an ordered item');
  const allIds = [...ownedIds, ...productIds];
  assert(new Set(allIds).size === allIds.length, 'Pokémon shelf duplicates an item across owned and ordered groups');
  assert(await additions.getAttribute('data-merch-status') === 'on-the-way', 'Pokémon order was incorrectly marked as at home');
  assert(!/C\$|\$\d|¥|\bJPY\b|shopping cart|SKU:|order number/i.test(await additions.innerText()), 'Pokémon shelf exposes shopping-cart or receipt details');
  assert(!/photo|picture/i.test(await page.locator('#plush-shelf').innerText()), 'Pokémon inventory still promises collection photos');
  const gifts = page.locator('#pokemon-gifts .gift-batch');
  assert(await gifts.count() === giftShelfData.batches.length, 'Pokémon gift drawer lost a parcel');
  for (const batch of giftShelfData.batches) {
    const parcel = page.locator(`#pokemon-gifts [data-gift-batch-id="${batch.id}"]`);
    assert(await parcel.getAttribute('data-gift-state') === batch.state, 'Gift state does not match the public manifest');
    for (const count of batch.summary) {
      assert((await parcel.locator(`[data-gift-kind="${count.kind}"] dd`).textContent()).trim() === String(count.quantity), 'Gift quantity does not match the public manifest');
    }
    if (batch.state === 'sealed') {
      assert(await parcel.locator('[data-pokemon-merch-item], img, a, script, template, [hidden]').count() === 0, 'Sealed gifts include identity-bearing content');
    } else {
      assert((await parcel.locator('h4').textContent()) === `gifts for ${batch.recipient}`, 'Revealed gift recipient is incorrect');
      assert(await parcel.locator('[data-pokemon-merch-item]').count() === batch.items.length, 'Revealed gift items are incomplete');
    }
  }

  const wishlist = page.locator('#pokemon-merch-wishlist');
  assert(!(await wishlist.evaluate((element) => element.open)), 'Pokémon wishlist should start collapsed');
  const summary = wishlist.locator('summary');
  await summary.scrollIntoViewIfNeeded();
  await summary.focus();
  await summary.press('Enter');
  assert(await wishlist.evaluate((element) => element.open), 'Pokémon wishlist did not open with the keyboard');
  assert(await wishlist.locator('.pokemon-merch-card').count() === 3, 'Pokémon wishlist lost an existing collection goal');
  await summary.press('Enter');
  assert(!(await wishlist.evaluate((element) => element.open)), 'Pokémon wishlist did not close with the keyboard');
  assert(await page.locator('#main').evaluate((element) => element.scrollWidth <= element.clientWidth), 'Pokémon merch shelf overflows horizontally');
}

async function installStaleSearchBundle(page) {
  await page.route('**/data/search-index.js', (route) => route.fulfill({
    contentType: 'application/javascript; charset=utf-8',
    body: `window.me0wberrySearchIndex = { posts: [{
      title: 'stale cached post',
      date: 'old cache',
      category: 'games',
      url: '/posts/games/stale-cached-post.html',
      text: 'stale cached post'
    }] };`,
  }));
}

async function checkCactusLinks(page) {
  const mobile = page.viewportSize().width <= 768;
  if (mobile) await page.locator('#mobile-back').click();
  const sidebarLink = page.locator('#sidebar-sub [data-cactus-link]');
  await sidebarLink.focus();
  await sidebarLink.press('Enter');
  assert(await page.locator('#panel-cactus').isVisible(), 'sidebar easter egg did not open with the keyboard');
  await page.locator('#panel-cactus .panel-close').click();

  for (const playerOpen of (mobile ? [false] : [true, false])) {
    if (!mobile) {
      await page.evaluate((open) => open ? openPanel('panel-player') : closePanel('panel-player'), playerOpen);
    }
    await page.evaluate(() => openPanel('panel-favs'));
    const footer = page.locator('#panel-favs .favs-him');
    await footer.scrollIntoViewIfNeeded();
    const reachable = await footer.evaluate((button) => {
      const bounds = button.getBoundingClientRect();
      const topmost = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      return {
        clickable: button === topmost || button.contains(topmost),
        pink: getComputedStyle(button).color === getComputedStyle(document.querySelector('#bio-likes .him-trigger')).color,
      };
    });
    assert(reachable.clickable, `Favs footer is covered or unreachable with player ${playerOpen ? 'open' : 'closed'}`);
    assert(reachable.pink, 'Favs easter egg does not use the Likes link pink');
    await footer.click();
    assert(await page.locator('#panel-cactus').isVisible(), 'Favs easter egg did not open by pointer');
    await page.locator('#panel-cactus .panel-close').click();
  }
  assert(
    await sidebarLink.evaluate((link) => getComputedStyle(link).color === getComputedStyle(document.querySelector('#bio-likes .him-trigger')).color),
    'sidebar easter egg does not use the Likes link pink',
  );
  if (!mobile) await page.evaluate(() => openPanel('panel-player'));
  await page.evaluate(() => openPanel('panel-favs'));
}

function publicPathForFile(filePath) {
  const relative = path.relative(ROOT, filePath).split(path.sep).join('/');
  if (relative === 'index.html') return '/?entered=1';
  if (relative.endsWith('/index.html')) return `/${relative.slice(0, -'index.html'.length)}`;
  return `/${relative}`;
}

async function checkTypography(page, label, scale = 1) {
  const problems = await page.evaluate(({ roles, scale }) => {
    const problems = [];
    const close = (actual, expected) => Math.abs(Number.parseFloat(actual) - expected) < 0.05;
    const bodyStyle = getComputedStyle(document.body);
    if (!close(bodyStyle.fontSize, 14 * scale)) problems.push(`page body is ${bodyStyle.fontSize}`);
    for (const role of roles) {
      for (const selector of role.selectors) {
        for (const element of document.querySelectorAll(selector)) {
          const style = getComputedStyle(element);
          if (style.fontFamily.includes('Press Start 2P')) continue;
          if (!close(style.fontSize, role.size * scale) || !close(style.lineHeight, role.size * role.leading * scale)) {
            problems.push(`${selector}: ${style.fontSize}/${style.lineHeight}, expected ${role.name}`);
          }
        }
      }
    }
    return [...new Set(problems)].slice(0, 12);
  }, { roles: TYPOGRAPHY_ROLES, scale });
  assert(!problems.length, `${label} typography drift:\n${problems.join('\n')}`);
}

async function smokePublicPages(browser, baseUrl) {
  const publicPaths = listPublicHtmlFiles(ROOT).map(publicPathForFile);
  const batchSize = 4;
  const viewports = [
    { label: 'desktop', viewport: { width: 1100, height: 760 } },
    { label: 'mobile', viewport: { width: 390, height: 844 } },
  ];

  for (const mode of viewports) {
    for (let index = 0; index < publicPaths.length; index += batchSize) {
      const batch = publicPaths.slice(index, index + batchSize);
      await Promise.all(batch.map(async (publicPath) => {
        const page = await browser.newPage({ viewport: mode.viewport });
        await blockExternalRequests(page);
        const problems = [];
        page.on('pageerror', (error) => problems.push(error.message));
        page.on('response', (response) => {
          if (response.url().startsWith(baseUrl) && response.status() >= 400) {
            problems.push(`${response.status()} ${response.url()}`);
          }
        });

        try {
          await page.goto(`${baseUrl}${publicPath}`, { waitUntil: 'domcontentloaded' });
          await page.waitForTimeout(100);
          if (publicPath !== '/gifypet/pet.html') await checkTypography(page, `${publicPath} (${mode.label})`);
          const overflows = await page.evaluate(() => (
            document.documentElement.scrollWidth > document.documentElement.clientWidth + 1
          ));
          if (overflows) problems.push('page overflows horizontally');
          problems.push(...await page.evaluate(() => window.sitePolicyViolations));
          const undersizedPixelText = await page.evaluate(() => Array.from(document.querySelectorAll('body *'))
            .filter((element) => {
              const style = getComputedStyle(element);
              const hasOwnText = Array.from(element.childNodes).some((node) => (
                node.nodeType === Node.TEXT_NODE && node.textContent.trim()
              ));
              return hasOwnText
                && element.getClientRects().length > 0
                && style.fontFamily.includes('Press Start 2P')
                && Number.parseFloat(style.fontSize) > 0
                && Number.parseFloat(style.fontSize) < 7;
            })
            .slice(0, 4)
            .map((element) => `${element.tagName.toLowerCase()}.${element.className || '(no class)'} (${getComputedStyle(element).fontSize})`));
          if (undersizedPixelText.length) {
            problems.push(`pixel text below the shared 7px minimum: ${undersizedPixelText.join(', ')}`);
          }
          assert(
            problems.length === 0,
            `${publicPath} failed the ${mode.label} public-page smoke test:\n${problems.join('\n')}`,
          );
        } finally {
          await page.close();
        }
      }));
    }
  }

  return publicPaths.length;
}

async function checkPostStudioAuthentication(browser) {
  const token = randomBytes(32).toString('hex');
  const staleToken = randomBytes(32).toString('hex');
  const storageKey = 'me0wberry_post_studio_token';
  const calls = [];
  const pages = [];
  const problems = [];
  const server = createStudioServer({
    token,
    createPostHandler: async (payload) => {
      calls.push(payload);
      return { post: 'posts/games/browser-auth-fixture.html', index: 'posts/games/index.json', images: [] };
    },
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const studioUrl = `http://127.0.0.1:${server.address().port}`;

    async function newStudioPage(setup) {
      const page = await browser.newPage({ viewport: { width: 1000, height: 760 } });
      pages.push(page);
      await blockExternalRequests(page);
      page.on('pageerror', (error) => problems.push(error.message));
      if (setup) await setup(page);
      return page;
    }

    async function submitFixture(page, title) {
      const previousCalls = calls.length;
      await page.locator('#title').fill(title);
      await page.locator('#content').fill('Browser authentication regression fixture.');
      const [response] = await Promise.all([
        page.waitForResponse((response) => (
          response.url() === `${studioUrl}/api/create-post` && response.request().method() === 'POST'
        )),
        page.locator('.studio-submit').click(),
      ]);
      assert(response.status() === 200, 'Post Studio rejected an unlocked browser session');
      await page.waitForFunction(() => document.querySelector('#status').classList.contains('is-success'));
      assert(calls.length === previousCalls + 1, 'Post Studio did not invoke its injected writer exactly once');
      assert(calls.at(-1).title === title, 'Post Studio did not submit the entered title');
      assert(calls.at(-1).content === 'Browser authentication regression fixture.', 'Post Studio did not submit the entered content');
    }

    const locked = await newStudioPage();
    let lockedWriteRequests = 0;
    locked.on('request', (request) => {
      if (request.url() === `${studioUrl}/api/create-post`) lockedWriteRequests += 1;
    });
    await locked.goto(`${studioUrl}/`, { waitUntil: 'domcontentloaded' });
    assert((await locked.locator('#status').textContent()).includes('private link'), 'Post Studio did not explain how to unlock a fresh session');
    await locked.locator('#title').fill('Locked browser fixture');
    await locked.locator('#content').fill('This must never reach the writer.');
    await locked.locator('.studio-submit').click();
    await locked.waitForTimeout(100);
    assert(lockedWriteRequests === 0 && calls.length === 0, 'Post Studio sent a write request from a locked session');
    assert((await locked.locator('#status').textContent()).includes('unlock this editor'), 'Post Studio lost its unlock instruction after a locked submission');

    const unlocked = await newStudioPage();
    await unlocked.goto(`${studioUrl}/#token=${token}`, { waitUntil: 'domcontentloaded' });
    assert(new URL(unlocked.url()).hash === '', 'Post Studio left the startup credential in the address bar');
    assert(await unlocked.evaluate(({ key, expected }) => sessionStorage.getItem(key) === expected, { key: storageKey, expected: token }), 'Post Studio did not retain the startup credential for this tab');
    await unlocked.reload({ waitUntil: 'domcontentloaded' });
    assert(new URL(unlocked.url()).hash === '', 'Post Studio restored a credential fragment on reload');
    await submitFixture(unlocked, 'Reloaded browser fixture');

    await unlocked.goto(`${studioUrl}/#token=${staleToken}`, { waitUntil: 'domcontentloaded' });
    await unlocked.waitForFunction(() => window.location.hash === '');
    await unlocked.locator('#title').fill('Expired browser fixture');
    await unlocked.locator('#content').fill('Keep this draft while reopening the current private link.');
    const previousCalls = calls.length;
    const [expiredResponse] = await Promise.all([
      unlocked.waitForResponse((response) => (
        response.url() === `${studioUrl}/api/create-post` && response.request().method() === 'POST'
      )),
      unlocked.locator('.studio-submit').click(),
    ]);
    assert(expiredResponse.status() === 401, 'Post Studio accepted an expired browser credential');
    await unlocked.waitForFunction(() => document.querySelector('#status').textContent.includes('private link printed'));
    assert(calls.length === previousCalls, 'Post Studio invoked its writer for an expired credential');

    await unlocked.goto(`${studioUrl}/#token=${token}`, { waitUntil: 'domcontentloaded' });
    await unlocked.waitForFunction(() => window.location.hash === '');
    assert(new URL(unlocked.url()).hash === '', 'Post Studio left a refreshed startup credential in the address bar');
    assert(await unlocked.evaluate(({ key, expected }) => sessionStorage.getItem(key) === expected, { key: storageKey, expected: token }), 'Post Studio did not replace an expired stored credential with the fresh link');
    assert(await unlocked.locator('#title').inputValue() === 'Expired browser fixture', 'Reopening the current private link discarded the existing draft');
    await submitFixture(unlocked, 'Refreshed browser fixture');

    const withoutStorage = await newStudioPage(async (page) => {
      await page.addInitScript(() => {
        Object.defineProperty(window, 'sessionStorage', {
          configurable: true,
          get() { throw new DOMException('Storage is unavailable for this fixture.', 'SecurityError'); },
        });
      });
    });
    await withoutStorage.goto(`${studioUrl}/#token=${token}`, { waitUntil: 'domcontentloaded' });
    assert(new URL(withoutStorage.url()).hash === '', 'Post Studio left the startup credential in the address bar when storage was unavailable');
    await submitFixture(withoutStorage, 'Storage unavailable browser fixture');

    const editing = await newStudioPage();
    const imageFixture = {
      name: 'selected-photo.gif',
      mimeType: 'image/gif',
      buffer: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
    };
    await editing.goto(`${studioUrl}/#token=${token}`, { waitUntil: 'domcontentloaded' });
    await editing.locator('#category').selectOption('stubby');
    await editing.locator('#title').fill('Keep my written draft');
    await editing.locator('#content').fill('Keep this text when switching categories.');
    await editing.locator('#optimize-images').uncheck();
    await editing.locator('#existingImages').fill('old-cat-photo.webp');
    await editing.locator('#imageUrl').fill('/images/stubby/old-cat-photo.webp');
    await editing.locator('#images').setInputFiles(imageFixture);
    assert(await editing.locator('#image-list li').count() === 1, 'Post Studio did not list the selected upload');
    await editing.locator('#category').selectOption('beauty');
    assert(
      await editing.locator('#images').evaluate((input) => input.files.length) === 0
        && await editing.locator('#image-list li').count() === 0
        && await editing.locator('#existingImages').inputValue() === ''
        && await editing.locator('#imageUrl').inputValue() === '',
      'Post Studio retained uploads or image references after changing categories',
    );
    assert(
      await editing.locator('#title').inputValue() === 'Keep my written draft'
        && await editing.locator('#content').inputValue() === 'Keep this text when switching categories.'
        && !(await editing.locator('#optimize-images').isChecked())
        && (await editing.locator('#image-help').textContent()).includes('images/beauty/'),
      'Post Studio discarded written content or settings instead of clearing only category-specific images',
    );
    await editing.locator('#category').selectOption('stubby');
    await editing.locator('#category').selectOption('beauty');
    await submitFixture(editing, 'Category change browser fixture');
    assert(
      calls.at(-1).category === 'beauty' && calls.at(-1).images.length === 0
        && calls.at(-1).existingImages === '' && calls.at(-1).imageUrl === '',
      'Post Studio submitted images from a previous category after switching back and forth',
    );

    await editing.locator('#category').selectOption('food');
    await editing.locator('#existingImages').fill('reused-food-photo.webp');
    await editing.locator('#imageUrl').fill('/images/food/cover.webp');
    await editing.locator('#images').setInputFiles(imageFixture);
    let disabledDuringRequest = false;
    await editing.route('**/api/create-post', async (route) => {
      disabledDuringRequest = await editing.locator('#category').isDisabled()
        && await editing.locator('#images').isDisabled()
        && await editing.locator('.studio-submit').isDisabled();
      await route.continue();
    });
    await submitFixture(editing, 'Image reset browser fixture');
    assert(
      disabledDuringRequest && calls.at(-1).category === 'food'
        && calls.at(-1).images.length === 1 && calls.at(-1).images[0].name === imageFixture.name
        && calls.at(-1).existingImages === 'reused-food-photo.webp'
        && calls.at(-1).imageUrl === '/images/food/cover.webp',
      'Post Studio changed or omitted its captured form values while creating a post',
    );
    assert(
      await editing.locator('#images').evaluate((input) => input.files.length) === 0
        && await editing.locator('#image-list li').count() === 0
        && await editing.locator('#existingImages').inputValue() === ''
        && await editing.locator('#imageUrl').inputValue() === ''
        && await editing.locator('#title').inputValue() === 'Image reset browser fixture'
        && await editing.locator('#category').isEnabled(),
      'Post Studio did not clear completed image selections while preserving the written draft and restoring the form',
    );

    await editing.unroute('**/api/create-post');
    await editing.route('**/api/create-post', (route) => route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Simulated creation failure.' }),
    }));
    await editing.locator('#existingImages').fill('retry-photo.webp');
    await editing.locator('#imageUrl').fill('/images/food/retry.webp');
    await editing.locator('#images').setInputFiles(imageFixture);
    const callsBeforeFailure = calls.length;
    await editing.locator('.studio-submit').click();
    await editing.waitForFunction(() => document.querySelector('#status').classList.contains('is-error')
      && !document.querySelector('#category').disabled);
    assert(
      calls.length === callsBeforeFailure
        && await editing.locator('#images').evaluate((input) => input.files.length) === 1
        && await editing.locator('#image-list li').count() === 1
        && await editing.locator('#existingImages').inputValue() === 'retry-photo.webp'
        && await editing.locator('#imageUrl').inputValue() === '/images/food/retry.webp'
        && await editing.locator('#title').inputValue() === 'Image reset browser fixture',
      'Post Studio discarded images or written content after a failed submission',
    );

    assert(problems.length === 0, `Post Studio reported browser errors:\n${problems.join('\n')}`);
  } catch (error) {
    // Navigation errors can include the fixture URL; never print a credential.
    const message = String(error.message).split(token).join('[redacted]').split(staleToken).join('[redacted]');
    throw new Error(message);
  } finally {
    await Promise.allSettled(pages.map((page) => page.close()));
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
}

async function checkSecurityBoundaries(browser, baseUrl) {
  const postPath = JSON.parse(fs.readFileSync(path.join(ROOT, 'posts/games/index.json'), 'utf8'))[0].file;
  const title = 'needle <img src=x onerror="window.injectedFromData=1">';
  const records = [
    { title, date: '<b>test date</b>', category: 'games', file: postPath, url: `/${postPath}`, text: 'needle' },
    { title: 'needle unsafe destination', category: 'games', url: 'javascript:alert(1)', text: 'needle' },
    { title: 'needle external destination', category: 'games', url: 'https://example.invalid/', text: 'needle' },
  ];
  const prepare = async (page) => {
    await page.route('**/posts/games/index.json*', (route) => route.fulfill({ json: records }));
    await page.route('**/data/search-index.json*', (route) => route.fulfill({ json: { posts: records } }));
  };
  const home = await openCheckedPage(browser, `${baseUrl}/?entered=1`, { width: 1280, height: 900 }, prepare);
  try {
    await home.waitForFunction((expected) => document.getElementById('latest-games').textContent.includes(expected), title);
    assert(await home.locator('#latest-games img, #latest-games b').count() === 0, 'home interpreted post metadata as HTML');
    assert(await home.locator('#latest-games a').evaluate((link, expected) => new URL(link.href).pathname === `/${expected}` && new URL(link.href).origin === location.origin, postPath), 'home accepted an unsafe post destination');
    assert(await home.locator('#posts-games li').count() === 0, 'home rendered unsafe post destinations');
    await home.evaluate(() => {
      const script = document.createElement('script');
      script.textContent = 'window.injectedUnexpectedScript=1';
      document.body.appendChild(script);
      const image = document.createElement('img');
      image.setAttribute('onerror', 'window.injectedUnexpectedHandler=1');
      document.body.appendChild(image);
      image.dispatchEvent(new Event('error'));
      const frame = document.createElement('iframe');
      frame.src = 'https://example.invalid/unapproved-frame';
      document.body.appendChild(frame);
    });
    await home.waitForTimeout(100);
    assert(await home.evaluate(() => !window.injectedUnexpectedScript && !window.injectedUnexpectedHandler), 'CSP allowed arbitrary inline code');
    const violations = await home.evaluate(() => window.sitePolicyViolations.join('\n'));
    assert(violations.includes('script-src-elem: inline') && violations.includes('script-src-attr: inline'), 'browser did not enforce script and handler CSP');
    assert(violations.includes('frame-src:'), 'browser allowed an unapproved frame');
  } finally { await home.close(); }

  const archive = await openCheckedPage(browser, `${baseUrl}/archive/games/`, { width: 1280, height: 900 }, prepare);
  try {
    await archive.waitForFunction((expected) => document.getElementById('archive-list').textContent.includes(expected), title);
    assert(await archive.locator('#archive-list img, #archive-list b').count() === 0, 'archive interpreted metadata as HTML');
    assert(await archive.locator('#archive-list a').count() === 1, 'archive accepted unsafe destinations');
  } finally { await archive.close(); }

  const search = await openCheckedPage(browser, `${baseUrl}/archive/`, { width: 1280, height: 900 }, prepare);
  try {
    await search.locator('#archive-search').fill('needle');
    assert(await search.locator('.archive-search-result').count() === 1, 'search accepted unsafe destinations');
    assert(await search.locator('.archive-search-result-title').textContent() === title, 'search changed literal metadata');
    assert(await search.locator('.archive-search-result img').count() === 0, 'search interpreted metadata as HTML');
    await search.locator('#archive-search').fill('<img src=x onerror="window.injectedFromSearch=1">');
    assert(await search.locator('#archive-search-status').textContent().then((text) => text.includes('<img')), 'search query was not displayed literally');
    assert(await search.evaluate(() => !window.injectedFromSearch && !window.injectedFromData), 'search query or metadata executed');
  } finally { await search.close(); }

  const authored = securePublicHtml(buildPostHtml({ category: 'games', title: 'Security fixture', date: 'test only',
    content: '<p onclick="window.pastedScript=1">safe formatting <strong>stays</strong></p><script>window.pastedScript=1</script><img src="../../images/cat-avatar_2.png" onload="window.pastedScript=1" alt="test cat">',
    images: [], imageUrl: '', lately: {} }));
  const post = await openCheckedPage(browser, `${baseUrl}/posts/games/security-fixture.html`, { width: 1280, height: 900 }, async (page) => {
    await page.route('**/posts/games/security-fixture.html', (route) => route.fulfill({ contentType: 'text/html', body: authored }));
  });
  try {
    assert(await post.locator('.post-content strong').textContent() === 'stays', 'sanitizer removed ordinary formatting');
    assert(await post.locator('.post-content [onclick], .post-content [onload], .post-content script').count() === 0, 'pasted code survived sanitization');
    assert(await post.evaluate(() => !window.pastedScript), 'pasted code executed in a generated post');
    assert((await post.evaluate(() => window.sitePolicyViolations)).length === 0, 'sanitized post violates its generated CSP');
  } finally { await post.close(); }
}

async function run() {
  const server = await startServer();
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch(browserOptions());
  let smokePageCount = 0;

  try {
    await checkPostStudioAuthentication(browser);
    await checkSecurityBoundaries(browser, baseUrl);
    const missing = await browser.newPage({ viewport: { width: 1000, height: 760 } });
    await blockExternalRequests(missing);
    const missingAssetProblems = [];
    missing.on('response', (response) => {
      if (response.url().startsWith(baseUrl)
          && response.request().resourceType() !== 'document'
          && response.status() >= 400) {
        missingAssetProblems.push(response.status() + ' ' + response.url());
      }
    });
    const missingResponse = await missing.goto(baseUrl + '/missing/deeper/page', { waitUntil: 'domcontentloaded' });
    await missing.waitForTimeout(250);
    assert(missingResponse.status() === 404, 'nested missing route did not return the custom 404 status');
    assert(await missing.locator('#error-heading').isVisible(), 'custom 404 content did not render at a nested URL');
    assert(missingAssetProblems.length === 0, 'custom 404 requested broken nested assets:\n' + missingAssetProblems.join('\n'));
    assert(
      await missing.locator('.error-avatar img').evaluate((image) => image.complete && image.naturalWidth > 0),
      'custom 404 image did not load at a nested URL',
    );
    assert(
      await missing.locator('.error-actions a').first().evaluate((link) => {
        const pathname = new URL(link.href).pathname;
        return pathname === '/' || pathname === '/index.html';
      }),
      'custom 404 home link did not resolve to the site root',
    );
    assert(await missing.locator('.error-reserved-frame').isVisible(), 'desktop 404 reserved artwork frame is hidden');
    const errorWindowBox = await missing.locator('.error-window').boundingBox();
    const errorFrameBox = await missing.locator('.error-reserved-frame').boundingBox();
    assert(
      errorWindowBox && errorFrameBox && errorFrameBox.x >= errorWindowBox.x + errorWindowBox.width,
      'desktop 404 reserved artwork frame overlaps the error window',
    );
    await missing.close();

    const mobileMissing = await openCheckedPage(browser, `${baseUrl}/404.html`, { width: 390, height: 844 });
    assert(await mobileMissing.locator('.error-reserved-frame').isHidden(), 'mobile 404 kept its secondary reserved artwork frame');
    await mobileMissing.close();

    const welcome = await openCheckedPage(browser, `${baseUrl}/`, { width: 1280, height: 800 });
    assert(new URL(welcome.url()).pathname === '/welcome/index.html', 'a fresh session did not begin on the welcome page');
    await checkCreditedPersona(welcome, '.welcome-persona-sticker', 'bonus-doodle');
    const welcomeWindowBox = await welcome.locator('.welcome-window').boundingBox();
    const welcomeFrameBox = await welcome.locator('.welcome-persona-sticker').boundingBox();
    assert(
      welcomeWindowBox && welcomeFrameBox && welcomeFrameBox.x >= welcomeWindowBox.x + welcomeWindowBox.width,
      'desktop welcome doodle overlaps the entrance window',
    );
    await welcome.evaluate(() => {
      localStorage.setItem('me0wberry_passport_v1', JSON.stringify({
        stamps: ['wander', 'naranya', 'love-ball', 'pixel-cat'],
      }));
    });
    await welcome.reload({ waitUntil: 'domcontentloaded' });
    assert(await welcome.locator('[data-passport-progress]').isVisible(), 'completed passport progress is hidden on welcome');
    assert(await welcome.locator('[data-passport-slot].is-stamped').count() === 4, 'passport did not render all saved stamps');
    assert(await welcome.locator('.welcome-shell').evaluate(async (shell) => {
      await Promise.all(shell.getAnimations().map((animation) => animation.finished));
      const { left, right, top, bottom } = shell.getBoundingClientRect();
      return Math.abs(left + right - innerWidth) <= 2 && Math.abs(top + bottom - innerHeight) <= 2;
    }), 'desktop welcome layout is not centered with the passport visible');
    assert(await welcome.evaluate(() => (
      document.querySelector('.welcome-deco-strawberry').getBoundingClientRect().top
        >= document.querySelector('.welcome-meta').getBoundingClientRect().bottom
    )), 'welcome strawberry overlaps the footer links');
    await welcome.setViewportSize({ width: 1280, height: 420 });
    await welcome.locator('.welcome-meta a').last().scrollIntoViewIfNeeded();
    assert(await welcome.evaluate(() => document.body.scrollTop > 0), 'short desktop welcome cannot scroll to the footer');
    await welcome.setViewportSize({ width: 1280, height: 800 });
    await welcome.locator('[data-passport-reward]').click();
    assert(await welcome.locator('[data-passport-dialog]').evaluate((dialog) => dialog.open), 'passport reward did not open');
    await welcome.locator('[data-passport-envelope]').click();
    await welcome.locator('[data-passport-postcard-stage].is-revealed').waitFor({ state: 'visible' });
    await welcome.locator('[data-passport-postcard]').click();
    assert(await welcome.locator('[data-passport-postcard]').getAttribute('aria-pressed') === 'true', 'passport postcard did not flip');
    await welcome.locator('[data-passport-close]').click();
    await Promise.all([
      welcome.waitForURL(`${baseUrl}/`),
      welcome.locator('#welcome-enter').click(),
    ]);
    assert(
      await welcome.evaluate(() => sessionStorage.getItem('me0wberry_entered')) === '1',
      'entering the site did not persist for the current tab session',
    );
    await welcome.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await welcome.waitForTimeout(100);
    assert(new URL(welcome.url()).pathname === '/', 'an entered session was sent back to welcome');
    await welcome.close();

    const mobileWelcome = await openCheckedPage(browser, `${baseUrl}/welcome/`, { width: 390, height: 844 });
    await checkCreditedPersona(mobileWelcome, '.welcome-persona-sticker', 'bonus-doodle');
    const mobileWelcomeBox = await mobileWelcome.locator('.welcome-window').boundingBox();
    const mobileStickerBox = await mobileWelcome.locator('.welcome-persona-sticker').boundingBox();
    assert(mobileStickerBox.y >= mobileWelcomeBox.y + mobileWelcomeBox.height, 'mobile welcome doodle overlaps the entry actions');
    assert(mobileWelcomeBox.x >= 15, 'mobile welcome lost its side gutters');
    assert(await mobileWelcome.evaluate(() => (
      document.body.scrollWidth <= document.body.clientWidth && document.documentElement.scrollWidth <= innerWidth
    )), 'mobile welcome artwork causes horizontal scrolling');
    await mobileWelcome.close();

    const searchPosts = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'data', 'search-index.json'), 'utf8'),
    ).posts;
    const latestGamesTitle = searchPosts.find((post) => post.category === 'games').title;
    const latestPokemonTitle = searchPosts.find((post) => (
      post.category === 'games' && /pok[eé]mon/i.test(`${post.title || ''} ${post.text || ''}`)
    )).title;
    const latestWarframeTitle = searchPosts.find((post) => (
      /warframe/i.test(`${post.title || ''} ${post.text || ''}`)
    )).title;
    const latestSanrioTitle = searchPosts.find((post) => (
      /sanrio|pochacco|cinnamoroll|my melody|hello kitty|chococat|kuromi|pompompurin/i.test(`${post.title || ''} ${post.text || ''}`)
    )).title;
    const latestSplatoonTitle = searchPosts.find((post) => (
      /splatoon/i.test(`${post.title || ''} ${post.text || ''}`)
    )).title;
    let desktopPetRequests;
    const desktop = await openCheckedPage(
      browser,
      `${baseUrl}/?entered=1`,
      { width: 1440, height: 900 },
      async (page) => {
        desktopPetRequests = recordPetRequests(page);
        await installStaleSearchBundle(page);
      },
    );
    assert(
      (await desktop.locator('#latest-games').textContent()).includes(latestGamesTitle),
      'homepage preferred a stale bundled post index over the current category index',
    );
    assert(await desktop.locator('#topbar').isVisible(), 'desktop topbar is not visible');
    assert(await desktop.locator('#sidebar').isVisible(), 'desktop sidebar is not visible');
    const bioMetrics = await desktop.locator('#panel-bio').evaluate((panel) => {
      const panelRect = panel.getBoundingClientRect();
      const mainRect = panel.parentElement.getBoundingClientRect();
      return {
        widthGap: mainRect.width - panelRect.width,
        heightGap: mainRect.height - panelRect.height,
        resizeVisible: getComputedStyle(panel.querySelector('.panel-resize')).display !== 'none',
      };
    });
    assert(bioMetrics.widthGap <= 26, 'desktop Hello window does not fill the workspace width');
    assert(bioMetrics.heightGap <= 26, 'desktop Hello window does not fill the workspace height');
    assert(!bioMetrics.resizeVisible, 'full-sized Hello window still exposes its resize handle');
    const currentCopy = await desktop.locator('#bio-about .bio-current-card').textContent();
    assert(currentCopy.includes('pokémon scarlet / splatoon 3 / aram mayhem'), 'Hello playing copy is out of date');
    assert(currentCopy.includes('aapi artists / splatoon soundtracks / 楽音'), 'Hello listening copy is out of date');
    assert(currentCopy.includes('projects ˖° / this and that :3'), 'Hello helping copy is out of date');
    assert(await desktop.locator('.currently-row').filter({ hasText: 'helping' }).locator('a, button, [onclick]').count() === 0, 'Hello helping copy still opens a project link');
    assert((await desktop.locator('#bio-likes').textContent()).includes('disorganised chaos'), 'Hello dislikes are missing the chosen new entry');
    assert((await desktop.locator('#bio-dni').textContent()).includes('people who are willfully ignorant / unwilling to educate themselves'), 'DNI list is missing the requested addition');
    assert(await desktop.locator('#bio-likes button').filter({ hasText: 'dni list' }).count() === 1, 'Hello dislikes do not link to the DNI list');
    assert(!(await desktop.locator('#bio-likes').textContent()).includes('maga / trumpies'), 'Hello dislikes still duplicate the DNI copy');

    await desktop.waitForFunction(() => document.documentElement.classList.contains('player-visibility-ready'));
    const fullsizePanelIds = [
      'panel-bio',
      'panel-lately',
      'panel-favs',
      'panel-projects',
      'panel-games',
      'panel-music',
      'panel-food',
      'panel-stubby',
      'panel-beauty',
    ];
    for (const panelId of fullsizePanelIds) {
      await desktop.evaluate((id) => openPanel(id), panelId);
      const panelMetrics = await desktop.locator(`#${panelId}`).evaluate((panel) => {
        const panelRect = panel.getBoundingClientRect();
        const mainRect = panel.parentElement.getBoundingClientRect();
        return {
          widthGap: mainRect.width - panelRect.width,
          heightGap: mainRect.height - panelRect.height,
          resizeVisible: getComputedStyle(panel.querySelector('.panel-resize')).display !== 'none',
          titlebarCursor: getComputedStyle(panel.querySelector('.panel-titlebar')).cursor,
          zIndex: Number(getComputedStyle(panel).zIndex),
        };
      });
      const playerZIndex = Number(await desktop.locator('#panel-player').evaluate((panel) => getComputedStyle(panel).zIndex));
      assert(panelMetrics.widthGap <= 26, `${panelId} does not fill the workspace width`);
      assert(panelMetrics.heightGap <= 26, `${panelId} does not fill the workspace height`);
      assert(!panelMetrics.resizeVisible, `${panelId} still exposes its resize handle`);
      assert(panelMetrics.titlebarCursor === 'default', `${panelId} still looks draggable`);
      assert(playerZIndex > panelMetrics.zIndex, `the music player fell behind ${panelId}`);
    }
    await desktop.evaluate(() => openPanel('panel-bio'));
    const aboutTab = desktop.locator('#bio-tab-about');
    assert(await aboutTab.getAttribute('role') === 'tab', 'Hello navigation is missing tab semantics');
    await aboutTab.focus();
    await aboutTab.press('ArrowRight');
    assert(await desktop.locator('#bio-tab-likes').getAttribute('aria-selected') === 'true', 'Hello tabs did not support arrow-key selection');
    assert(await desktop.locator('#bio-likes').isVisible(), 'Hello tab panel did not follow arrow-key selection');
    assert(await desktop.locator('#bio-likes .reserved-memory-frame').isVisible(), 'Likes tab is missing its reserved picture window');
    const musicLike = desktop.locator('#bio-likes button').filter({ hasText: 'music' });
    assert(await musicLike.count() === 1, 'Likes list is missing its music link');
    assert((await desktop.locator('#panel-bio').textContent()).split('(๑˃́ꇴ˂̀๑)').length === 2, 'music kaomoji is repeated elsewhere in Hello');
    await musicLike.click();
    assert(await desktop.locator('#panel-music').isVisible(), 'Likes music link did not open the music window');
    await desktop.evaluate(() => openPanel('panel-bio'));
    await desktop.locator('#bio-tab-likes').click();
    await desktop.locator('#bio-likes button').filter({ hasText: 'dni list' }).click();
    assert(await desktop.locator('#bio-tab-dni').getAttribute('aria-selected') === 'true', 'Likes DNI shortcut did not select the DNI tab');
    assert(await desktop.locator('#bio-dni .reserved-memory-frame').isVisible(), 'DNI tab is missing its reserved picture window');
    await desktop.locator('#bio-tab-findme').click();
    assert(await desktop.locator('#bio-findme').isVisible(), 'Hello window tab did not switch');
    await checkCreditedPersona(desktop, '#bio-findme .bio-persona-portrait', 'full-body');
    assert(await desktop.locator('.bio-persona-portrait img').evaluate((image) => getComputedStyle(image).objectFit === 'contain'), 'Find Me portrait is cropped');
    await desktop.waitForFunction(() => Array.from(document.querySelectorAll('.bio-secondary-stage .reserved-memory-frame img'))
      .every((image) => image.complete && image.naturalWidth > 0));
    const discordTrigger = desktop.locator('#bio-findme button').filter({ hasText: 'discord' });
    await discordTrigger.click();
    assert(await desktop.locator('#discord-popup').isVisible(), 'Discord popup did not open');
    assert(await desktop.locator('#discord-popup').getAttribute('role') === 'dialog', 'Discord popup is missing dialog semantics');
    assert(await desktop.locator('#discord-popup').getAttribute('aria-hidden') === 'false', 'open Discord popup remained hidden from assistive technology');
    await desktop.waitForFunction(() => document.activeElement?.classList.contains('discord-ok'));
    assert(await desktop.locator('#discord-popup .discord-ok').evaluate((button) => button === document.activeElement), 'Discord popup did not receive focus');
    await desktop.keyboard.press('Escape');
    assert(!await desktop.locator('#discord-popup').isVisible(), 'Discord popup did not close');
    assert(await discordTrigger.evaluate((button) => button === document.activeElement), 'closing Discord did not restore focus');
    await aboutTab.click();
    const gamesNav = desktop.locator('#sidebar [data-opens="panel-games"]');
    await gamesNav.focus();
    await gamesNav.press('Enter');
    assert(await desktop.locator('#panel-games').isVisible(), 'keyboard navigation did not open a content window');
    assert(!await desktop.locator('#panel-bio').isVisible(), 'opening a content window did not close the previous one');
    await desktop.locator('#panel-games .panel-close').click();
    assert(!await desktop.locator('#panel-games').isVisible(), 'content window did not close');
    assert(await gamesNav.evaluate((item) => item === document.activeElement), 'closing a content window did not restore focus');
    await desktop.locator('.taskbar-start').click();
    assert(await desktop.locator('#panel-bio').isVisible(), 'taskbar Start did not restore the Hello window');
    const bioGamesLink = desktop.locator('#bio-about button.bio-topic-link').first();
    await bioGamesLink.click();
    assert(await desktop.locator('#panel-games').isVisible(), 'Hello topic link did not open its content window');
    await desktop.locator('#panel-games .panel-close').click();
    assert(
      await gamesNav.evaluate((item) => item === document.activeElement),
      'closing a window whose original opener became hidden did not focus its visible sidebar control',
    );
    for (const category of ['games', 'music', 'food', 'stubby', 'beauty']) {
      const categoryLinks = desktop.locator(`#latest-${category} a[href], #posts-${category} a[href]`);
      assert(await categoryLinks.count() > 0, `${category} homepage panel has no post links`);
      const hrefs = await categoryLinks.evaluateAll((links) => links.map((link) => link.href));
      assert(
        hrefs.every((href) => href && !href.includes('undefined') && href.includes(`/posts/${category}/`)),
        `${category} homepage panel contains an invalid post link`,
      );
    }
    await desktop.locator('#sidebar [data-opens="panel-favs"]').click();
    const favsPanel = desktop.locator('#panel-favs');
    const favsCaptura = favsPanel.locator('.favs-keepsake-captura img');
    const favsPlush = favsPanel.locator('.favs-keepsake-plush img');
    const favsPlaceholder = favsPanel.locator('.favs-keepsake-placeholder');
    await favsCaptura.waitFor({ state: 'visible' });
    await favsPlush.waitFor({ state: 'visible' });
    assert(await favsPlaceholder.isVisible(), 'wide Favs layout did not show its reserved third frame');
    await desktop.waitForFunction(() => Array.from(document.querySelectorAll('#panel-favs .favs-keepsake img'))
      .filter((image) => image.getClientRects().length > 0)
      .every((image) => image.complete && image.naturalWidth > 0));
    const favsBounds = await favsPanel.evaluate((panel) => {
      const bodyRect = panel.querySelector('.panel-body').getBoundingClientRect();
      const capturaRect = panel.querySelector('.favs-keepsake-captura').getBoundingClientRect();
      const plushRect = panel.querySelector('.favs-keepsake-plush').getBoundingClientRect();
      const placeholderRect = panel.querySelector('.favs-keepsake-placeholder').getBoundingClientRect();
      return {
        bodyBottom: bodyRect.bottom,
        capturaBottom: capturaRect.bottom,
        plushTop: plushRect.top,
        plushRight: plushRect.right,
        plushBottom: plushRect.bottom,
        placeholderTop: placeholderRect.top,
        placeholderLeft: placeholderRect.left,
        placeholderBottom: placeholderRect.bottom,
      };
    });
    assert(favsBounds.capturaBottom <= favsBounds.plushTop, 'Favs keepsakes overlap vertically on the default desktop');
    assert(favsBounds.plushRight <= favsBounds.placeholderLeft, 'Favs secondary keepsakes overlap each other');
    assert(Math.abs(favsBounds.plushTop - favsBounds.placeholderTop) <= 1, 'Favs secondary keepsakes are misaligned');
    assert(
      Math.max(favsBounds.plushBottom, favsBounds.placeholderBottom) <= favsBounds.bodyBottom + 1,
      'Favs keepsake tray overflowed the default desktop window',
    );
    await checkCactusLinks(desktop);
    await favsPanel.locator('.panel-close').click();
    const playerPanel = desktop.locator('#panel-player');
    await desktop.locator('#sidebar .nav-item').filter({ hasText: 'player' }).click();
    assert(await playerPanel.isVisible(), 'desktop player window did not come to the front');
    await playerPanel.locator('.panel-pin').click();
    assert(await playerPanel.locator('.panel-pin').getAttribute('aria-pressed') === 'true', 'player window did not pin');
    await desktop.locator('#sidebar [data-opens="panel-fidgets"]').click();
    const fidgets = desktop.locator('#panel-fidgets');
    assert(await fidgets.isVisible() && await desktop.locator('[data-taskbar-window="panel-fidgets"]').isVisible(), 'Fidgets did not take the desktop sidebar and taskbar spots');
    await fidgets.locator('[data-sprite-launch]').click();
    const desktopSpriteNote = desktop.locator('#sprite-note');
    assert(await desktopSpriteNote.isVisible() && await desktop.locator('[data-taskbar-window="sprite-note"]').isVisible(), 'desktop Fidgets could not launch the sprite');
    assert(await desktopSpriteNote.evaluate(note => note.getBoundingClientRect().right < document.getElementById('panel-fidgets').getBoundingClientRect().left), 'sprite covered the Fidgets drawer');
    const wideSpriteStart = await desktopSpriteNote.boundingBox();
    const wideSpriteGrip = desktopSpriteNote.locator('[data-sprite-grip]');
    const wideSpriteHandle = await wideSpriteGrip.boundingBox();
    await desktop.mouse.move(wideSpriteHandle.x + 15, wideSpriteHandle.y + 8);
    await desktop.mouse.down();
    await desktop.mouse.move(1438, 898, { steps: 8 });
    await desktop.waitForFunction(() => document.getElementById('sprite-note').style.transform.startsWith('translate3d'));
    assert(Math.abs(await desktopSpriteNote.evaluate(note => parseFloat(note.style.left)) - wideSpriteStart.x) < 1,
      'desktop sprite rewrote its layout position during a drag');
    await desktop.mouse.up();
    const wideSpriteEnd = await desktopSpriteNote.boundingBox();
    assert(wideSpriteEnd.x > wideSpriteStart.x + 320 && wideSpriteEnd.x + wideSpriteEnd.width <= 1440
      && wideSpriteEnd.y + wideSpriteEnd.height <= (await desktop.locator('#bottom-taskbar').boundingBox()).y,
    'wide Fidgets sprite could not leave its starting rail or escaped the workspace');
    await wideSpriteGrip.press('Home');
    assert(Math.abs((await desktopSpriteNote.boundingBox()).x - wideSpriteStart.x) < 1, 'wide Fidgets sprite did not reset');
    await desktopSpriteNote.locator('[data-sprite-close]').click();
    assert(desktopPetRequests.length === 0, 'desktop loaded GifyPets before the pets window opened');
    await Promise.all([
      desktop.waitForRequest(/\/gifypet\/pet\.html\?name=Stubby&/),
      fidgets.locator('[data-opens="panel-gifypet"]').click(),
    ]);
    const gifypetsPanel = desktop.locator('#panel-gifypet');
    assert(await gifypetsPanel.isVisible() && await fidgets.isVisible(), 'GifyPets did not open alongside Fidgets');
    assert(await gifypetsPanel.locator('[data-gifypet-stage="stubby"]').isVisible(), 'Stubby GifyPet is not the default tab');
    await gifypetsPanel.locator('[data-gifypet-tab="stubby"]').focus();
    assert(desktopPetRequests.join(',') === 'Stubby', 'opening GifyPets did not load only the default pet');
    await Promise.all([
      desktop.waitForRequest(/\/gifypet\/pet\.html\?name=Cactus&/),
      gifypetsPanel.locator('[data-gifypet-tab="stubby"]').press('ArrowRight'),
    ]);
    assert(await gifypetsPanel.locator('[data-gifypet-stage="cactus"]').isVisible(), 'Cactus GifyPet tab did not open');
    assert(await gifypetsPanel.locator('[data-gifypet-tab="cactus"]').getAttribute('aria-selected') === 'true', 'GifyPet arrow-key selection did not update tab state');
    const petGrip = gifypetsPanel.locator('.gifypet-grip');
    const initialPetBounds = await gifypetsPanel.boundingBox();
    await petGrip.press('ArrowRight');
    assert(Math.abs((await gifypetsPanel.boundingBox()).x - initialPetBounds.x - 12) < 1, 'GifyPets title grip did not nudge the window');
    await petGrip.press('Home');
    assert(Math.abs((await gifypetsPanel.boundingBox()).x - initialPetBounds.x) < 1, 'GifyPets title grip did not reset the window');
    const tab = await gifypetsPanel.locator('[data-gifypet-tab="cactus"]').boundingBox();
    await desktop.mouse.move(tab.x + tab.width / 2, tab.y + tab.height / 2);
    await desktop.mouse.down();
    await desktop.mouse.move(tab.x - 26, tab.y - 40, { steps: 4 });
    await desktop.mouse.up();
    assert(Math.abs((await gifypetsPanel.boundingBox()).x - initialPetBounds.x) < 1, 'GifyPets started dragging outside its title grip');

    const petGripBounds = await petGrip.boundingBox();
    const leftBeforeDrag = await gifypetsPanel.evaluate(panel => panel.style.left);
    await desktop.mouse.move(petGripBounds.x + petGripBounds.width / 2, petGripBounds.y + petGripBounds.height / 2);
    await desktop.mouse.down();
    assert(await gifypetsPanel.locator('[data-gifypet-stage="cactus"] iframe').evaluate(frame => getComputedStyle(frame).pointerEvents) === 'none',
      'GifyPets did not shield its live frame while dragging');
    // Cross the iframe while dragging, then overshoot the workspace edges.
    await desktop.mouse.move(petGripBounds.x + petGripBounds.width / 2 + 55, petGripBounds.y + 110, { steps: 4 });
    await desktop.waitForFunction(() => {
      const panel = document.getElementById('panel-gifypet');
      return panel.style.transform.startsWith('translate3d');
    });
    assert(await gifypetsPanel.evaluate(panel => panel.style.left) === leftBeforeDrag, 'GifyPets rewrote its layout position during a drag');
    await desktop.mouse.move(1438, 898, { steps: 4 });
    await desktop.mouse.up();
    const droppedPetBounds = await gifypetsPanel.boundingBox();
    const dockBounds = await desktop.locator('#bottom-taskbar').boundingBox();
    assert(droppedPetBounds.x > initialPetBounds.x + 50 && droppedPetBounds.x + droppedPetBounds.width <= 1440
      && droppedPetBounds.y + droppedPetBounds.height <= dockBounds.y,
    'GifyPets lost the drag over its frame or moved outside the workspace');
    await desktop.mouse.move(800, 260);
    assert(await gifypetsPanel.evaluate(panel => !panel.classList.contains('is-dragging') && !panel.style.transform)
      && await gifypetsPanel.locator('[data-gifypet-stage="cactus"] iframe').evaluate(frame => getComputedStyle(frame).pointerEvents) !== 'none',
    'GifyPets did not release its frame after the drag');
    assert(desktopPetRequests.join(',') === 'Stubby,Cactus', 'dragging GifyPets reloaded a live pet frame');
    await petGrip.press('Home');
    await gifypetsPanel.locator('.panel-pin').click();
    assert(await gifypetsPanel.locator('.panel-pin').getAttribute('aria-pressed') === 'true', 'Gifypets window did not pin');
    await desktop.locator('#sidebar [data-opens="panel-games"]').click();
    assert(await gifypetsPanel.isVisible(), 'pinned Gifypets window closed behind a content panel');
    const gamePanelZ = Number(await desktop.locator('#panel-games').evaluate((panel) => getComputedStyle(panel).zIndex));
    const playerPanelZ = Number(await playerPanel.evaluate((panel) => getComputedStyle(panel).zIndex));
    const gifypetsPanelZ = Number(await gifypetsPanel.evaluate((panel) => getComputedStyle(panel).zIndex));
    assert(playerPanelZ > gamePanelZ && gifypetsPanelZ > gamePanelZ, 'pinned utility windows did not stay above normal panels');

    const [gifypetsPopup] = await Promise.all([
      desktop.waitForEvent('popup'),
      gifypetsPanel.locator('.panel-popout').click(),
    ]);
    await gifypetsPopup.waitForLoadState('domcontentloaded');
    assert(gifypetsPopup.url().includes('/popout/index.html?app=gifypets'), 'Gifypets popup opened the wrong page');
    assert(await gifypetsPopup.locator('body.popout-page').count() === 1, 'Gifypets popup is missing site theming');
    assert(await gifypetsPopup.locator('[data-popout-app="gifypets"]').isVisible(), 'Gifypets popup content is not visible');
    assert(await gifypetsPopup.locator('#popout-title').textContent() === 'gifypets', 'Gifypets popup title is incorrect');
    assert(await gifypetsPopup.locator('#popout-footer-note').textContent() === 'take good care of them ♡', 'Gifypets popup care note is incorrect');
    assert(await gifypetsPopup.locator('[data-popout-gifypet-stage="cactus"]').isVisible(), 'selected GifyPet did not carry into the popup');
    assert(await gifypetsPopup.locator('[data-popout-gifypet-stage="cactus"] iframe[src]').count() === 1
      && await gifypetsPopup.locator('[data-popout-gifypet-stage="stubby"] iframe[src]').count() === 0,
    'Gifypets popup loaded more than the selected pet');
    assert(await gifypetsPanel.locator('[data-popout-indicator="gifypets"]').isVisible(), 'Gifypets panel did not collapse into an indicator');
    await gifypetsPopup.close();
    await desktop.waitForTimeout(500);
    assert(await gifypetsPanel.locator('[data-utility-content="gifypets"]').isVisible(), 'Gifypets panel did not restore after its popup closed');
    await gifypetsPanel.locator('[data-gifypet-tab="stubby"]').click();
    await gifypetsPanel.locator('[data-gifypet-tab="cactus"]').click();
    assert(desktopPetRequests.join(',') === 'Stubby,Cactus', 'desktop GifyPets reloaded a frame after switching tabs or restoring the window');

    await desktop.evaluate(() => window.me0wberryPlayer.applyState({
      trackId: 'forever-and',
      currentTime: 0,
      volume: 0.42,
      playing: false,
    }));
    const [playerPopup] = await Promise.all([
      desktop.waitForEvent('popup'),
      playerPanel.locator('.panel-popout').click(),
    ]);
    await playerPopup.waitForLoadState('domcontentloaded');
    assert(playerPopup.url().includes('/popout/index.html?app=player'), 'player popup opened the wrong page');
    assert(await playerPopup.locator('body.popout-page').count() === 1, 'player popup is missing site theming');
    assert(await playerPopup.locator('#popout-player-playpause').isVisible(), 'popped-out player controls are not visible');
    assert((await playerPopup.locator('#popout-player-title').textContent()).includes('forever &'), 'player track did not carry into the popup');
    assert(await playerPopup.locator('#popout-player-volume').inputValue() === '0.42', 'player volume did not carry into the popup');
    assert(await playerPanel.locator('[data-popout-indicator="player"]').isVisible(), 'player panel did not collapse into an indicator');
    await playerPanel.locator('[data-popout-indicator="player"] button').filter({ hasText: 'bring back' }).click();
    await desktop.waitForTimeout(100);
    assert(playerPopup.isClosed(), 'player popup did not close when docked');
    assert(await playerPanel.locator('[data-utility-content="player"]').isVisible(), 'player panel did not restore after docking');
    assert((await playerPanel.locator('#player-title').textContent()).includes('forever &'), 'player track did not return after docking');
    assert(await playerPanel.locator('#player-volume').inputValue() === '0.42', 'player volume did not return after docking');

    await playerPanel.locator('.panel-close').click();
    assert(!await playerPanel.isVisible(), 'player did not close');
    assert(
      await desktop.evaluate(() => sessionStorage.getItem('me0wberry_player_visibility_v1')) === 'closed',
      'closed player state was not saved for the current tab session',
    );
    await desktop.locator('#sidebar [data-opens="panel-games"]').click();
    assert(!await playerPanel.isVisible(), 'opening another desktop section reopened the player');

    const [closedStateGifypetsPopup] = await Promise.all([
      desktop.waitForEvent('popup'),
      gifypetsPanel.locator('.panel-popout').click(),
    ]);
    await closedStateGifypetsPopup.waitForLoadState('domcontentloaded');
    assert(!await playerPanel.isVisible(), 'opening a GifyPet popup reopened the player');
    await closedStateGifypetsPopup.close();
    await desktop.waitForTimeout(500);

    const [sessionPost] = await Promise.all([
      desktop.waitForEvent('popup'),
      desktop.evaluate((url) => window.open(url, '_blank'), `${baseUrl}/posts/beauty/2026-07-29-july-update.html`),
    ]);
    await sessionPost.waitForLoadState('domcontentloaded');
    await sessionPost.waitForTimeout(100);
    assert(!await sessionPost.locator('#panel-player').isVisible(), 'a new post tab ignored the closed player state');

    await desktop.locator('#sidebar [data-opens="panel-player"]').click();
    assert(await desktop.locator('#panel-player').isVisible(), 'desktop player did not open');
    await sessionPost.waitForTimeout(100);
    assert(await sessionPost.locator('#panel-player').isVisible(), 'reopening the player did not sync to another tab');
    await playerPanel.locator('.panel-close').click();
    await sessionPost.waitForTimeout(100);
    assert(!await sessionPost.locator('#panel-player').isVisible(), 'closing the player did not sync to another tab');
    await sessionPost.close();
    await desktop.locator('#sidebar [data-opens="panel-player"]').click();
    assert(await desktop.locator('#panel-player').isVisible(), 'desktop player did not reopen after a session close');
    await desktop.close();

    const blockedAudio = await openCheckedPage(
      browser,
      `${baseUrl}/?entered=1`,
      { width: 1000, height: 760 },
      (page) => page.addInitScript(() => {
        HTMLMediaElement.prototype.play = function() {
          return Promise.reject(new DOMException('Playback blocked for test.', 'NotAllowedError'));
        };
      }),
    );
    await blockedAudio.locator('#player-playpause').click();
    await blockedAudio.waitForTimeout(50);
    assert(
      !await blockedAudio.locator('#player-playpause').evaluate((button) => button.classList.contains('is-playing')),
      'player showed a playing state after audio playback was rejected',
    );
    assert(await blockedAudio.locator('#player-playpause').textContent() === '▶', 'blocked player did not restore its play control');
    await blockedAudio.close();

    const compactFavs = await openCheckedPage(browser, `${baseUrl}/?entered=1`, { width: 900, height: 760 });
    await compactFavs.locator('#bio-tab-likes').click();
    assert(await compactFavs.locator('#bio-likes .reserved-memory-frame').isVisible(), 'compact Hello layout hid its reserved picture window');
    const compactBioLayout = await compactFavs.locator('#bio-likes .bio-secondary-stage').evaluate((stage) => {
      const copyRect = stage.querySelector('.bio-secondary-copy').getBoundingClientRect();
      const windowRect = stage.querySelector('.reserved-memory-frame').getBoundingClientRect();
      return { copyRight: copyRect.right, windowLeft: windowRect.left };
    });
    assert(compactBioLayout.copyRight <= compactBioLayout.windowLeft, 'compact Hello picture window overlaps its copy');
    await compactFavs.locator('#bio-tab-findme').click();
    await checkCreditedPersona(compactFavs, '#bio-findme .bio-persona-portrait', 'full-body');
    await compactFavs.locator('#sidebar [data-opens="panel-favs"]').click();
    assert(await compactFavs.locator('.favs-keepsake-captura').isVisible(), 'compact Favs layout hid its primary keepsake');
    assert(!await compactFavs.locator('.favs-keepsake-tray').isVisible(), 'compact Favs layout showed its secondary keepsake tray');
    await checkCactusLinks(compactFavs);
    await compactFavs.close();

    let mobilePetRequests;
    const mobile = await openCheckedPage(browser, `${baseUrl}/?entered=1`, { width: 390, height: 844 },
      (page) => { mobilePetRequests = recordPetRequests(page); });
    await mobile.locator('#sidebar [data-opens="panel-bio"]').click();
    await mobile.locator('#bio-tab-findme').click();
    await checkCreditedPersona(mobile, '#bio-findme .bio-persona-portrait', 'full-body');
    assert(await mobile.locator('#panel-bio .panel-body').evaluate((element) => element.scrollWidth <= element.clientWidth), 'mobile Find Me portrait causes horizontal scrolling');
    await mobile.locator('#mobile-back').click();
    await mobile.locator('#sidebar [data-opens="panel-favs"]').click();
    assert(await mobile.locator('.favs-keepsake-captura').isVisible(), 'mobile Favs layout hid its primary keepsake');
    assert(!await mobile.locator('.favs-keepsake-tray').isVisible(), 'mobile Favs layout showed its secondary keepsake tray');
    await checkCactusLinks(mobile);
    await mobile.locator('#mobile-back').click();
    await mobile.locator('#sidebar [data-opens="panel-fidgets"]').click();
    const mobileFidgets = mobile.locator('#panel-fidgets');
    await mobileFidgets.locator('[data-sprite-launch]').click();
    const hubSprite = mobileFidgets.locator('#sprite-note');
    assert(await hubSprite.isVisible() && await hubSprite.evaluate(note => !note.classList.contains('is-floating')), 'mobile Fidgets did not open the sprite inline');
    await hubSprite.locator('[data-sprite-close]').click();
    const [mobileGifypetsPopup] = await Promise.all([
      mobile.waitForEvent('popup'),
      mobileFidgets.locator('[data-opens="panel-gifypet"]').click(),
    ]);
    await mobileGifypetsPopup.waitForLoadState('domcontentloaded');
    assert(await mobileGifypetsPopup.locator('body.popout-page').count() === 1, 'mobile Gifypets page is not themed');
    assert(await mobileGifypetsPopup.locator('[data-popout-app="gifypets"]').isVisible(), 'mobile Gifypets content is not visible');
    assert(await mobileGifypetsPopup.locator('[data-popout-gifypet-stage="stubby"] iframe[src]').count() === 1
      && await mobileGifypetsPopup.locator('[data-popout-gifypet-stage="cactus"] iframe[src]').count() === 0,
    'mobile Gifypets popup did not load only its default pet');
    assert(mobilePetRequests.length === 0, 'mobile loaded GifyPets behind the popup');
    await mobileGifypetsPopup.close();
    await mobile.waitForTimeout(500);
    assert(await mobileFidgets.isVisible(), 'closing the mobile pet window did not return to Fidgets');
    await mobile.locator('#mobile-back').click();

    const blockedPetPopup = await openCheckedPage(browser, `${baseUrl}/?entered=1`, { width: 390, height: 844 },
      (page) => page.addInitScript(() => { window.open = () => null; }));
    await blockedPetPopup.locator('#sidebar [data-opens="panel-fidgets"]').click();
    await Promise.all([
      blockedPetPopup.waitForRequest(/\/gifypet\/pet\.html\?name=Stubby&/),
      blockedPetPopup.locator('#panel-fidgets [data-opens="panel-gifypet"]').click(),
    ]);
    assert(await blockedPetPopup.locator('#panel-gifypet').isVisible()
      && !await blockedPetPopup.locator('.gifypet-grip').isVisible()
      && await blockedPetPopup.locator('[data-gifypet-stage="cactus"] iframe[src]').count() === 0,
    'blocked mobile popup did not fall back to the inline active pet');
    await blockedPetPopup.close();

    const [mobilePlayerPopup] = await Promise.all([
      mobile.waitForEvent('popup'),
      mobile.locator('#sidebar [data-opens="panel-player"]').click(),
    ]);
    await mobilePlayerPopup.waitForLoadState('domcontentloaded');
    assert(await mobilePlayerPopup.locator('body.popout-page').count() === 1, 'mobile player page is not themed');
    assert(await mobilePlayerPopup.locator('#popout-player-playpause').isVisible(), 'mobile popped-out player controls are not visible');
    assert(await mobilePlayerPopup.evaluate(() => window.me0wberryTrackCatalog?.length > 0), 'player popup did not load its track catalog');
    assert(await mobilePlayerPopup.locator('[data-popout-app="gifypets"] iframe[src]').count() === 0, 'music popout loaded pet frames');
    await mobilePlayerPopup.close();
    await mobile.waitForTimeout(500);
    await mobile.locator('#sidebar [data-opens="panel-games"]').click();
    assert(await mobile.locator('#panel-games').isVisible(), 'mobile content window did not open');
    assert(!await mobile.locator('#sidebar').isVisible(), 'mobile sidebar stayed visible behind a content window');
    await mobile.locator('#panel-games .panel-close').click();
    assert(await mobile.locator('#sidebar').isVisible(), 'closing a mobile content window did not restore navigation');
    await mobile.locator('#sidebar [data-opens="panel-games"]').click();
    await mobile.locator('#mobile-back').click();
    assert(await mobile.locator('#sidebar').isVisible(), 'mobile Back did not restore navigation');
    await mobile.close();

    const directMobileInfo = await openCheckedPage(browser, `${baseUrl}/info/`, { width: 390, height: 844 });
    assert(await directMobileInfo.locator('.info-companion-frame').isHidden(), 'mobile Info kept its secondary reserved artwork frame');
    assert(await directMobileInfo.locator('#mobile-back').evaluate((element) => element.tagName === 'A'), 'mobile page Back is not a reliable link');
    assert(await directMobileInfo.locator('#mobile-back').getAttribute('href') === '../index.html', 'mobile page Back has the wrong fallback destination');
    await Promise.all([
      directMobileInfo.waitForURL('**/welcome/index.html'),
      directMobileInfo.locator('#mobile-back').click(),
    ]);
    assert(new URL(directMobileInfo.url()).pathname === '/welcome/index.html', 'direct-entry mobile Back did not return to the site entrance');
    await directMobileInfo.close();

    for (const [entry, destination] of [['/info/', '/index.html'], ['/shrines/splatoon/', '/index.html'], ['/archive/food/', '/archive/food/']]) {
      const cactusEntry = await openCheckedPage(browser, `${baseUrl}${entry}`, { width: 1100, height: 760 });
      await cactusEntry.locator('#sidebar-sub [data-cactus-link]').click();
      await cactusEntry.locator('#panel-cactus').waitFor({ state: 'visible' });
      assert(new URL(cactusEntry.url()).pathname === destination, `easter egg took the wrong path from ${entry}`);
      assert(!new URL(cactusEntry.url()).searchParams.has('cactus'), 'one-time easter egg flag was left in the URL');
      await cactusEntry.close();
    }

    const themed = await openCheckedPage(browser, `${baseUrl}/system/`, { width: 1280, height: 900 });
    assert(await themed.locator('.page-last-edited').count() === 0, 'System changelog received a redundant last-edited label');
    const changelogMonths = themed.locator('.changelog-month');
    assert(await changelogMonths.count() > 0, 'System changelog did not render any month drawers');
    assert(
      await changelogMonths.evaluateAll((months) => months.every((month) => {
        const shownCount = Number.parseInt(month.querySelector('.changelog-month-meta')?.textContent || '', 10);
        return shownCount === month.querySelectorAll('.changelog-month-list > li').length;
      })),
      'System changelog update counts do not match their month entries',
    );
    assert(await themed.locator('.changelog-month[open]').count() === 1, 'System changelog did not start with only the current month open');
    assert(await changelogMonths.last().getAttribute('open') !== null, 'latest System changelog month did not start open');
    const longChangelog = themed.locator('.changelog-month-long').last();
    const longChangelogMonth = await longChangelog.getAttribute('data-changelog-month');
    if (await longChangelog.getAttribute('open') === null) {
      await longChangelog.locator('summary').click();
    }
    assert(await longChangelog.getAttribute('open') !== null, 'System changelog month did not expand');
    assert(
      await longChangelog.locator('.changelog-month-list').evaluate((element) => getComputedStyle(element).columnCount === '2'),
      'long System changelog month did not use two columns on a wide screen',
    );
    await longChangelog.locator('summary').click();
    assert(await longChangelog.getAttribute('open') === null, 'System changelog month did not collapse');
    assert(
      await themed.locator('#main').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'System changelog overflowed horizontally on desktop',
    );
    await themed.locator('[data-theme-choice="matcha-cream"]').click();
    assert(await themed.evaluate(() => document.documentElement.dataset.theme) === 'matcha-cream', 'theme control did not apply');
    await themed.goto(`${baseUrl}/info/`, { waitUntil: 'domcontentloaded' });
    assert(await themed.evaluate(() => document.documentElement.dataset.theme) === 'matcha-cream', 'theme did not persist');
    assert(await themed.locator('.page-last-edited time[datetime]').count() === 1, 'info page did not render its meaningful last-edited label');
    assert(
      (await themed.locator('.page-last-edited').textContent()).startsWith('last edited:'),
      'last-edited label did not use the shared page wording',
    );
    assert(
      await themed.locator('.page-last-edited').evaluate((element) => getComputedStyle(element).borderRadius === '7px'),
      'last-edited label did not inherit the pixel-tag bubble styling',
    );
    await themed.evaluate(() => window.setSiteTheme('main'));
    await themed.close();

    const mobileSystem = await openCheckedPage(browser, `${baseUrl}/system/#changelog`, { width: 390, height: 844 });
    const mobileLongChangelog = mobileSystem.locator(`[data-changelog-month="${longChangelogMonth}"]`);
    if (await mobileLongChangelog.getAttribute('open') === null) {
      await mobileLongChangelog.locator('summary').click();
    }
    assert(
      await mobileLongChangelog.locator('.changelog-month-list').evaluate((element) => getComputedStyle(element).columnCount === 'auto'),
      'long System changelog month did not return to one column on mobile',
    );
    assert(
      await mobileSystem.locator('#main').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'System changelog overflowed horizontally on mobile',
    );
    await mobileSystem.close();

    for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
      const rightsEntry = await openCheckedPage(browser, `${baseUrl}/info/`, viewport);
      await rightsEntry.locator('#topbar-title .rights-notice-link').focus();
      await rightsEntry.keyboard.press('Enter');
      await rightsEntry.waitForURL('**/rights/index.html');
      assert(await rightsEntry.locator('#panel-rights h1').isVisible(), 'copyright notice did not open the rights page with the keyboard');
      assert(
        await rightsEntry.locator('#artist-rights').textContent().then((text) => text.includes('remains copyrighted by its respective artist'))
          && await rightsEntry.locator('.rights-credit-links a').count() === 3,
        'rights page lost artist ownership or the three credit destinations',
      );
      assert(
        await rightsEntry.locator('#canadian-copyright a[href*="guide-copyright"]').count() === 1
          && await rightsEntry.locator('#us-copyright a[href*="copyright.gov"]').count() === 4
          && await rightsEntry.locator('#international-copyright a[href*="wipo.int"]').count() === 2,
        'rights page lost its Canadian, US or international primary-source references',
      );
      const rightsCopy = await rightsEntry.locator('#panel-rights').textContent();
      assert(!/\bAI\b|artificial intelligence|all content is owned|all rights reserved/i.test(rightsCopy), 'rights page added an unapproved asset-ownership claim or category');
      assert(rightsCopy.includes('fair dealing') && rightsCopy.includes('fair use') && rightsCopy.includes('not a claim of us registration'), 'rights page lost its exceptions or registration limits');
      await rightsEntry.locator('#questions a').first().scrollIntoViewIfNeeded();
      await rightsEntry.locator('#questions a').first().click({ trial: true });
      assert(await rightsEntry.locator('#main').evaluate((element) => element.scrollWidth <= element.clientWidth), 'rights page overflowed horizontally');
      await rightsEntry.evaluate(() => { document.documentElement.style.fontSize = '125%'; });
      await checkTypography(rightsEntry, 'rights page with larger preferred text', 1.25);
      await rightsEntry.close();
    }
    const rightsWithoutScripts = await browser.newPage({ javaScriptEnabled: false, viewport: { width: 390, height: 844 } });
    await blockExternalRequests(rightsWithoutScripts);
    await rightsWithoutScripts.goto(`${baseUrl}/rights/`, { waitUntil: 'load' });
    assert(await rightsWithoutScripts.locator('#copyright-basics').isVisible(), 'rights page depends on scripts to show its copyright explanation');
    await rightsWithoutScripts.locator('#questions a').first().scrollIntoViewIfNeeded();
    await rightsWithoutScripts.locator('#questions a').first().click({ trial: true });
    await rightsWithoutScripts.close();

    const archive = await openCheckedPage(
      browser,
      `${baseUrl}/archive/`,
      { width: 1280, height: 900 },
      installStaleSearchBundle,
    );
    assert(await archive.locator('.page-nav-link').count() === 1, 'archive does not use the shared page navigation bubble');
    assert(
      await archive.locator('.page-nav-link').evaluate((element) => getComputedStyle(element).borderRadius === '999px'),
      'archive page navigation bubble styling did not load',
    );
    await archive.locator('#archive-search').fill('stubby');
    await archive.waitForTimeout(100);
    assert(await archive.locator('.archive-search-result').count() > 0, 'archive search returned no Stubby results');
    await archive.locator('#archive-search').fill(latestGamesTitle);
    assert(
      await archive.locator('.archive-search-result-title').filter({ hasText: latestGamesTitle }).count() === 1,
      'archive search preferred a stale bundled index over the current search index',
    );
    await archive.locator('#archive-search').fill('a query that cannot match any post');
    assert((await archive.locator('#archive-search-status').textContent()).startsWith('0 posts found'), 'archive search did not report no results');
    await archive.locator('#archive-search-clear').click();
    assert(await archive.locator('#archive-search-results').isHidden(), 'archive clear did not hide old results');
    assert(await archive.locator('#archive-search').evaluate((input) => input === document.activeElement), 'archive clear did not return focus to search');
    await archive.close();

    const shrineHallway = await openCheckedPage(browser, `${baseUrl}/shrines/`, { width: 1280, height: 900 });
    assert(await shrineHallway.locator('.shrine-door').count() === 6, 'shrine hallway did not render all public rooms');
    const stuffiesDoor = shrineHallway.locator('.shrine-door-stuffies');
    assert(await stuffiesDoor.count() === 1, 'shrine hallway did not render the public Stuffies room');
    assert(await stuffiesDoor.evaluate((link) => new URL(link.href).pathname === '/shrines/stuffies/index.html'), 'Stuffies room link did not resolve to its shrine');
    const warframeDoor = shrineHallway.locator('.shrine-door-warframe');
    assert(await warframeDoor.count() === 1, 'shrine hallway did not render the Warframe room');
    assert(
      await warframeDoor.evaluate((link) => new URL(link.href).pathname === '/shrines/warframe/index.html'),
      'Warframe room link did not resolve to the shrine',
    );
    assert(
      await warframeDoor.locator('img').evaluate((image) => image.complete && image.naturalWidth > 0),
      'Warframe room preview did not decode',
    );
    const leagueDoor = shrineHallway.locator('.shrine-door-league');
    assert(await leagueDoor.count() === 1, 'shrine hallway did not render the League room');
    assert(
      await leagueDoor.evaluate((link) => new URL(link.href).pathname === '/shrines/league/index.html'),
      'League room link did not resolve to the shrine',
    );
    assert(
      await leagueDoor.locator('img').evaluateAll((images) => images.length === 4
        && images.every((image) => image.complete && image.naturalWidth > 0)),
      'League room portraits did not all decode',
    );
    const splatoonDoor = shrineHallway.locator('.shrine-door-splatoon');
    assert(await splatoonDoor.count() === 1, 'shrine hallway did not render the Splatoon room');
    assert(
      await splatoonDoor.evaluate((link) => new URL(link.href).pathname === '/shrines/splatoon/index.html'),
      'Splatoon room link did not resolve to the shrine',
    );
    assert(
      await splatoonDoor.locator('img').evaluate((image) => image.complete && image.naturalWidth > 0),
      'Splatoon room Smallfry preview did not decode',
    );
    assert(
      await shrineHallway.locator('#main').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'shrine hallway overflowed horizontally after adding the Warframe room',
    );
    await shrineHallway.close();

    for (const width of [1280, 390]) {
      const stuffies = await openCheckedPage(browser, `${baseUrl}/shrines/stuffies/`, { width, height: 900 });
      assert((await stuffies.locator('h1').textContent()).includes('just not unpacked yet'), 'Stuffies room lost its intentional work-in-progress introduction');
      assert(await stuffies.locator('.stuffies-letter p').count() === 3, 'Stuffies room lost its whole-collection story');
      assert(await stuffies.locator('.stuffies-story img, [data-shrine-carousel]').count() === 0, 'Stuffies room should not show a partial gallery or sample collection photos');
      assert((await stuffies.locator('.stuffies-parcel-notes').textContent()).includes('everyone , all at once'), 'Stuffies room no longer describes a whole-collection first photo day');
      assert(await stuffies.locator('.page-last-edited time[datetime]').count() === 1, 'Stuffies room has no last-edited date');
      for (const theme of ['main', 'strawberry-milk', 'matcha-cream', 'cyberpunk']) {
        await stuffies.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
        assert(await stuffies.locator('#main').evaluate((element) => element.scrollWidth <= element.clientWidth), `Stuffies room overflows at ${width}px in ${theme}`);
      }
      const inventoryLink = stuffies.locator('.stuffies-inventory-link a');
      await inventoryLink.scrollIntoViewIfNeeded();
      assert(await inventoryLink.isVisible(), 'Stuffies inventory link cannot be reached');
      await inventoryLink.click({ trial: true });
      assert(await inventoryLink.evaluate((link) => new URL(link.href).pathname === '/shrines/pokemon/index.html' && link.hash === '#plush-shelf'), 'Stuffies inventory link lost the separate Pokemon shelf');
      await stuffies.close();
    }

    const plainStuffies = await browser.newPage({ javaScriptEnabled: false, viewport: { width: 390, height: 844 } });
    await blockExternalRequests(plainStuffies);
    await plainStuffies.goto(`${baseUrl}/shrines/stuffies/`, { waitUntil: 'domcontentloaded' });
    assert(await plainStuffies.locator('.stuffies-letter p').count() === 3, 'Stuffies room is unreadable without JavaScript');
    assert(await plainStuffies.locator('.stuffies-inventory-link a[href]').count() === 1, 'Stuffies navigation depends on JavaScript');
    await plainStuffies.close();

    const pokemonShrine = await openCheckedPage(
      browser,
      `${baseUrl}/shrines/pokemon/`,
      { width: 1280, height: 900 },
      installStaleSearchBundle,
    );
    assert(await pokemonShrine.locator('.shrine-header-reservation').isVisible(), 'desktop Pokémon shrine reserved artwork frame is hidden');
    await checkPokemonMerch(pokemonShrine);
    const octoberShinyFiles = [
      'img-7184.webp',
      'img-7185.webp',
      'img-7196.webp',
      'img-7221.webp',
      'img-7264.webp',
      'img-7269.webp',
      'img-7270.webp',
    ];
    const octoberShinySelector = octoberShinyFiles
      .map((file) => `[data-pokemon-full$="${file}"]`)
      .join(', ');
    assert(
      await pokemonShrine.locator(octoberShinySelector).count() === octoberShinyFiles.length,
      'Pokémon shrine did not render all October shiny captures',
    );
    const initiallyDecodedShinies = await pokemonShrine.locator(octoberShinySelector).evaluateAll((cards) =>
      cards.filter((card) => {
        const image = card.querySelector('img');
        return image?.complete && image.naturalWidth > 0;
      }).length);
    assert(
      initiallyDecodedShinies < octoberShinyFiles.length,
      'Pokémon shrine eagerly decoded every off-screen October shiny capture',
    );
    for (const file of octoberShinyFiles) {
      const card = pokemonShrine.locator(`[data-pokemon-full$="${file}"]`);
      await card.scrollIntoViewIfNeeded();
      await card.locator('img').waitFor({ state: 'visible' });
      await pokemonShrine.waitForFunction((name) => {
        const image = document.querySelector(`[data-pokemon-full$="${name}"] img`);
        return image?.complete && image.naturalWidth > 0;
      }, file).catch(() => { throw new Error(`October shiny capture ${file} did not decode after scrolling into view`); });
    }
    assert(
      await pokemonShrine.locator('#main').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'Pokémon shrine overflowed horizontally after adding October shinies',
    );
    assert(
      await pokemonShrine.locator('#pokemon-post-list').getByText(latestPokemonTitle, { exact: false }).count() === 1,
      'Pokémon shrine preferred a stale bundled index over the current search index',
    );
    const earlierShinyArchive = pokemonShrine.locator('#pokemon-shiny-archive');
    assert(
      await earlierShinyArchive.locator('[data-shrine-carousel-panel]').count() === 31,
      'Pokémon earlier-shiny carousel did not preserve every archived catch',
    );
    assert(
      await earlierShinyArchive.locator('.pokemon-shiny-card img[src]').count() === 0,
      'closed Pokémon shiny archive loaded full images too early',
    );
    await earlierShinyArchive.locator('summary').click();
    await pokemonShrine.waitForFunction(() => {
      const image = document.querySelector('#pokemon-shiny-archive [data-shrine-carousel-panel]:not([hidden]) img');
      return image?.complete && image.naturalWidth > 0;
    });
    assert(
      await earlierShinyArchive.locator('.pokemon-shiny-card img[src]').count() === 1,
      'opening the Pokémon shiny archive loaded more than its active slide',
    );
    await earlierShinyArchive.locator('[data-shrine-carousel-next]').click();
    await pokemonShrine.waitForFunction(() => {
      const image = document.querySelector('#pokemon-shiny-archive [data-shrine-carousel-panel]:not([hidden]) img');
      return image?.complete && image.naturalWidth > 0;
    });
    assert(
      (await earlierShinyArchive.locator('.shrine-carousel-status').textContent()).trim() === '02 / 31'
        && await earlierShinyArchive.locator('.pokemon-shiny-card img[src]').count() === 2,
      'Pokémon earlier-shiny carousel did not advance with incremental loading',
    );
    await earlierShinyArchive.locator('[data-shrine-carousel-prev]').click();
    await earlierShinyArchive.locator('[data-shrine-carousel-prev]').click();
    await pokemonShrine.waitForFunction(() => {
      const image = document.querySelector('#pokemon-shiny-archive [data-shrine-carousel-panel]:not([hidden]) img');
      return image?.complete && image.naturalWidth > 0;
    });
    assert(
      (await earlierShinyArchive.locator('.shrine-carousel-status').textContent()).trim() === '31 / 31',
      'shared shrine carousel did not loop from the first slide to the last',
    );
    const trainerCard = pokemonShrine.locator('#trainer-card');
    const trainerDrawer = trainerCard.locator('details');
    assert(await trainerCard.getByRole('link', { name: /NoodlesXL/ }).getAttribute('href') === 'https://vgen.co/r_ramenoodles', 'trainer card credit is missing');
    await trainerDrawer.locator('summary').click();
    for (const motion of ['walk', 'throw']) {
      const sprite = trainerDrawer.locator(`#trainer-${motion}`);
      const still = await sprite.getAttribute('src');
      assert(still.includes('-still-'), `${motion} sprite started playing without input`);
      await trainerDrawer.getByRole('button', { name: `play ${motion}` }).click();
      assert(await sprite.getAttribute('src') === await sprite.getAttribute('data-motion-src'), `${motion} sprite did not start`);
      await sprite.evaluate((image) => image.decode());
      await trainerDrawer.getByRole('button', { name: `stop ${motion}` }).click();
      assert(await sprite.getAttribute('src') === still, `${motion} sprite did not return to its still`);
    }
    await trainerDrawer.getByRole('button', { name: 'play walk' }).click();
    await trainerDrawer.locator('summary').click();
    await pokemonShrine.waitForFunction(() => document.querySelector('[data-trainer-motion="walk"]').textContent === 'play walk');
    await trainerDrawer.locator('summary').click();
    assert(await trainerDrawer.getByRole('button', { name: 'play walk' }).isVisible(), 'closing the trainer drawer did not stop its animation');
    await pokemonShrine.close();

    const mobilePokemonShrine = await openCheckedPage(browser, `${baseUrl}/shrines/pokemon/`, { width: 390, height: 844 });
    assert(await mobilePokemonShrine.locator('.shrine-header-reservation').isHidden(), 'mobile Pokémon shrine kept its secondary reserved artwork frame');
    const mobileTrainer = mobilePokemonShrine.locator('#trainer-card');
    await mobileTrainer.locator('summary').click();
    assert(await mobileTrainer.evaluate((section) => section.scrollWidth <= section.clientWidth), 'mobile trainer display overflowed');
    await checkPokemonMerch(mobilePokemonShrine);
    await mobilePokemonShrine.close();

    const stubbyShrine = await openCheckedPage(browser, `${baseUrl}/shrines/stubby/`, { width: 1280, height: 900 });
    assert(await stubbyShrine.locator('.shrine-header-reservation').isVisible(), 'desktop Stubby shrine reserved artwork frame is hidden');
    assert(
      await stubbyShrine.locator('.shrine-room-hero').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'Stubby shrine header overflowed after reserving artwork space',
    );
    assert(await stubbyShrine.locator('.stubby-year-details').count() === 14, 'Stubby chronology lost a year drawer');
    const firstStubbyYear = stubbyShrine.locator('.stubby-year-details').first();
    assert(
      await firstStubbyYear.locator('[data-shrine-carousel-panel]').count() === 8,
      'Stubby 2012 carousel did not preserve all non-featured memories',
    );
    assert(
      await firstStubbyYear.locator('.stubby-memory-photo img[src]').count() === 0,
      'closed Stubby year loaded chronology photos too early',
    );
    await firstStubbyYear.locator('summary').click();
    await stubbyShrine.waitForFunction(() => {
      const image = document.querySelector('.stubby-year-details [data-shrine-carousel-panel]:not([hidden]) img');
      return image?.complete && image.naturalWidth > 0;
    });
    assert(
      await firstStubbyYear.locator('.stubby-memory-photo img[src]').count() === 1,
      'opening a Stubby year loaded more than its active memory',
    );
    await firstStubbyYear.locator('[data-shrine-carousel-next]').click();
    await stubbyShrine.waitForFunction(() => {
      const image = document.querySelector('.stubby-year-details [data-shrine-carousel-panel]:not([hidden]) img');
      return image?.complete && image.naturalWidth > 0;
    });
    assert(
      (await firstStubbyYear.locator('.shrine-carousel-status').textContent()).trim() === '02 / 08'
        && await firstStubbyYear.locator('.stubby-memory-photo img[src]').count() === 2,
      'Stubby chronology carousel did not advance with incremental loading',
    );
    const stubbyVideoYear = stubbyShrine.locator('.stubby-year-details').nth(6);
    await stubbyVideoYear.locator('summary').click();
    for (let index = 0; index < 7; index += 1) {
      await stubbyVideoYear.locator('[data-shrine-carousel-next]').click();
    }
    assert(
      (await stubbyVideoYear.locator('.shrine-carousel-status').textContent()).trim() === '08 / 08'
        && await stubbyVideoYear.locator('[data-shrine-carousel-panel]:not([hidden]) video source[src]').count() === 1
        && await stubbyVideoYear.locator('video source[src]').count() === 1,
      'Stubby chronology carousel did not defer and activate its video slide',
    );
    await stubbyShrine.close();

    const mobileStubbyShrine = await openCheckedPage(browser, `${baseUrl}/shrines/stubby/`, { width: 390, height: 844 });
    assert(await mobileStubbyShrine.locator('.shrine-header-reservation').isHidden(), 'mobile Stubby shrine kept its secondary reserved artwork frame');
    await mobileStubbyShrine.close();

    const warframe = await openCheckedPage(
      browser,
      `${baseUrl}/shrines/warframe/`,
      { width: 1280, height: 900 },
      installStaleSearchBundle,
    );
    assert(await warframe.locator('.warframe-frame-shelf').count() === 25, 'Warframe shrine did not render all frame folders');
    assert(await warframe.locator('.warframe-captura-card').count() === 113, 'Warframe shrine did not render all curated screenshots');
    assert(
      await warframe.locator('[data-warframe-full$="warframe0048.webp"], [data-warframe-full$="warframe0105.webp"]').count() === 2,
      'Warframe shrine did not include both added shared moments',
    );
    const warframePreviews = warframe.locator('.warframe-frame-preview img');
    const initiallyDecodedPreviews = await warframePreviews.evaluateAll((images) =>
      images.filter((image) => image.complete && image.naturalWidth > 0).length);
    assert(
      initiallyDecodedPreviews < await warframePreviews.count(),
      'Warframe shrine eagerly decoded every off-screen folder preview',
    );
    for (let index = 0; index < await warframePreviews.count(); index += 1) {
      const preview = warframePreviews.nth(index);
      await preview.scrollIntoViewIfNeeded();
      await preview.waitFor({ state: 'visible' });
      await preview.waitFor({ state: 'attached' });
      await warframe.waitForFunction((previewIndex) => {
        const image = document.querySelectorAll('.warframe-frame-preview img')[previewIndex];
        return Boolean(image?.currentSrc || image?.src);
      }, index);
      await preview.evaluate((image) => image.decode())
        .catch(() => { throw new Error(`Warframe folder preview ${index + 1} did not decode after scrolling into view`); });
    }
    assert(await warframe.locator('#warframe-post-list li').count() > 0, 'Warframe shrine did not gather related posts');
    assert(
      await warframe.locator('#warframe-post-list').getByText(latestWarframeTitle, { exact: false }).count() === 1,
      'Warframe shrine preferred a stale bundled index over the current search index',
    );
    assert(
      await warframe.locator('#main').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'Warframe shrine overflowed horizontally on desktop',
    );
    assert(
      await warframe.locator('.warframe-captura-card img[src]').count() === 0,
      'closed Warframe folders loaded full images too early',
    );
    await warframe.locator('.warframe-frame-summary').first().click();
    await warframe.waitForFunction(() => {
      const image = document.querySelector('.warframe-frame-shelf [data-shrine-carousel-panel]:not([hidden]) img');
      return image?.complete && image.naturalWidth > 0;
    })
      .catch(() => { throw new Error('first Warframe folder slide did not decode'); });
    const firstWarframeFolder = warframe.locator('.warframe-frame-shelf').first();
    assert(
      await firstWarframeFolder.locator('.warframe-captura-card img[src]').count() === 1,
      'opening a Warframe folder loaded more than its active capture',
    );
    await firstWarframeFolder.locator('[data-shrine-carousel-next]').click();
    await warframe.waitForFunction(() => {
      const image = document.querySelector('.warframe-frame-shelf [data-shrine-carousel-panel]:not([hidden]) img');
      return image?.complete && image.naturalWidth > 0;
    });
    assert(
      (await firstWarframeFolder.locator('.shrine-carousel-status').textContent()).trim() === '02 / 04'
        && await firstWarframeFolder.locator('.warframe-captura-card img[src]').count() === 2,
      'Warframe Captura carousel did not advance with incremental loading',
    );
    await firstWarframeFolder.locator('[data-shrine-carousel-panel]:not([hidden]) .warframe-captura-card').click();
    assert(await warframe.locator('#warframe-memory-dialog').isVisible(), 'Warframe Captura viewer did not open');
    assert(
      await warframe.locator('#warframe-memory-large').evaluate((image) => image.complete && image.naturalWidth > 0),
      'Warframe Captura viewer image did not decode',
    );
    await warframe.locator('#warframe-memory-dialog .stubby-memory-close').click();
    await warframe.close();

    const mobileWarframe = await openCheckedPage(browser, `${baseUrl}/shrines/warframe/`, { width: 390, height: 844 });
    assert(
      await mobileWarframe.locator('#main').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'Warframe shrine overflowed horizontally on mobile',
    );
    assert(
      await mobileWarframe.locator('.warframe-profile-strip').evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(' ').length === 2),
      'Warframe profile strip did not keep its compact mobile layout',
    );
    await mobileWarframe.close();

    const sanrio = await openCheckedPage(
      browser,
      `${baseUrl}/shrines/sanrio/`,
      { width: 1280, height: 900 },
      installStaleSearchBundle,
    );
    assert(await sanrio.locator('.sanrio-character-card').count() === 2, 'Sanrio shrine did not render both confirmed favourite-character cards');
    assert(await sanrio.locator('[data-sanrio-collection-carousel] [data-shrine-carousel-panel]').count() === 1, 'Sanrio collection shelf is not ready for additional carousel entries');
    assert(await sanrio.locator('[data-sanrio-collection-carousel] .shrine-carousel-controls').isHidden(), 'single-item Sanrio shelf showed unnecessary carousel controls');
    assert(
      await sanrio.locator('.sanrio-photo-viewer img').evaluate((image) => image.complete && image.naturalWidth > 0),
      'Sanrio collection photo did not decode',
    );
    assert(
      await sanrio.locator('#sanrio-post-list').getByText(latestSanrioTitle, { exact: false }).count() === 1,
      'Sanrio shrine preferred a stale bundled index over the current search index',
    );
    assert(
      await sanrio.locator('#main').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'Sanrio shrine overflowed horizontally on desktop',
    );
    await sanrio.locator('.sanrio-photo-viewer').click();
    assert(await sanrio.locator('#sanrio-photo-dialog').isVisible(), 'Sanrio collection photo viewer did not open');
    assert(
      await sanrio.locator('#sanrio-photo-large').evaluate((image) => image.complete && image.naturalWidth > 0),
      'Sanrio expanded collection photo did not decode',
    );
    await sanrio.locator('#sanrio-photo-dialog .stubby-memory-close').click();
    await sanrio.close();

    const mobileSanrio = await openCheckedPage(browser, `${baseUrl}/shrines/sanrio/`, { width: 390, height: 844 });
    assert(await mobileSanrio.locator('.shrine-header-reservation').isHidden(), 'mobile Sanrio shrine kept its secondary reserved photo frame');
    assert(
      await mobileSanrio.locator('#main').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'Sanrio shrine overflowed horizontally on mobile',
    );
    await mobileSanrio.close();

    const splatoon = await openCheckedPage(
      browser,
      `${baseUrl}/shrines/splatoon/`,
      { width: 1280, height: 900 },
      installStaleSearchBundle,
    );
    assert(await splatoon.locator('#splatoon-smallfry-grid .splatoon-shot').count() === 8, 'Splatoon shrine did not render all Smallfry photos');
    assert(await splatoon.locator('#splatoon-plaza-rolls .splatoon-photo-roll').count() === 4, 'Splatoon shrine did not render all plaza photo rolls');
    assert(await splatoon.locator('#splatoon-plaza-rolls .splatoon-roll-grid .splatoon-shot').count() === 13, 'Splatoon shrine did not preserve all plaza screenshots');
    assert(await splatoon.locator('#splatoon-festival-rolls .splatoon-roll-grid .splatoon-shot').count() === 3, 'Splatoon shrine did not render all Splatoween screenshots');
    assert(await splatoon.locator('#splatoon-photo-count').textContent() === '33 pictures', 'Splatoon shrine overview did not count every unique screenshot');
    assert(await splatoon.locator('#splatoon-current-rank').textContent() === 's rank / ongoing', 'Splatoon shrine overview did not show the current S rank');
    assert(
      await splatoon.locator('#splatoon-rank-up-s time').getAttribute('datetime') === '2026-11-20'
        && await splatoon.locator('#ranked-receipts > .splatoon-section-heading time').getAttribute('datetime') === '2026-11-20',
      'Splatoon S-rank milestone did not preserve the November 20 achievement date',
    );
    assert(
      await splatoon.locator('#splatoon-freshest-fits').evaluate((element) => !element.open)
        && await splatoon.locator('#splatoon-freshest-fits img[src]').count() === 0,
      'Freshest Fits drawer did not start closed with its portrait deferred',
    );
    assert(
      await splatoon.locator('.splatoon-proud-matches > .splatoon-ranked-layout').count() === 2
        && await splatoon.locator('#splatoon-museum-defeat').textContent().then((text) => (
          text.includes('18 / splatted 9 times') && text.includes('6 / 2000p inked') && text.includes('72 / 86')
        )),
      'Splatoon match keepsakes did not preserve the Museum defeat screenshot and its recorded performance',
    );
    assert(await splatoon.locator('[data-ranked-panel]').count() === 4, 'Splatoon ranked scrapbook did not render all gallery panels');
    assert(
      (await splatoon.locator('#panel-splatoon-shrine').textContent()).includes('splatoon 3 + dlc . splatoon raiders , splatoon 2 + dlc')
        && (await splatoon.locator('#panel-splatoon-shrine').textContent()).includes('bloblobber & aerospray rg gaming')
        && !(await splatoon.locator('.pixel-tag').first().textContent()).includes('draft'),
      'Splatoon shrine did not preserve the approved public copy',
    );
    assert(await splatoon.locator('.splatoon-amiibo-era').count() === 4, 'Splatoon amiibo cabinet did not render all four eras');
    assert(await splatoon.locator('.splatoon-amiibo-figure').count() === 29, 'Splatoon amiibo cabinet did not render the core 29 figures');
    assert(
      await splatoon.locator('#amiibo-cabinet img[src*="images/splatoon/icons/"]').count() === 38,
      'Splatoon amiibo cabinet did not render its raster ability icon stickers',
    );
    await splatoon.waitForFunction(() => Array.from(document.querySelectorAll('img[src*="images/splatoon/icons/"]'))
      .every((image) => image.complete && image.naturalWidth > 0));
    assert(
      await splatoon.locator('.splatoon-amiibo-figure.is-hand').count() === 25
        && await splatoon.locator('.splatoon-amiibo-figure.is-missing').count() === 0,
      'Splatoon amiibo physical statuses drifted from 25 at home and none on the wishlist',
    );
    const incomingAmiibo = await splatoon.locator('.splatoon-amiibo-figure.is-incoming strong').allTextContents();
    assert(
      incomingAmiibo.join(',') === 'inkling boy — purple,inkling squid — orange,pearl — original,marina — original',
      'Splatoon cabinet did not keep the four ordered figures separate from figures at home',
    );
    assert(
      await splatoon.locator('.splatoon-amiibo-era[open]').count() === 1
        && await splatoon.locator('.splatoon-amiibo-era[open]').getAttribute('data-amiibo-era') === 'splatoon',
      'Splatoon amiibo cabinet did not open only the original-era drawer by default',
    );
    const amiiboSummary = await splatoon.locator('#splatoon-amiibo-summary').textContent();
    assert(
      amiiboSummary.includes('29 / 29') && amiiboSummary.includes('100%') && amiiboSummary.includes('69 / 76'),
      'Splatoon amiibo summary did not preserve the secured-figure and unlocked-gear totals',
    );
    assert(
      await splatoon.locator('#splatoon-gear-secured .splatoon-gear-card').count() === 23
        && await splatoon.locator('#splatoon-gear-missing .splatoon-gear-card').count() === 0
        && await splatoon.locator('.splatoon-future-gear').isHidden(),
      'Splatoon gear tracker did not group all 23 unique reward sources correctly',
    );
    const sharedInklingGear = splatoon.locator('[data-gear-source="original inkling girl"]');
    assert(
      await sharedInklingGear.textContent().then((text) => text.includes('lime green + orange at home') && text.includes('5 / 5')),
      'Splatoon gear tracker did not combine the original Inkling Girl colour variants',
    );
    const updatedGearProgress = [
      ['original inkling boy', 3, 3],
      ['original inkling squid', 3, 3],
      ['neon pink inkling girl', 5, 5],
      ['neon green inkling boy', 4, 4],
      ['neon purple inkling squid', 3, 3],
      ['octoling girl', 4, 4],
      ['octoling boy', 3, 3],
      ['octoling octopus', 3, 3],
      ['callie', 3, 3],
      ['marie', 3, 3],
      ['yellow inkling', 3, 3],
      ['blue octoling', 3, 3],
      ['smallfry', 3, 3],
      ['original shiver', 3, 3],
      ['original frye', 3, 3],
      ['original big man', 3, 3],
      ['alterna callie', 3, 3],
      ['alterna marie', 3, 3],
      ['side order pearl', 3, 3],
      ['side order marina', 3, 3],
    ];
    for (const [name, obtained, total] of updatedGearProgress) {
      const card = splatoon.locator(`[data-gear-source="${name}"]`);
      assert(
        await card.evaluate((element) => element.classList.contains('is-hand'))
          && await card.locator('.splatoon-gear-card-heading b').textContent() === `${obtained} / ${total}`
          && await card.locator('.splatoon-gear-pieces .is-obtained').count() === obtained
          && await card.locator('.splatoon-gear-pieces').getAttribute('aria-label') === `${obtained} of ${total} gear gifts acquired`,
        `Splatoon gear tracker did not preserve the at-home status and gift progress for ${name}`,
      );
    }
    assert(
      await splatoon.locator('.splatoon-collection-meter').nth(0).getAttribute('aria-valuenow') === '69'
        && await splatoon.locator('.splatoon-collection-meter').nth(0).getAttribute('aria-valuemax') === '76'
        && await splatoon.locator('.splatoon-collection-meter').nth(1).getAttribute('aria-valuenow') === '76',
      'Splatoon gear progress meters did not distinguish 69 acquired pieces from 76 covered by ordered or at-home figures',
    );
    for (const [name, total] of [['original pearl', 4], ['original marina', 3]]) {
      const card = splatoon.locator(`#splatoon-gear-secured [data-gear-source="${name}"]`);
      assert(
        await card.evaluate((element) => element.classList.contains('is-incoming'))
          && await card.locator('.splatoon-gear-card-heading b').textContent() === `0 / ${total}`
          && await card.locator('.splatoon-gear-pieces .is-obtained').count() === 0,
        `Splatoon gear tracker incorrectly marked gifts from incoming ${name} as acquired`,
      );
    }
    assert(
      await splatoon.locator('#splatoon-gear-secured .is-hand .splatoon-gear-pieces span:not(.is-obtained)').count() === 0,
      'Splatoon reward tracker left unacquired pieces in an owned reward set after all headgear was confirmed',
    );
    for (const name of ['original shiver', 'original frye', 'original big man']) {
      assert(
        await splatoon.locator(`[data-gear-source="${name}"] p`).textContent() === 'original + raiders figures at home · shared rewards',
        `Splatoon gear tracker did not group the original and Raiders reward sources for ${name}`,
      );
    }
    const gearShowcaseImage = splatoon.locator('.splatoon-gear-showcase img');
    const gearGallery = splatoon.locator('[data-splatoon-gear-carousel]');
    assert(await gearGallery.locator('[data-shrine-carousel-panel]').count() === 1, 'amiibo gear carousel lost the existing photoshoot');
    assert(await gearGallery.locator('.shrine-carousel-controls').isHidden(), 'single photoshoot showed unnecessary carousel controls');
    await gearShowcaseImage.scrollIntoViewIfNeeded();
    await splatoon.waitForFunction(() => {
      const image = document.querySelector('.splatoon-gear-showcase img');
      return image && image.complete && image.naturalWidth > 0;
    });
    assert(
      await gearShowcaseImage.evaluate((image) => image.naturalWidth === 1280 && image.naturalHeight === 720),
      'Splatoon completed amiibo gear showcase did not decode at its expected size',
    );
    await splatoon.evaluate(() => {
      const gallery = document.querySelector('[data-splatoon-gear-carousel]');
      const fixture = document.createElement('div');
      fixture.id = 'gear-carousel-fixture';
      fixture.setAttribute('aria-label', 'test gear photoshoots');
      for (let index = 0; index < 2; index++) {
        const panel = gallery.querySelector('[data-shrine-carousel-panel]').cloneNode(true);
        panel.removeAttribute('data-carousel-loaded');
        panel.querySelector('h3').textContent = `test outfit ${index + 1}`;
        const image = panel.querySelector('img');
        image.dataset.carouselSrc = image.src;
        image.removeAttribute('src');
        fixture.appendChild(panel);
      }
      gallery.after(fixture);
      window.createShrineCarousel(fixture, { previousLabel: 'previous gear photoshoot', nextLabel: 'next gear photoshoot' });
    });
    const gearFixture = splatoon.locator('#gear-carousel-fixture');
    assert(await gearFixture.locator('[hidden] img:not([src])').count() === 1, 'gear carousel loaded a future slide before it was opened');
    await gearFixture.locator('[data-shrine-carousel-next]').click();
    assert((await gearFixture.locator('[data-shrine-carousel-panel]:not([hidden]) h3').textContent()) === 'test outfit 2', 'gear carousel did not advance the photo and notes together');
    assert(await gearFixture.locator('[data-shrine-carousel-panel]:not([hidden]) img[src]').count() === 1, 'gear carousel did not load the newly selected photo');
    await gearFixture.locator('[data-shrine-carousel-next]').press('ArrowRight');
    assert((await gearFixture.locator('.shrine-carousel-status').textContent()) === '01 / 02', 'gear carousel did not loop forward using the keyboard');
    await gearFixture.locator('[data-shrine-carousel-prev]').click();
    assert((await gearFixture.locator('.shrine-carousel-status').textContent()) === '02 / 02', 'gear carousel did not loop backward');
    await gearFixture.evaluate((fixture) => fixture.remove());
    assert(!(await splatoon.locator('.splatoon-raiders-heading').textContent()).includes('next in line'), 'completed Raiders gifts still show a queue heading');
    assert(await splatoon.locator('.splatoon-raiders-outfit').count() === 4, 'Splatoon Raiders outfit queue did not render all four outfits');
    assert(
      await splatoon.locator('.splatoon-raiders-outfit.is-hand').count() === 4
        && await splatoon.locator('.splatoon-raiders-outfit > small').allTextContents().then((labels) => labels.every((label) => label === 'gift acquired'))
        && await splatoon.locator('.splatoon-raiders-outfit > span').allTextContents().then((counts) => counts.every((count) => count === '1 / 1')),
      'Splatoon Raiders outfit tracker did not mark all four confirmed outfit gifts as acquired',
    );
    const amiiboPublicCopy = await splatoon.locator('#amiibo-cabinet').textContent();
    assert(
      !/A&C Games|PlayAsia|Microplay|Newmarket|C\$|shipping|import charge/i.test(amiiboPublicCopy),
      'Splatoon amiibo cabinet exposed private purchase or shipping details',
    );
    assert(
      await splatoon.locator('#splatoon-rank-up-s').isVisible()
        && await splatoon.locator('[data-ranked-status]').textContent() === '04 / 04'
        && await splatoon.locator('[data-ranked-dot="3"]').getAttribute('aria-current') === 'true'
        && await splatoon.locator('[data-ranked-panel][hidden]').count() === 3,
      'Splatoon ranked scrapbook did not open on its newest entry with matching controls',
    );
    await splatoon.locator('[data-ranked-next]').click();
    assert(
      await splatoon.locator('[data-ranked-status]').textContent() === '01 / 04'
        && await splatoon.locator('[data-ranked-panel]:not([hidden])').textContent().then((text) => text.includes('+200p')),
      'Splatoon ranked scrapbook did not wrap from the newest entry to its oldest entry',
    );
    const splatoonRankedImage = splatoon.locator('[data-ranked-panel]:not([hidden]) .splatoon-ranked-shot img');
    await splatoonRankedImage.scrollIntoViewIfNeeded();
    await splatoon.waitForFunction(() => {
      const image = document.querySelector('[data-ranked-panel]:not([hidden]) .splatoon-ranked-shot img');
      return image && image.complete && image.naturalWidth > 0;
    });
    assert(
      await splatoonRankedImage.evaluate((image) => {
        const bounds = image.getBoundingClientRect();
        return image.complete && image.naturalWidth > 0 && bounds.width / bounds.height > 1.7;
      }),
      'Splatoon ranked receipt image did not decode at its widescreen aspect ratio',
    );
    await splatoon.locator('[data-ranked-next]').click();
    assert(
      await splatoon.locator('[data-ranked-panel]:not([hidden])').textContent().then((text) => text.includes('b+ to a-') && text.includes('only took one try !')),
      'Splatoon ranked scrapbook did not show the A-minus rank-up receipt',
    );
    assert(await splatoon.locator('[data-ranked-status]').textContent() === '02 / 04', 'Splatoon ranked scrapbook counter did not advance to the rank-up receipt');
    await splatoon.locator('[data-ranked-next]').click();
    assert(
      await splatoon.locator('[data-ranked-panel]:not([hidden])').textContent().then((text) => text.includes('+295p') && text.includes('5 wins / 1 loss')),
      'Splatoon ranked scrapbook did not show the new regular series receipt',
    );
    await splatoon.locator('[data-ranked-next]').click();
    assert(
      await splatoon.locator('[data-ranked-panel]:not([hidden])').textContent().then((text) => (
        text.includes('a+ to s') && text.includes('1 win / 3 losses each')
          && text.includes('3 wins / 1 loss') && text.includes('three full series')
          && text.includes('forgot to screenshot the final series card')
          && text.includes('the matchmaking timer kept refusing to end for me')
      )),
      'Splatoon ranked scrapbook did not preserve the S-rank promotion and its three distinct series attempts',
    );
    assert(await splatoon.locator('[data-ranked-status]').textContent() === '04 / 04', 'Splatoon ranked scrapbook counter did not advance to the S-rank promotion');
    await splatoon.locator('#splatoon-rank-up-s [data-splatoon-full]').click();
    await splatoon.waitForFunction(() => {
      const image = document.getElementById('splatoon-photo-large');
      return image.src.endsWith('anarchy-rank-up-s-2026-11-20.webp')
        && image.complete && image.naturalWidth === 1280 && image.naturalHeight === 720;
    });
    assert(
      await splatoon.locator('#splatoon-photo-dialog').isVisible()
        && await splatoon.locator('#splatoon-photo-caption').textContent().then((text) => (
          text.includes('promotion notification') && text.includes('the final series card was not screenshotted')
        )),
      'Splatoon S-rank image viewer did not distinguish the promotion notification from the missing final series card',
    );
    await splatoon.locator('#splatoon-photo-dialog .stubby-memory-close').click();
    await splatoon.locator('[data-ranked-next]').click();
    assert(await splatoon.locator('[data-ranked-status]').textContent() === '01 / 04', 'Splatoon ranked scrapbook did not loop back to the first panel');
    const freshestFits = splatoon.locator('#splatoon-freshest-fits');
    await freshestFits.locator('summary').focus();
    await splatoon.keyboard.press('Enter');
    assert(await freshestFits.evaluate((element) => element.open), 'Freshest Fits drawer did not open with the keyboard');
    await freshestFits.locator('img').scrollIntoViewIfNeeded();
    await splatoon.waitForFunction(() => {
      const image = document.querySelector('#splatoon-freshest-fits img');
      return image.complete && image.naturalWidth === 825 && image.naturalHeight === 1280;
    });
    assert(
      await freshestFits.locator('img').evaluate((image) => {
        const bounds = image.getBoundingClientRect();
        return Math.abs(bounds.width / bounds.height - 825 / 1280) < 0.01
          && getComputedStyle(image).objectFit === 'contain';
      }),
      'Freshest Fits portrait was cropped or displayed at the wrong aspect ratio',
    );
    await freshestFits.locator('[data-splatoon-full]').click();
    await splatoon.waitForFunction(() => {
      const image = document.getElementById('splatoon-photo-large');
      return image.src.endsWith('freshest-fits-november-2026.webp')
        && image.complete && image.naturalWidth === 825 && image.naturalHeight === 1280;
    });
    assert(await splatoon.locator('#splatoon-photo-dialog').isVisible(), 'Freshest Fits portrait did not open in the screenshot viewer');
    await splatoon.keyboard.press('Escape');
    assert(await splatoon.locator('#splatoon-photo-dialog').isHidden(), 'Freshest Fits viewer did not close with Escape');
    await freshestFits.locator('summary').click();
    assert(
      await splatoon.locator('.splatoon-roll-grid img[src]').count() === 0,
      'closed Splatoon photo rolls loaded full images too early',
    );
    await splatoon.locator('.splatoon-photo-roll summary').first().click();
    await splatoon.waitForFunction(() => {
      const roll = document.querySelector('.splatoon-photo-roll[open]');
      return roll && [...roll.querySelectorAll('.splatoon-roll-grid img')]
        .every((image) => image.complete && image.naturalWidth > 0);
    });
    assert(
      await splatoon.locator('.splatoon-roll-grid img[src]').count() === 4,
      'opening one Splatoon photo roll loaded the wrong number of full images',
    );
    await splatoon.locator('.splatoon-photo-roll[open] .splatoon-shot').first().click();
    assert(await splatoon.locator('#splatoon-photo-dialog').isVisible(), 'Splatoon screenshot viewer did not open');
    assert(
      await splatoon.locator('#splatoon-photo-large').evaluate((image) => image.complete && image.naturalWidth > 0),
      'Splatoon expanded screenshot did not decode',
    );
    await splatoon.locator('#splatoon-photo-dialog .stubby-memory-close').click();
    const festivalRoll = splatoon.locator('#splatoon-festival-rolls .splatoon-photo-roll');
    assert(await festivalRoll.locator('.splatoon-roll-grid img[src]').count() === 0, 'Splatoween photos loaded before opening the roll');
    await festivalRoll.locator('summary').click();
    await splatoon.waitForFunction(() => Array.from(document.querySelectorAll('#splatoon-festival-rolls .splatoon-roll-grid img'))
      .every((image) => image.complete && image.naturalWidth === 1280 && image.naturalHeight === 720));
    assert(
      await festivalRoll.locator('.splatoon-roll-grid img[src]').count() === 3
        && await festivalRoll.locator('.splatoon-shot').nth(1).textContent().then((text) => text.includes('neon stage lights'))
        && await festivalRoll.locator('.splatoon-shot').nth(2).locator('img').getAttribute('alt').then((text) => !text.includes('bf')),
      'Splatoween roll did not load its three images with individual captions and accurate solo-photo descriptions',
    );
    const newKeepsakePhotos = [
      { selector: '#splatoon-festival-rolls .splatoon-shot:last-child', file: 'splatoween-2026-deep-cut.webp' },
      { selector: '#splatoon-museum-defeat [data-splatoon-full]', file: 'anarchy-museum-defeat.webp' },
      { selector: '#splatoon-shell-out-jackpot [data-splatoon-full]', file: 'shell-out-chunks-jackpot.webp' },
    ];
    for (const photo of newKeepsakePhotos) {
      await splatoon.locator(photo.selector).click();
      await splatoon.waitForFunction((file) => {
        const image = document.getElementById('splatoon-photo-large');
        return image.src.endsWith(file) && image.complete && image.naturalWidth === 1280 && image.naturalHeight === 720;
      }, photo.file);
      assert(await splatoon.locator('#splatoon-photo-dialog').isVisible(), `Splatoon viewer did not open ${photo.file}`);
      await splatoon.locator('#splatoon-photo-dialog .stubby-memory-close').click();
    }
    assert(
      await splatoon.locator('#splatoon-post-list').getByText(latestSplatoonTitle, { exact: false }).count() === 1,
      'Splatoon shrine preferred a stale bundled index over the current search index',
    );
    assert(
      await splatoon.locator('#main').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'Splatoon shrine overflowed horizontally on desktop',
    );
    await splatoon.close();

    const mobileSplatoon = await openCheckedPage(browser, `${baseUrl}/shrines/splatoon/`, { width: 390, height: 844 });
    assert(
      await mobileSplatoon.locator('#main').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'Splatoon shrine overflowed horizontally on mobile',
    );
    assert(
      await mobileSplatoon.locator('.splatoon-profile-strip').evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(' ').length === 1),
      'Splatoon profile strip did not collapse to one column on mobile',
    );
    assert(
      await mobileSplatoon.locator('#splatoon-rank-up-s').isVisible()
        && await mobileSplatoon.locator('[data-ranked-status]').textContent() === '04 / 04',
      'Splatoon ranked scrapbook did not open on its newest entry on mobile',
    );
    await mobileSplatoon.locator('[data-ranked-prev]').click();
    assert(
      await mobileSplatoon.locator('[data-ranked-status]').textContent() === '03 / 04'
        && await mobileSplatoon.locator('[data-ranked-panel]:not([hidden])').textContent().then((text) => text.includes('+295p')),
      'Splatoon ranked scrapbook did not keep the older entry reachable on mobile',
    );
    await mobileSplatoon.locator('[data-ranked-next]').focus();
    await mobileSplatoon.keyboard.press('ArrowRight');
    assert(await mobileSplatoon.locator('#splatoon-rank-up-s').isVisible(), 'Splatoon S-rank promotion was not reachable with the keyboard on mobile');
    assert(
      await mobileSplatoon.locator('.splatoon-ranked-gallery').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'Splatoon ranked scrapbook overflowed horizontally on mobile',
    );
    await mobileSplatoon.locator('#splatoon-freshest-fits > summary').click();
    await mobileSplatoon.locator('#splatoon-freshest-fits img').scrollIntoViewIfNeeded();
    await mobileSplatoon.waitForFunction(() => {
      const image = document.querySelector('#splatoon-freshest-fits img');
      return image.complete && image.naturalWidth === 825 && image.naturalHeight === 1280;
    });
    assert(
      await mobileSplatoon.locator('#splatoon-freshest-fits').evaluate((element) => element.scrollWidth <= element.clientWidth)
        && await mobileSplatoon.locator('#splatoon-freshest-fits img').evaluate((image) => {
          const bounds = image.getBoundingClientRect();
          return Math.abs(bounds.width / bounds.height - 825 / 1280) < 0.01;
        }),
      'Freshest Fits drawer overflowed or cropped its portrait on mobile',
    );
    await mobileSplatoon.locator('[data-amiibo-era="splatoon-2"] > summary').click();
    assert(
      await mobileSplatoon.locator('[data-amiibo-era="splatoon-2"]').evaluate((element) => element.open),
      'Splatoon amiibo era drawer did not open on mobile',
    );
    assert(
      await mobileSplatoon.locator('#amiibo-cabinet').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'Splatoon amiibo cabinet overflowed horizontally on mobile',
    );
    await mobileSplatoon.locator('.splatoon-photo-roll summary').first().click();
    await mobileSplatoon.waitForFunction(() => {
      const roll = document.querySelector('.splatoon-photo-roll[open]');
      return roll && [...roll.querySelectorAll('.splatoon-roll-grid img')]
        .every((image) => image.complete && image.naturalWidth > 0);
    });
    assert(
      await mobileSplatoon.locator('.splatoon-photo-roll[open]').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'open Splatoon photo roll overflowed horizontally on mobile',
    );
    await mobileSplatoon.locator('#splatoon-festival-rolls summary').click();
    assert(
      await mobileSplatoon.locator('#lobby-keepsakes').evaluate((element) => element.scrollWidth <= element.clientWidth)
        && await mobileSplatoon.locator('#splatoon-museum-defeat').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'new Splatoon keepsakes overflowed horizontally on mobile',
    );
    await mobileSplatoon.close();

    const league = await openCheckedPage(
      browser,
      `${baseUrl}/shrines/league/`,
      { width: 1280, height: 900 },
      installStaleSearchBundle,
    );
    assert(await league.locator('.league-champion-card').count() === 4, 'League shrine did not render the four main champions');
    assert(await league.locator('.league-wardrobe').count() === 4, 'League shrine did not render all four skin wardrobes');
    assert(await league.locator('.league-skin-card').count() === 60, 'League shrine did not render all 60 main-roster skins');
    assert(await league.locator('.league-chroma-card').count() === 235, 'League shrine did not render all 235 tracked chroma variants');
    assert(
      await league.locator('.league-wardrobe').evaluateAll((wardrobes) => wardrobes.map((wardrobe) => wardrobe.querySelectorAll('.league-skin-card').length).join(',') === '16,14,19,11'),
      'League skin cabinets did not preserve each champion inventory count',
    );
    assert(
      await league.locator('.league-wardrobe').evaluateAll((wardrobes) => wardrobes.map((wardrobe) => wardrobe.querySelectorAll('.league-chroma-card').length).join(',') === '60,53,54,68'),
      'League chroma cabinets did not preserve each champion inventory count',
    );
    assert(
      await league.locator('.league-skin-card img[src], .league-chroma-card img[src]').count() === 0,
      'League collection art loaded before a wardrobe was opened',
    );
    assert(
      await league.locator('.league-party-grid img').evaluateAll((images) => images.length === 4
        && images.every((image) => image.complete && image.naturalWidth > 0)),
      'League shrine champion portraits did not all decode',
    );
    assert(
      (await league.locator('.league-terminal').textContent()).includes('me0wberry #164'),
      'League shrine did not render the confirmed Riot ID',
    );
    assert(
      (await league.locator('.league-terminal').textContent()).includes('regionnorth america / na1'),
      'League shrine profile terminal did not render the confirmed region',
    );
    assert(
      (await league.locator('.league-profile-strip').textContent()).includes('support / enchanter'),
      'League shrine did not use the requested enchanter role wording',
    );
    assert(
      (await league.locator('.league-champion-notes').first().textContent()).includes('( forgot )'),
      'League shrine did not preserve the requested parenthesis spacing',
    );
    assert(
      (await league.locator('.league-source-notes').textContent()).includes('my forever four')
        && (await league.locator('.league-source-notes').textContent()).includes("where i'm at now")
        && (await league.locator('.league-source-notes').textContent()).includes('tiny update note'),
      'League shrine profile notes did not use the refreshed personal copy',
    );
    assert(
      (await league.locator('.league-account-collection').textContent()).includes('466 skins')
        && (await league.locator('.league-account-collection').textContent()).includes('345 chromas'),
      'League shrine did not render the whole-account collection totals',
    );
    assert(
      (await league.locator('.league-rank-history').textContent()).includes('2025emerald 3')
        && (await league.locator('.league-rank-history').textContent()).includes('2024 s3platinum 1'),
      'League shrine did not render the recent completed Solo Queue finishes',
    );
    assert(
      !(await league.locator('.league-account-collection').textContent()).includes('insured')
        && !(await league.locator('.pixel-tag').first().textContent()).includes('draft'),
      'League shrine still includes draft or removed status language',
    );
    assert(
      await league.getByText('PsyOps Sona', { exact: true }).count() === 1,
      'League shrine did not preserve the official PsyOps capitalization',
    );
    assert(
      (await league.locator('.league-skin-card').filter({ hasText: 'Battle Dove Seraphine' }).locator('.league-skin-heading > span').textContent()) === '6 / 6 chromas',
      'League shrine did not use the verified Battle Dove chroma count',
    );
    assert(
      await league.locator('[data-league-champion="nami"] .league-skin-card.is-missing').count() === 1
        && await league.locator('[data-league-champion="nami"] .league-skin-card.is-missing').filter({ hasText: 'Koi Nami' }).count() === 1,
      'League shrine did not retain Koi Nami as the only missing Nami skin',
    );
    assert(
      await league.locator('[data-league-champion="nami"] .league-skin-card.is-owned').filter({ hasText: 'River Spirit Nami' }).count() === 1
        && (await league.locator('[data-league-champion="nami"] [data-league-totals]').textContent()).includes('13 / 14 skins · 37 / 53 chromas'),
      'League shrine did not reflect River Spirit Nami ownership with unchanged chroma totals',
    );
    assert(
      await league.locator('.league-honourable-grid article').count() === 3,
      'League shrine did not render all mastery-led honourable mentions',
    );
    assert(
      await league.locator('.league-honourable-grid img').evaluateAll((images) => images.length === 3
        && images.every((image) => image.complete && image.naturalWidth > 0)),
      'League honourable-mention portraits did not all decode',
    );
    assert(
      await league.locator('.league-profile-links a').evaluateAll((links) => links.length === 3
        && links.every((link) => link.href.includes('me0wberry-164'))),
      'League shrine profile links did not resolve to the confirmed Riot ID',
    );
    await league.locator('.league-wardrobe').first().locator('summary').click();
    assert(await league.locator('.league-wardrobe-body').first().isVisible(), 'League skin wardrobe did not open');
    await league.waitForFunction(() => document.querySelectorAll('[data-league-champion="sona"] .league-skin-card img[src], [data-league-champion="sona"] .league-chroma-card img[src]').length === 76);
    await league.waitForFunction(() => {
      const image = document.querySelector('[data-league-champion="sona"] .league-skin-splash img');
      return image && image.complete && image.naturalWidth > 0;
    });
    const firstLeagueChroma = league.locator('[data-league-champion="sona"] .league-chroma-card img').first();
    await firstLeagueChroma.scrollIntoViewIfNeeded();
    await league.waitForFunction(() => {
      const image = document.querySelector('[data-league-champion="sona"] .league-chroma-card img');
      return image && image.complete && image.naturalWidth > 0;
    });
    assert(
      await league.locator('[data-league-champion="nami"] .league-skin-card img[src], [data-league-champion="nami"] .league-chroma-card img[src]').count() === 0,
      'Opening Sona\'s wardrobe also loaded a closed wardrobe',
    );
    await league.waitForFunction(() => {
      const list = document.querySelector('#league-post-list');
      return list && !list.textContent.includes('looking through the archive');
    });
    assert(await league.locator('#league-post-list li').count() > 0, 'League shrine did not finish gathering related posts');
    assert(
      await league.locator('#main').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'League shrine overflowed horizontally on desktop',
    );
    await league.close();

    const mobileLeague = await openCheckedPage(browser, `${baseUrl}/shrines/league/`, { width: 390, height: 844 });
    assert(
      await mobileLeague.locator('#main').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'League shrine overflowed horizontally on mobile',
    );
    assert(
      await mobileLeague.locator('.league-room-hero').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'League shrine hero clipped content on mobile',
    );
    assert(
      await mobileLeague.locator('.league-party-grid').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'League champion portraits exceeded their mobile grid',
    );
    assert(
      await mobileLeague.locator('.league-profile-strip').evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(' ').length === 1),
      'League profile strip did not collapse to one column on mobile',
    );
    await mobileLeague.locator('.league-wardrobe').first().locator('summary').click();
    await mobileLeague.waitForFunction(() => {
      const image = document.querySelector('[data-league-champion="sona"] .league-skin-splash img');
      return image && image.complete && image.naturalWidth > 0;
    });
    assert(
      await mobileLeague.locator('.league-wardrobe').first().evaluate((element) => element.scrollWidth <= element.clientWidth),
      'Open League collection cabinet overflowed horizontally on mobile',
    );
    await mobileLeague.close();

    const pollValues = new Map();
    const poll = await openCheckedPage(
      browser,
      `${baseUrl}/now/`,
      { width: 1280, height: 900 },
      async (page) => {
        await page.route('https://counterapi.com/**', async (route) => {
          const url = new URL(route.request().url());
          const key = decodeURIComponent(url.pathname.split('/').pop());
          let value = pollValues.get(key) || 1;
          if (!url.searchParams.has('readOnly')) {
            value += 1;
            pollValues.set(key, value);
          }
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify({ value }),
          });
        });
      },
    );
    await poll.waitForFunction(() => document.querySelector('[data-poll-status]')?.textContent.includes('pick one answer'));
    const pollIdentity = await poll.evaluate(() => ({
      id: document.querySelector('[data-monthly-poll]').dataset.pollId,
      heading: document.querySelector('#monthly-poll-title').textContent.trim(),
      nowDate: document.querySelector('.now-entry .panel-updated').textContent.trim(),
    }));
    const pollMonths = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
    const [pollMonth, pollYear] = pollIdentity.nowDate.toLowerCase().split(/\s+/);
    const expectedPollId = pollYear + '-' + String(pollMonths.indexOf(pollMonth) + 1).padStart(2, '0');
    assert(pollIdentity.id === expectedPollId, 'monthly poll ID is not synchronized with the current Now entry');
    assert(pollIdentity.heading.startsWith(pollMonth + ' '), 'monthly poll heading is not synchronized with the current Now entry');
    const gamesPollOption = poll.locator('[data-poll-option="games"]');
    await gamesPollOption.click();
    await poll.waitForFunction(() => document.querySelector('[data-poll-status]')?.textContent.includes('you picked games'));
    assert(await gamesPollOption.getAttribute('class').then((value) => value.includes('is-selected')), 'monthly poll did not mark the saved choice');
    assert(await poll.locator('[data-poll-option]:not(:disabled)').count() === 0, 'monthly poll allowed a second vote');
    assert(
      await poll.evaluate((key) => localStorage.getItem(key), 'me0wberry_poll_' + pollIdentity.id) === 'games',
      'monthly poll did not save the vote locally',
    );
    await poll.reload({ waitUntil: 'domcontentloaded' });
    await poll.waitForFunction(() => document.querySelector('[data-poll-status]')?.textContent.includes('you picked games'));
    assert(await poll.locator('[data-poll-option="games"].is-selected').count() === 1, 'monthly poll choice did not survive a reload');
    await poll.close();

    const feed = await openCheckedPage(browser, `${baseUrl}/feed.xml`, { width: 1000, height: 900 });
    assert(await feed.locator('.feed-entry').count() > 0, 'RSS reading view did not render entries');
    await feed.locator('[data-feed-filter="stubby"]').click();
    const visibleFeedCategories = await feed.locator('.feed-entry:visible').evaluateAll((entries) => entries.map((entry) => entry.dataset.category));
    assert(visibleFeedCategories.length > 0 && visibleFeedCategories.every((category) => category === 'stubby'), 'RSS category filter showed the wrong posts');
    assert((await feed.locator('#feed-filter-status').textContent()).includes('in stubby'), 'RSS category filter did not update its status');
    await feed.close();

    const rssReader = await openCheckedPage(browser, `${baseUrl}/rss/`, { width: 1000, height: 900 });
    assert(await rssReader.locator('.rss-reader-entry').count() > 0, 'browser-friendly RSS reader did not render entries');
    assert(
      (await rssReader.locator('#rss-feed-address').textContent()).trim() === 'https://me0wberry.com/feed.xml',
      'browser-friendly RSS reader has the wrong subscription address',
    );
    await rssReader.locator('#rss-copy-address').click();
    await rssReader.waitForFunction(() => document.querySelector('#rss-copy-status')?.textContent.includes('copied'));
    await rssReader.locator('[data-rss-filter="stubby"]').click();
    const readableFeedCategories = await rssReader.locator('.rss-reader-entry').evaluateAll((entries) => entries.map((entry) => entry.dataset.category));
    assert(readableFeedCategories.length > 0 && readableFeedCategories.every((category) => category === 'stubby'), 'browser-friendly RSS category filter showed the wrong posts');
    assert((await rssReader.locator('#rss-reader-status').textContent()).includes('in stubby'), 'browser-friendly RSS category filter did not update its status');
    await rssReader.close();

    const wanderer = await openCheckedPage(browser, `${baseUrl}/?entered=1`, { width: 1280, height: 800 });
    await wanderer.evaluate(() => { Math.random = () => 0; });
    await Promise.all([
      wanderer.waitForURL(`${baseUrl}/info/index.html`),
      wanderer.locator('#sidebar button').filter({ hasText: 'surprise me' }).click(),
    ]);
    assert(
      await wanderer.evaluate(() => JSON.parse(localStorage.getItem('me0wberry_passport_v1') || '{}').stamps?.includes('wander')),
      'Surprise Me did not record its passport stamp',
    );
    await wanderer.close();

    for (const category of ARCHIVE_CATEGORIES) {
      const categoryArchive = await openCheckedPage(
        browser,
        `${baseUrl}/archive/${category.id}/`,
        { width: 1280, height: 900 },
        category.id === 'games' ? installStaleSearchBundle : undefined,
      );
      assert(
        await categoryArchive.locator(`body[data-archive-category="${category.id}"]`).count() === 1,
        `${category.id} archive has the wrong category configuration`,
      );
      const archiveHeading = await categoryArchive.locator('.panel-heading').evaluate((element) => {
        const heading = element.cloneNode(true);
        heading.querySelectorAll('[aria-hidden="true"]').forEach((decoration) => decoration.remove());
        return heading.textContent.trim();
      });
      assert(archiveHeading === `${category.label} archive`, `${category.id} archive has the wrong visible heading`);
      assert(await categoryArchive.locator('.page-nav-link').count() === 2, `${category.id} archive navigation is inconsistent`);
      assert(await categoryArchive.locator('#archive-list > div').count() > 0, `${category.id} archive loaded no posts`);
      if (category.id === 'games') {
        assert(
          (await categoryArchive.locator('#archive-list > div').first().textContent()).includes(latestGamesTitle),
          'category archive preferred a stale bundled index over the current category index',
        );
      }
      await categoryArchive.close();
    }

    const post = await openCheckedPage(
      browser,
      `${baseUrl}/posts/beauty/2026-07-29-july-update.html`,
      { width: 1280, height: 900 },
    );
    assert(await post.locator('link[href^="../../post.css"]').count() === 1, 'post.css is not linked once');
    assert(await post.locator('.page-last-edited').count() === 0, 'dated post received a redundant last-edited label');
    assert(await post.locator('#panel-player .player-controls').isVisible(), 'modern post player controls are not visible');
    assert(
      await post.locator('.post-container').evaluate((element) => parseFloat(getComputedStyle(element).borderRadius) >= 14),
      'post window did not receive the rounded chrome',
    );
    assert(
      await post.locator('.post-back').first().evaluate((element) => getComputedStyle(element).borderRadius === '999px'),
      'post footer navigation did not receive the shared bubble shape',
    );
    const postWindow = await post.locator('.post-container').boundingBox();
    const postPlayer = await post.locator('#panel-player').boundingBox();
    assert(postWindow && postPlayer && postWindow.x + postWindow.width < postPlayer.x, 'desktop post player overlaps the post window');
    await post.locator('.slide-next').click();
    assert((await post.locator('#post-slide-track').getAttribute('style') || '').includes('-100%'), 'post gallery did not advance');
    await post.close();

    const mobilePost = await openCheckedPage(
      browser,
      `${baseUrl}/posts/beauty/2026-07-29-july-update.html`,
      { width: 390, height: 844 },
    );
    assert(await mobilePost.locator('#panel-player').isVisible(), 'mobile post player is not accessible');
    assert(
      await mobilePost.locator('#panel-player').evaluate((element) => getComputedStyle(element).position === 'static'),
      'mobile post player did not join the page flow',
    );
    await mobilePost.close();

    const spritePost = await openCheckedPage(browser, `${baseUrl}/posts/games/2026-12-03-its-deadlock-time.html`, { width: 1440, height: 900 });
    await spritePost.locator('[data-sprite-launch]').click();
    assert(await spritePost.locator('#sprite-note').evaluate(note => {
      const box = note.getBoundingClientRect();
      return box.width >= 176 && box.right < document.querySelector('.post-container').getBoundingClientRect().left;
    }), 'post sprite is too small or covers the reading column');
    const openPlayerEntry = spritePost.locator('[data-taskbar-window="panel-player"]');
    assert(await openPlayerEntry.isVisible(), 'opted-in post taskbar did not list the player');
    await openPlayerEntry.hover();
    await openPlayerEntry.getByRole('button', { name: 'close player' }).click();
    assert(await spritePost.locator('#panel-player').isHidden() && await openPlayerEntry.count() === 0, 'existing taskbar window did not close from its corner button');
    assert(await spritePost.locator('[data-taskbar-window="sprite-note"]').isVisible(), 'closing the player also removed the sprite entry');
    await spritePost.close();

    const info = await openCheckedPage(browser, `${baseUrl}/info/`, { width: 1440, height: 900 });
    assert(await info.locator('.info-companion-frame').isVisible(), 'wide Info layout did not show its reserved artwork frame');
    const infoCopyBox = await info.locator('.info-identity-card > div').nth(1).boundingBox();
    const infoFrameBox = await info.locator('.info-companion-frame').boundingBox();
    assert(
      infoCopyBox && infoFrameBox && infoCopyBox.x + infoCopyBox.width <= infoFrameBox.x,
      'Info reserved artwork frame overlaps the profile copy',
    );
    await info.close();

    const instagramPosts = [
      ...personaCollection.works.find((work) => work.id === 'character-reference').instagramPosts.map((post) => post.url),
      personaCollection.expressionPost,
    ];
    const embedRequests = [];
    const interceptInstagram = (page) => page.route(
      (url) => instagramPosts.some((post) => url.href === `${post}embed/`),
      (route) => {
        embedRequests.push(route.request().url());
        return route.fulfill({ contentType: 'text/html', body: '<title>Instagram fixture</title><p>Expression roulette</p>' });
      },
    );
    const persona = await openCheckedPage(browser, `${baseUrl}/persona/`, { width: 1440, height: 900 }, interceptInstagram);
    const spriteLaunch = persona.locator('[data-sprite-launch]');
    const sprite = persona.locator('#sprite-note');
    const spriteTaskbar = persona.locator('[data-taskbar-window="sprite-note"]');
    assert(await spriteLaunch.isVisible() && await sprite.isHidden(), 'sprite note did not start closed');
    assert(await sprite.locator('img').count() === 0, 'sprite note loaded artwork before opt-in');
    await spriteLaunch.click();
    assert(await spriteTaskbar.isVisible(), 'open sprite note is missing from the taskbar');
    assert(await sprite.evaluate((note) => {
      const rect = note.getBoundingClientRect();
      return rect.width >= 176 && Math.abs(rect.width - rect.height) < 1
        && rect.right < document.querySelector('.persona-page-panel').getBoundingClientRect().left;
    }), 'desktop sprite note is not square or covers the gallery');
    for (let count = 0; count < 8; count++) {
      const previous = await sprite.locator('img').getAttribute('src');
      await sprite.locator('[data-sprite-shuffle]').click();
      assert(previous !== await sprite.locator('img').getAttribute('src'), 'sprite shuffle repeated the current expression');
    }
    const oldBox = await sprite.boundingBox();
    const grip = await sprite.locator('[data-sprite-grip]').boundingBox();
    await persona.mouse.move(grip.x + 15, grip.y + 5);
    await persona.mouse.down();
    await persona.mouse.move(grip.x + 44, grip.y + 78, { steps: 5 });
    await persona.mouse.up();
    assert((await sprite.boundingBox()).y > oldBox.y + 30, 'sprite note did not drag by its title');
    const gripControl = sprite.locator('[data-sprite-grip]');
    await gripControl.press('Home');
    assert(Math.abs((await sprite.boundingBox()).y - oldBox.y) < 2, 'keyboard did not reset sprite-note position');
    const handle = sprite.locator('[data-sprite-resize]');
    const handleBox = await handle.boundingBox();
    await persona.mouse.move(handleBox.x + 8, handleBox.y + 8);
    await persona.mouse.down();
    await persona.mouse.move(handleBox.x + 36, handleBox.y + 35, { steps: 5 });
    await persona.mouse.up();
    const larger = await sprite.boundingBox();
    assert(larger.width > oldBox.width + 10 && Math.abs(larger.width - larger.height) < 1, 'desktop corner resize did not preserve the square');
    await handle.press('Home');
    assert(Math.abs((await sprite.boundingBox()).width - oldBox.width) < 2, 'keyboard did not reset sprite-note size');
    await sprite.locator('[data-sprite-minimize]').click();
    assert(await sprite.isHidden() && await spriteTaskbar.isVisible(), 'minimize did not keep a taskbar entry');
    await spriteTaskbar.getByRole('button', { name: 'restore sprite note' }).click();
    await sprite.waitFor({ state: 'visible' });
    await persona.reload({ waitUntil: 'domcontentloaded' });
    await sprite.waitFor({ state: 'visible' });
    await spriteTaskbar.hover();
    await spriteTaskbar.getByRole('button', { name: 'close sprite note' }).click();
    assert(await sprite.isHidden() && await spriteTaskbar.count() === 0, 'taskbar close did not fully close the sprite');
    await persona.reload({ waitUntil: 'domcontentloaded' });
    await spriteLaunch.waitFor({ state: 'visible' });
    assert(await sprite.isHidden(), 'sprite note did not remember being closed');
    assert(
      await persona.locator('.persona-page-panel').evaluate((element) => getComputedStyle(element).position === 'relative'),
      'persona panel is still using floating-window sizing',
    );
    assert(
      await persona.locator('.persona-page-panel > .panel-body').evaluate((element) => element.scrollHeight <= element.clientHeight + 2),
      'persona panel still clips its content into an inner scroller',
    );
    assert(await persona.locator('.persona-reserved-frame').isVisible(), 'Persona continuation shelf did not show its reserved artwork frame');
    const personaPieceBox = await persona.locator('.persona-piece-card').boundingBox();
    const personaFrameBox = await persona.locator('.persona-reserved-frame').boundingBox();
    assert(
      personaPieceBox && personaFrameBox && personaFrameBox.y >= personaPieceBox.y + personaPieceBox.height,
      'Persona reserved artwork frame competes with the credited artwork card',
    );
    const personaArt = persona.locator('.persona-piece-art');
    assert(await personaArt.locator('img').evaluate((element) => getComputedStyle(element).objectFit === 'contain'), 'Persona art is cropped');
    await personaArt.click();
    const personaDialog = persona.locator('#persona-art-dialog');
    assert(await personaDialog.evaluate((element) => element.open), 'Persona artwork viewer did not open');
    const featuredPersona = personaCollection.works.find((work) => work.id === personaCollection.featured);
    assert(await personaDialog.locator('.persona-dialog-credit').textContent() === `art by ${featuredPersona.artist.name} ↗`, 'Persona viewer lost artist credit');
    assert(await personaDialog.locator('.persona-dialog-image').evaluate((element, width) => element.naturalWidth === width, featuredPersona.width), 'Persona viewer did not load the website export');
    await personaDialog.locator('.persona-dialog-zoom').click();
    assert(await personaDialog.locator('.persona-dialog-zoom').getAttribute('aria-pressed') === 'true', 'Persona actual-size toggle failed');
    await persona.keyboard.press('Escape');
    assert(!await personaDialog.evaluate((element) => element.open), 'Escape did not close the Persona viewer');
    assert(await personaArt.evaluate((element) => element === document.activeElement), 'Persona viewer did not restore focus');
    await persona.locator('.persona-collection-open').first().click();
    assert(await personaDialog.locator('.persona-dialog-zoom').getAttribute('aria-pressed') === 'false', 'Persona viewer did not reset zoom');
    await personaDialog.locator('.persona-dialog-close').click();
    for (const work of personaCollection.works) {
      await persona.locator(`#work-${work.id} .persona-collection-open`).click();
      assert(await personaDialog.locator('.persona-dialog-credit').textContent() === `art by ${work.artist.name} ↗`, `Persona credit mismatch on ${work.id}`);
      assert(await personaDialog.locator('.persona-dialog-original').getAttribute('href').then((href) => href.endsWith(work.image)), `Persona export link mismatch on ${work.id}`);
      await persona.keyboard.press('Escape');
    }
    assert(await persona.locator('.persona-collection-item').count() === personaCollection.works.length, 'Persona collection count is wrong');
    const instagramFrame = persona.locator('.persona-instagram-frame iframe');
    assert(embedRequests.length === 0 && await instagramFrame.count() === 0, 'Instagram was loaded without opt-in');
    for (const post of instagramPosts) {
      const instagramToggle = persona.locator(`[data-persona-instagram="${post}embed/"]`);
      const card = persona.locator('.persona-instagram-card').filter({ has: instagramToggle });
      assert(await card.locator('a').getAttribute('href') === post, 'Instagram fallback link is missing');
      await instagramToggle.click();
      await card.frameLocator('iframe').getByText('Expression roulette').waitFor();
      assert(embedRequests.at(-1) === `${post}embed/` && await instagramToggle.getAttribute('aria-expanded') === 'true', 'Instagram load control did not open the requested post');
      assert(await instagramFrame.getAttribute('referrerpolicy') === 'no-referrer', 'Instagram embed lost its referrer policy');
      await instagramToggle.click();
      assert(await instagramFrame.count() === 0 && await instagramToggle.getAttribute('aria-expanded') === 'false', 'closing the Instagram post left the player running');
    }
    const privateShelf = persona.locator('.persona-private-shelf');
    assert(await privateShelf.locator('[data-persona-open], a[href$=".webp"]').count() === 0, 'private reference can open in the artwork viewer');
    assert(await privateShelf.locator('img').getAttribute('src') === '../images/persona/me0wberry-private-reference-frosted.webp', 'private reference loaded something other than its colour teaser');
    assert(await privateShelf.locator('a.pixel-btn').getAttribute('href') === '../info/index.html#find-me-title', 'private reference should offer contact, not file access');
    assert(!(await persona.locator('.persona-profile-notes').textContent()).includes('twin buns'), 'appearance notes still prescribe the first hairstyle');
    assert((await persona.locator('.persona-profile-notes').textContent()).includes('slight wave'), 'general hair guidance is missing');
    await persona.close();

    const mobilePersona = await openCheckedPage(browser, `${baseUrl}/persona/`, { width: 390, height: 844 }, interceptInstagram);
    await mobilePersona.locator('[data-sprite-launch]').click();
    const mobileSprite = mobilePersona.locator('[data-sprite-host] #sprite-note');
    assert(await mobileSprite.evaluate((element) => !element.classList.contains('is-floating') && element.getBoundingClientRect().right <= innerWidth), 'mobile sprite did not stay inline');
    await mobileSprite.locator('[data-sprite-minimize]').click();
    assert(await mobileSprite.isHidden() && (await mobilePersona.locator('[data-sprite-launch]').textContent()).includes('restore'), 'mobile sprite cannot restore without the taskbar');
    await mobilePersona.locator('[data-sprite-launch]').click();
    await mobileSprite.locator('[data-sprite-close]').click();
    const mobileExpression = mobilePersona.locator('.persona-expression-list img').first();
    await mobileExpression.scrollIntoViewIfNeeded();
    assert(await mobileExpression.evaluate(async (image) => {
      await image.decode();
      const { width, height } = image.getBoundingClientRect();
      return width >= 200 && Math.abs(width - height) < 1 && getComputedStyle(image).objectFit === 'contain';
    }), 'mobile Persona expression is cropped or reduced to a tiny thumbnail');
    assert(await mobilePersona.locator('.persona-reserved-frame').isVisible(), 'mobile Persona continuation shelf lost its reserved artwork frame');
    assert(
      await mobilePersona.locator('#main').evaluate((element) => element.scrollWidth <= element.clientWidth),
      'mobile Persona layout overflowed after adding the continuation shelf',
    );
    const mobileInstagramToggle = mobilePersona.locator(`[data-persona-instagram="${personaCollection.expressionPost}embed/"]`);
    await mobileInstagramToggle.click();
    const mobileInstagramFrame = mobilePersona.locator('#persona-instagram-frame iframe');
    assert(await mobileInstagramFrame.evaluate((frame) => frame.getBoundingClientRect().right <= innerWidth), 'mobile Instagram embed overflows the viewport');
    await mobileInstagramToggle.click();
    await mobilePersona.locator('.persona-piece-art').click();
    assert(await mobilePersona.locator('#persona-art-dialog').evaluate((element) => element.open && element.scrollWidth <= element.clientWidth), 'mobile Persona viewer overflowed');
    await mobilePersona.locator('.persona-dialog-zoom').click();
    assert(await mobilePersona.locator('.persona-dialog-viewport').evaluate((element) => element.scrollWidth > element.clientWidth), 'mobile Persona actual-size image cannot be panned');
    await mobilePersona.locator('.persona-dialog-close').click();
    await mobilePersona.close();

    const toybox = await openCheckedPage(browser, `${baseUrl}/toybox/`, { width: 1280, height: 900 }, async (page) => {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', { value: {
          writeText: async (value) => { window.testCopiedKaomoji = value; },
        } });
      });
    });
    assert(await toybox.locator('.page-nav-link').count() === 1, 'trinkets does not use the shared page navigation bubble');
    assert(
      await toybox.locator('.page-nav-link').evaluate((element) => getComputedStyle(element).borderRadius === '999px'),
      'trinkets page navigation bubble styling did not load',
    );
    assert(await toybox.locator('.toybox-kaomoji').count() === 166, 'complete kaomoji catalogue did not render');
    const expectedKaomojiCounts = { cats: 16, happy: 59, sweet: 38, moods: 53 };
    for (const [group, expectedCount] of Object.entries(expectedKaomojiCounts)) {
      const shelf = toybox.locator(`[data-kaomoji-group="${group}"]`);
      assert(await shelf.locator('.toybox-kaomoji').count() === expectedCount, `${group} kaomoji shelf count drifted`);
      assert(await shelf.locator('.toybox-kaomoji:visible').count() === 8, `${group} kaomoji preview is not compact`);
    }
    const sweetFaces = await toybox.locator('[data-kaomoji-group="sweet"] .toybox-kaomoji-value').allTextContents();
    const catFaces = await toybox.locator('[data-kaomoji-group="cats"] .toybox-kaomoji-value').allTextContents();
    const allFaces = await toybox.locator('.toybox-kaomoji-value').allTextContents();
    const removedFaces = ['₍⸍⸌̣ʷ̣̫⸍̣⸌₎', '꒰(ू•‧̫•ू )꒱', 'Ꮚ♡ꈊ♡Ꮚ', 'ʜîʚ₍⑅ᐢ.ˬ.ᐢ₎♡', '⧫(◕ ˑ̫ ◕)⧫'];
    assert(removedFaces.every((face) => !allFaces.includes(face)), 'removed kaomojis are still present');
    assert(allFaces.includes('( •́ ω•́ )✧') && !allFaces.includes('( • ̀ω•́ )✧'), 'corrected happy kaomoji is missing');
    assert(sweetFaces.includes('𐔌՞ ܸ.ˬ.ܸ՞𐦯') && sweetFaces.includes('𐔌՞. .՞𐦯') && sweetFaces.includes('₍⑅ᐢ..ᐢ₎♡'), 'sweet kaomoji moves are missing');
    assert(!catFaces.includes('𐔌՞ ܸ.ˬ.ܸ՞𐦯') && !catFaces.includes('𐔌՞. .՞𐦯') && !catFaces.includes('₍⑅ᐢ..ᐢ₎♡'), 'moved sweet kaomojis remain in cats');
    await toybox.locator('[data-kaomoji-group="sweet"] .toybox-kaomoji-toggle').click();
    assert(await toybox.locator('[data-kaomoji-group="sweet"] .toybox-kaomoji:visible').count() === 38, 'sweet kaomoji shelf did not expand');
    await toybox.locator('[data-kaomoji-group="sweet"] .toybox-kaomoji-toggle').click();
    assert(await toybox.locator('[data-kaomoji-group="sweet"] .toybox-kaomoji:visible').count() === 8, 'sweet kaomoji shelf did not collapse');
    await toybox.locator('[data-kaomoji-group="cats"] .toybox-kaomoji-toggle').click();
    const lunaFace = toybox.locator('[data-kaomoji-source="luna-town"]').first();
    await lunaFace.hover();
    const creditsBubble = toybox.locator('#trinket-credit-bubble');
    await creditsBubble.waitFor({ state: 'visible' });
    assert((await creditsBubble.textContent()).includes('Luna Town kaomoji shrine'), 'kaomoji hover credits lost their source');
    await creditsBubble.hover();
    await toybox.waitForTimeout(350);
    assert(await creditsBubble.isVisible(), 'kaomoji credits vanished when the pointer moved onto the bubble');
    await lunaFace.click();
    assert(await toybox.evaluate(() => window.testCopiedKaomoji) === await lunaFace.locator('.toybox-kaomoji-value').textContent(), 'hover credits interfered with click-to-copy');
    await toybox.keyboard.press('Escape');
    assert(await creditsBubble.isHidden(), 'Escape did not dismiss hover credits');
    const faceCreditsButton = lunaFace.locator('..').locator('.toybox-kaomoji-credits');
    await faceCreditsButton.focus();
    await faceCreditsButton.press('Enter');
    assert(await creditsBubble.isVisible(), 'kaomoji credit control did not open with the keyboard');
    await creditsBubble.locator('.trinket-credit-close').click();
    assert(await creditsBubble.isHidden(), 'credit close button reopened the bubble');
    assert(await faceCreditsButton.evaluate(button => button === document.activeElement), 'credit close did not return focus to its opener');
    const emojiFace = toybox.locator('[data-kaomoji-source="emoji-combos"]').first();
    await emojiFace.hover();
    assert(await creditsBubble.locator('a[href="https://emojicombos.com/kaomoji?showSensitive=1"]').count() === 1, 'non-Luna kaomoji lost the requested Emoji Combos attribution');
    await toybox.keyboard.press('Escape');
    assert(await toybox.locator('[data-luna-id]').count() === 557, 'Luna Town selections are missing or duplicated');
    const lunaCounts = { stamp: 30, background: 21, icon: 34, pixel: 65, divider: 17, frame: 2, blinkie: 384, button: 4 };
    for (const [kind, count] of Object.entries(lunaCounts)) {
      assert(await toybox.locator(`[data-luna-kind="${kind}"] [data-luna-id]`).count() === count, `Luna Town ${kind} shelf lost a selected item`);
      assert(await toybox.locator(`[data-luna-kind="${kind}"] .toybox-luna-card:visible`).count() === Math.min(6, count), `Luna Town ${kind} preview is not compact`);
    }
    const newBlinkies = await toybox.evaluate(() => window.MEOWBERRY_LUNA_GRAPHICS.filter(item => item.selection.startsWith('blinkies-20261105:')));
    assert(newBlinkies.length === 383 && newBlinkies.every(item => item.kind === 'blinkie' && item.preview !== item.file), 'new blinkies lost a selected original or its still preview');
    const newBlinkieStills = await toybox.evaluate(() => window.MEOWBERRY_LUNA_GRAPHICS.filter(item => item.selection.startsWith('blinkies-20261105:')).every(item => window.MEOWBERRY_TRINKET_STILLS['../images/trinkets/luna-town/' + item.file] === '../images/trinkets/luna-town/' + item.preview));
    assert(newBlinkieStills, 'new blinkies were not included in the animation switch');
    assert(await toybox.locator('.toybox-luna-card .toybox-luna-hint').count() === 0, 'opening hints are still repeated beneath individual trinkets');
    assert(await toybox.locator('.toybox-luna-collection > .toybox-collection-hint').count() === 8, 'each graphic category needs one opening hint');
    assert(await toybox.locator('.toybox-luna-collection h3').allTextContents().then(labels => labels.every(label => !label.includes('luna town'))), 'category headings still repeat the archive name');
    assert(await toybox.locator('#toybox-animations').getAttribute('aria-checked') === 'true', 'normal visitors do not get animated GIFs by default');
    const heavyAnimationRestored = await toybox.evaluate(() => {
      const item = window.MEOWBERRY_LUNA_GRAPHICS.find(item => item.stillOnly && !item.flashWarning && Object.hasOwn(window.MEOWBERRY_TRINKET_STILLS, '../images/trinkets/luna-town/' + item.file));
      return item && document.querySelector(`[data-luna-id="${item.id}"] img`).src.endsWith(item.file);
    });
    assert(heavyAnimationRestored, 'the former size-based still rule continues to freeze ordinary GIFs');
    const originalState = await toybox.evaluate(() => window.MEOWBERRY_LUNA_GRAPHICS.every(item => !item.flashWarning || document.querySelector(`[data-luna-id="${item.id}"] img`).src.endsWith(item.preview)));
    assert(originalState, 'a flash-warning graphic played without an explicit original-file action');
    const artistItem = await toybox.evaluate(() => window.MEOWBERRY_LUNA_GRAPHICS.find(item => item.author));
    await toybox.locator(`[data-filter="${artistItem.kind}"]`).click();
    await toybox.locator(`[data-luna-id="${artistItem.id}"]`).click();
    assert((await creditsBubble.textContent()).includes(artistItem.author.text), 'explicit original author credit was not preserved');
    assert(await creditsBubble.locator('a[href$="undefined"]').count() === 0, 'unknown credit fields created broken links');
    await toybox.keyboard.press('Escape');
    await toybox.emulateMedia({ reducedMotion: 'reduce' });
    await toybox.waitForFunction(() => window.MEOWBERRY_LUNA_GRAPHICS.every(item => document.querySelector(`[data-luna-id="${item.id}"] img`).src.endsWith(item.preview)));
    await toybox.emulateMedia({ reducedMotion: 'no-preference' });
    await toybox.locator('#toybox-animations').click();
    assert(await toybox.locator('#toybox-animations').getAttribute('aria-checked') === 'false', 'animation switch did not turn off');
    const allStopped = await toybox.evaluate(() => Array.from(document.querySelectorAll('img[data-trinket-original]')).every(image => {
      const still = window.MEOWBERRY_TRINKET_STILLS[image.dataset.trinketOriginal];
      return !still || image.getAttribute('src') === still;
    }));
    assert(allStopped, 'animation switch did not freeze all collections, including older buttons, blinkies, and pixels');
    await toybox.reload({ waitUntil: 'domcontentloaded' });
    assert(await toybox.locator('#toybox-animations').getAttribute('aria-checked') === 'false', 'animation preference was not remembered on reload');
    await toybox.locator('#toybox-animations').click();
    await toybox.emulateMedia({ reducedMotion: 'reduce' });
    assert(await toybox.locator('#toybox-animations').getAttribute('aria-checked') === 'true', 'reduced motion unexpectedly overrode an explicit animation choice');
    const allRestored = await toybox.evaluate(() => Array.from(document.querySelectorAll('img[data-trinket-original]')).every(image => {
      return image.dataset.trinketFlashWarning === 'true' || image.getAttribute('src') === image.dataset.trinketOriginal;
    }));
    assert(allRestored, 'animation switch did not restore ordinary animations');
    await toybox.emulateMedia({ reducedMotion: 'no-preference' });
    await toybox.locator('[data-filter="button"]').click();
    await toybox.locator('#toybox-button-shelf .toybox-collected-button').first().click();
    assert((await creditsBubble.textContent()).includes('88x31db'), 'older button drawer has no individual collection credits');
    await toybox.keyboard.press('Escape');
    await toybox.locator('.toybox-collected-graphic.is-button').first().click();
    assert((await creditsBubble.textContent()).includes('maker') && (await creditsBubble.textContent()).includes('Graphics Collective'), 'older collected graphic lost its maker or collection credit');
    await toybox.keyboard.press('Escape');
    await toybox.locator('[data-filter="pixel"]').click();
    await toybox.locator('button.toybox-sticker-preview').first().click();
    assert((await creditsBubble.textContent()).includes('Pixel Sea'), 'older pixel collection has no individual source credit');
    await toybox.keyboard.press('Escape');
    await toybox.locator('[data-filter="adoption"]').click();
    assert(await toybox.locator('[data-passport-stamp="naranya"]').count() === 1, 'adding credits replaced Naranya\'s passport discovery action');
    await toybox.locator('[data-toybox-kind="adoption"] .asset-credit-trigger').click();
    assert((await creditsBubble.textContent()).includes('Cinni'), 'adopted pixel has no individual source credit');
    await toybox.keyboard.press('Escape');
    await toybox.locator('[data-filter="all"]').click();
    await toybox.locator('[data-luna-kind="stamp"] .toybox-button-preview button').click();
    assert(await toybox.locator('[data-luna-kind="stamp"] .toybox-luna-card:visible').count() === 30, 'open-all stamp control did not reveal the full shelf');
    await toybox.locator('[data-filter="all"]').click();
    assert(
      await toybox.locator('body').evaluate((element) => getComputedStyle(element).cursor.includes('luna-heart.gif')),
      'Luna Town heart cursor did not load',
    );
    assert(
      await toybox.locator('a').first().evaluate((element) => getComputedStyle(element).cursor.includes('luna-cake-slice.gif')),
      'Luna Town cake cursor did not load for links',
    );
    assert(
      await toybox.locator('.toybox-kaomoji').first().evaluate((element) => getComputedStyle(element).cursor.includes('luna-cake-slice.gif')),
      'copyable kaomoji still overrides the Luna Town cake cursor',
    );
    assert(
      await toybox.locator('#toybox-blinkie-shelf .toybox-collected-graphic:visible').count() === 6,
      'default trinkets view did not keep the blinkie preview compact',
    );
    await toybox.locator('[data-filter="blinkie"]').click();
    assert(await toybox.locator('[data-luna-kind="blinkie"] .toybox-luna-card:visible').count() === 384, 'blinkie filter did not reveal every Luna Town blinkie');
    assert(
      await toybox.locator('#toybox-blinkie-shelf .toybox-collected-graphic:visible').count() === 12,
      'blinkie filter did not reveal the full collection',
    );
    await toybox.close();

    const mobileTrinkets = await openCheckedPage(browser, `${baseUrl}/toybox/`, { width: 390, height: 844 });
    await mobileTrinkets.locator('.toybox-kaomoji-credits:visible').first().click();
    assert(await mobileTrinkets.locator('#trinket-credit-bubble').isVisible(), 'phone kaomoji credits require hover');
    await mobileTrinkets.locator('.trinket-credit-close').click();
    await mobileTrinkets.locator('[data-filter="stamp"]').click();
    await mobileTrinkets.locator('[data-luna-kind="stamp"] [data-luna-id]').first().click();
    const creditBounds = await mobileTrinkets.locator('#trinket-credit-bubble').boundingBox();
    assert(creditBounds.x >= 0 && creditBounds.x + creditBounds.width <= 390 && creditBounds.y >= 0 && creditBounds.y + creditBounds.height <= 844, 'phone credit bubble is clipped outside the viewport');
    assert(await mobileTrinkets.locator('#main').evaluate(element => element.scrollWidth <= element.clientWidth), 'new trinket shelves overflow horizontally on phones');
    await mobileTrinkets.close();

    const cursorCredits = await openCheckedPage(browser, `${baseUrl}/system/`, { width: 1100, height: 760 });
    for (const [title, source] of [['pink heart cursor', 'kawaiiweb.tumblr.com'], ['cake-slice cursor', 'engrampixel.tumblr.com']]) {
      await cursorCredits.locator(`[data-credit-title="${title}"]`).click();
      assert((await cursorCredits.locator('#trinket-credit-bubble').textContent()).includes(source), `${title} lost its recorded source`);
      await cursorCredits.keyboard.press('Escape');
    }
    await cursorCredits.close();

    const media = await openCheckedPage(browser, `${baseUrl}/?entered=1`, { width: 1280, height: 900 });
    const representativeMedia = [
      '/images/food/img-6863.webp',
      '/images/stubby/img-6485.webp',
      '/images/games/IMG_1943.webp',
      '/images/music/img-6109.webp',
      '/images/lately/screenshot-2026-05-18-164501.webp',
      '/images/pokemon/shinies/scarlet-shiny-annihilape.webp',
    ];
    const decodedMedia = await media.evaluate(async (urls) => Promise.all(urls.map((url) => new Promise((resolve) => {
      const image = new Image();
      image.onload = () => resolve(image.naturalWidth > 0 && image.naturalHeight > 0);
      image.onerror = () => resolve(false);
      image.src = url;
    }))), representativeMedia);
    assert(decodedMedia.every(Boolean), 'representative optimized media did not decode in Edge');
    await media.close();

    const directFile = await openCheckedPage(
      browser,
      `${pathToFileURL(path.join(ROOT, 'index.html')).href}?entered=1`,
      { width: 1024, height: 768 },
    );
    await directFile.waitForTimeout(150);
    assert(await directFile.locator('#posts-games li').count() > 0, 'direct-file homepage did not load bundled post data');
    const directPostHref = await directFile.locator('#latest-games a[href]').first().evaluate((link) => link.href);
    assert(
      directPostHref.startsWith('file:') && !directPostHref.includes('undefined'),
      'direct-file homepage generated an invalid post link',
    );
    await directFile.locator('#sidebar [data-opens="panel-fidgets"]').click();
    await directFile.locator('#panel-fidgets [data-sprite-launch]').click();
    const compactSprite = directFile.locator('#sprite-note.is-floating');
    const compactStart = await compactSprite.boundingBox();
    const compactGrip = await compactSprite.locator('[data-sprite-grip]').boundingBox();
    await directFile.mouse.move(compactGrip.x + 15, compactGrip.y + 8);
    await directFile.mouse.down();
    await directFile.mouse.move(compactGrip.x + 240, compactGrip.y - 96, { steps: 8 });
    await directFile.mouse.up();
    const compactEnd = await compactSprite.boundingBox();
    assert(compactEnd.x > compactStart.x + 180 && compactEnd.y < compactStart.y - 65
      && Math.abs(compactEnd.width - compactEnd.height) < 1, 'compact direct-file Fidgets sprite did not float and move as a square');
    await compactSprite.locator('[data-sprite-minimize]').click();
    await directFile.locator('[data-taskbar-window="sprite-note"]').getByRole('button', { name: 'restore sprite note' }).click();
    assert(Math.abs((await compactSprite.boundingBox()).x - compactEnd.x) < 1, 'compact Fidgets sprite lost its position after taskbar restore');
    await directFile.close();

    const staticArchive = await browser.newPage({ javaScriptEnabled: false, viewport: { width: 1280, height: 900 } });
    await staticArchive.route(/^https?:\/\//, route => route.abort());
    const archiveHomeUrl = pathToFileURL(path.join(ROOT, 'archive', 'index.html')).href;
    const infoUrl = pathToFileURL(path.join(ROOT, 'info', 'index.html')).href;
    for (const file of ['archive/index.html', 'archive/games/index.html']) {
      await staticArchive.goto(pathToFileURL(path.join(ROOT, file)).href);
      assert(await staticArchive.locator('#sidebar-nav .nav-item.active').evaluate(link => link.href) === archiveHomeUrl,
        `${file}: generated sidebar did not link to the archive landing page without scripts`);
      assert(await staticArchive.locator('#bottom-taskbar .taskbar-app.is-active').evaluate(link => link.href) === archiveHomeUrl,
        `${file}: generated taskbar did not keep the archive active without scripts`);
      await Promise.all([
        staticArchive.waitForURL(infoUrl),
        staticArchive.locator('#sidebar-nav a[href$="info/index.html"]').click(),
      ]);
    }
    await staticArchive.close();

    const directStuffies = await openCheckedPage(browser, pathToFileURL(path.join(ROOT, 'shrines', 'stuffies', 'index.html')).href, { width: 1000, height: 760 });
    assert(await directStuffies.locator('.stuffies-letter p').count() === 3, 'direct-file Stuffies room lost its story');
    assert(await directStuffies.locator('.stuffies-inventory-link a').evaluate((link) => link.href.startsWith('file:') && link.href.endsWith('/shrines/pokemon/index.html#plush-shelf')), 'direct-file Stuffies inventory link leaves the local site');
    await directStuffies.close();

    const directToybox = await openCheckedPage(
      browser,
      pathToFileURL(path.join(ROOT, 'toybox', 'index.html')).href,
      { width: 1280, height: 900 },
    );
    assert(await directToybox.locator('.toybox-kaomoji').count() >= 80, 'direct-file trinkets did not load its kaomoji data');
    assert(await directToybox.locator('.page-last-edited time[datetime]').count() === 1, 'direct-file trinkets did not render its last-edited label');
    await directToybox.close();

    const direct404 = await openCheckedPage(
      browser,
      pathToFileURL(path.join(ROOT, '404.html')).href,
      { width: 1000, height: 760 },
    );
    assert(
      await direct404.locator('.error-avatar img').evaluate((image) => image.complete && image.naturalWidth > 0),
      'direct-file custom 404 image did not load',
    );
    assert(
      await direct404.locator('.error-window').evaluate((element) => getComputedStyle(element).borderRadius !== '0px'),
      'direct-file custom 404 styling did not load',
    );
    assert(
      await direct404.locator('.error-actions a').first().evaluate((link) => link.href.startsWith('file:')),
      'direct-file custom 404 home link did not stay local',
    );
    await direct404.close();

    smokePageCount = await smokePublicPages(browser, baseUrl);
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }

    console.log(`browser check passed: ${smokePageCount} public pages at desktop and mobile widths plus Post Studio authentication, welcome, stateful journeys, themes, changelog drawers, archives, Pokémon, Warframe, League, and Splatoon shrines, draft Sanrio, poll, RSS, passport, responsive reserved-art frames, Favs keepsakes, post chrome, persona layout, optimized media, and direct-file preview.`);
}

run().catch((error) => {
  console.error(`browser check failed: ${error.message}`);
  process.exitCode = 1;
});
