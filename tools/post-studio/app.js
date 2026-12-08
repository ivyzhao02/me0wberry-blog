const form = document.getElementById('post-form');
const categoryEl = document.getElementById('category');
const dateEl = document.getElementById('date');
const statusEl = document.getElementById('status');
const normalFields = document.getElementById('normal-fields');
const latelyFields = document.getElementById('lately-fields');
const imageHelp = document.getElementById('image-help');
const existingImageHelp = document.getElementById('existing-image-help');
const imageList = document.getElementById('image-list');
const imageInput = document.getElementById('images');
const imageUrlEl = document.getElementById('imageUrl');
const existingImagesEl = document.getElementById('existingImages');
const optimizeImagesEl = document.getElementById('optimize-images');
const MAX_IMAGE_DIMENSION = 1920;
const WEBP_QUALITY = 0.84;
const TOKEN_STORAGE_KEY = 'me0wberry_post_studio_token';

function loadStudioToken() {
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  const hasNewToken = fragment.has('token');
  let token = hasNewToken ? fragment.get('token') : '';

  try {
    if (hasNewToken) sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
    else token = sessionStorage.getItem(TOKEN_STORAGE_KEY) || '';
  } catch (error) {
    // The current private link still works when browser storage is unavailable.
  }

  if (hasNewToken) {
    fragment.delete('token');
    const remainingFragment = fragment.toString();
    history.replaceState(null, '', `${window.location.pathname}${window.location.search}${remainingFragment ? `#${remainingFragment}` : ''}`);
  }

  return token;
}

let studioToken = loadStudioToken();
let isSubmitting = false;

function defaultDateLabel() {
  const now = new Date();
  const months = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  return `${months[now.getMonth()]} ${now.getFullYear()}`;
}

function setStatus(message, kind = '') {
  statusEl.textContent = message;
  statusEl.className = `studio-status${kind ? ` is-${kind}` : ''}`;
}

function updateCategoryFields() {
  const category = categoryEl.value;
  const isLately = category === 'lately';

  normalFields.hidden = isLately;
  latelyFields.hidden = !isLately;
  existingImageHelp.textContent = `use files already in images/${category}/ , one filename per line - these will appear before any new uploads`;
  imageHelp.textContent = `selected files will be copied into images/${category}/ without overwriting existing ones , and you can mix them with existing filenames in one gallery`;
}

function updateImageList() {
  imageList.innerHTML = '';
  Array.from(imageInput.files).forEach((file) => {
    const item = document.createElement('li');
    const isHeic = /\.(?:heic|heif)$/i.test(file.name) || /image\/hei[cf]/i.test(file.type);
    const willOptimize = optimizeImagesEl.checked && /image\/(?:jpeg|png|webp)/i.test(file.type);
    const conversionNote = isHeic ? ' → converted webp' : (willOptimize ? ' → optimized webp' : '');
    item.textContent = `${file.name}${conversionNote}`;
    imageList.appendChild(item);
  });
}

function clearPostImages() {
  imageInput.value = '';
  imageUrlEl.value = '';
  existingImagesEl.value = '';
  updateImageList();
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

async function optimizeImage(file) {
  if (!optimizeImagesEl.checked || !/image\/(?:jpeg|png|webp)/i.test(file.type)) return file;

  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);

    const blob = await canvasToBlob(canvas, 'image/webp', WEBP_QUALITY);
    if (!blob || blob.size >= file.size) return file;

    const baseName = file.name.replace(/\.[^.]+$/, '') || 'image';
    return new File([blob], `${baseName}.webp`, {
      type: 'image/webp',
      lastModified: file.lastModified,
    });
  } catch (error) {
    return file;
  } finally {
    if (bitmap) bitmap.close();
  }
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, data: reader.result });
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

async function buildPayload(formData) {
  const selectedFiles = Array.from(imageInput.files);
  if (selectedFiles.length && optimizeImagesEl.checked) setStatus('optimizing images...');
  const preparedFiles = await Promise.all(selectedFiles.map(optimizeImage));
  const files = await Promise.all(preparedFiles.map(readFileAsDataUrl));
  return {
    category: formData.get('category'),
    title: formData.get('title'),
    date: formData.get('date'),
    content: formData.get('content'),
    imageUrl: formData.get('imageUrl'),
    existingImages: formData.get('existingImages'),
    whereAt: formData.get('whereAt'),
    intoText: formData.get('intoText'),
    note: formData.get('note'),
    spriteNote: formData.has('spriteNote'),
    images: files,
  };
}

dateEl.value = defaultDateLabel();
updateCategoryFields();
if (!studioToken) setStatus('Open the private link printed when Post Studio started to unlock this editor.', 'error');

window.addEventListener('hashchange', () => {
  if (!new URLSearchParams(window.location.hash.slice(1)).has('token')) return;
  studioToken = loadStudioToken();
  if (studioToken) setStatus('');
  else setStatus('Open the private link printed when Post Studio started to unlock this editor.', 'error');
});

categoryEl.addEventListener('change', () => {
  const hadImages = imageInput.files.length || imageUrlEl.value || existingImagesEl.value;
  clearPostImages();
  updateCategoryFields();
  if (hadImages) setStatus('category changed : image selections cleared . written draft kept .');
});
imageInput.addEventListener('change', updateImageList);
optimizeImagesEl.addEventListener('change', updateImageList);

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (isSubmitting) return;
  if (!studioToken) {
    setStatus('Open the private link printed when Post Studio started to unlock this editor.', 'error');
    return;
  }
  // Freeze the destination and draft before asynchronous image processing starts.
  const formData = new FormData(form);
  const controls = Array.from(form.elements);
  isSubmitting = true;
  form.setAttribute('aria-busy', 'true');
  controls.forEach((control) => { control.disabled = true; });
  setStatus('generating post...');

  try {
    const res = await fetch('/api/create-post', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Post-Studio-Token': studioToken,
      },
      body: JSON.stringify(await buildPayload(formData)),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not create post.');

    clearPostImages();
    const images = data.images.length ? `\nImages:\n${data.images.join('\n')}` : '';
    setStatus(`Post created:\n${data.post}\n\nIndex updated:\n${data.index}${images}`, 'success');
  } catch (err) {
    setStatus(err.message, 'error');
  } finally {
    controls.forEach((control) => { control.disabled = false; });
    form.removeAttribute('aria-busy');
    isSubmitting = false;
  }
});
