// CSRF token helper function
function getCSRFToken() {
  const tokenInput = document.querySelector('input[name="csrf_token"]');
  if (tokenInput) {
    return tokenInput.value;
  }
  // Fallback: get from meta tag if exists
  const tokenMeta = document.querySelector('meta[name="csrf-token"]');
  if (tokenMeta) {
    return tokenMeta.content;
  }
  return '';
}

// Generate a random 16-character passphrase for E2EE guest uploads
function _generatePassphrase() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*';
  let result = '';
  const maxUnbiased = Math.floor(256 / chars.length) * chars.length;
  while (result.length < 16) {
    const randomValues = crypto.getRandomValues(new Uint8Array(16));
    for (let i = 0; i < randomValues.length && result.length < 16; i++) {
      if (randomValues[i] >= maxUnbiased) continue;
      result += chars.charAt(randomValues[i] % chars.length);
    }
  }
  return result;
}

// In-memory (never persisted) store for client-generated thumbnails of E2E
// files. A thumbnail rendered from plaintext must not go to sessionStorage:
// unlike TempKeychain it would not be wrapped by the client-only AES key,
// so a readable preview of E2E content would live outside the encryption
// boundary. manage-modal.js reads this same Map. The server-side ENCRYPTED
// thumbnail still covers the after-reload case.
function _getMemThumbStore() {
  if (!window.__onegyMemThumbs) window.__onegyMemThumbs = new Map();
  return window.__onegyMemThumbs;
}

// TempKeychain previously returned silently when the onegy_manager cookie was
// missing (AUDIT FIX F5 switched its key to a client-only secret, so the
// cookie is no longer required), but a write can still fail on storage quota
// errors — and this passphrase is the ONLY thing that can decrypt the upload,
// so a resolving store() proves nothing on its own. Read the value back and
// verify it landed before treating the passphrase as persisted.
async function _storePassphraseVerified(fileId, passphrase) {
  if (typeof TempKeychain === 'undefined' || !fileId || !passphrase) return false;
  try {
    if (!(await TempKeychain.store(fileId, passphrase))) return false;
    const readBack = await TempKeychain.get(fileId);
    return readBack === passphrase;
  } catch (e) {
    return false;
  }
}

// Blocking hand-off when the keychain could not save the link. Do not rely
// on later recovery of the sealed session: this panel has no backdrop, no
// escape key and no close button — the user must copy the link or explicitly
// acknowledge. A beforeunload guard catches an accidental navigation.
function _showUnsavedShareLinkPanel(shareUrl, alreadyCopied) {
  return new Promise((resolve) => {
    const dropZone = document.getElementById('dropZone');
    if (!dropZone) { resolve(); return; }

    const guardUnload = (e) => { e.preventDefault(); e.returnValue = ''; return ''; };
    window.addEventListener('beforeunload', guardUnload);

    dropZone.classList.add('uploading');
    // Release the locked progress-card height so the warning can size itself
    dropZone.style.height = '';
    dropZone.innerHTML = `
      <div class="upload-progress-card upload-card-warn">
        <div class="upload-card-header">
          <span class="upload-card-icon" aria-hidden="true">${_CARD_ICONS.warn}</span>
          <div class="upload-card-heading">
            <span class="upload-card-title">Save this link now</span>
            <span class="upload-card-sub">It could not be stored in this browser</span>
          </div>
        </div>
        <div class="upload-card-body">
          <p class="upload-card-note">The manage panel could not save the decryption secret. Keep a copy of this link to make sure you can open the file.</p>
          <input type="text" id="unsavedShareLink" class="form-input upload-card-link" readonly aria-label="Share link">
          <div class="upload-card-actions">
            <button type="button" id="unsavedShareCopy" class="rd-btn rd-btn-primary">Copy link</button>
            <button type="button" id="unsavedShareAck" class="rd-btn rd-btn-ghost">I have saved it</button>
          </div>
        </div>
      </div>
    `;

    const linkInput = document.getElementById('unsavedShareLink');
    const copyBtn = document.getElementById('unsavedShareCopy');
    const ackBtn = document.getElementById('unsavedShareAck');
    // Assign via property so the URL is never parsed as markup
    if (linkInput) linkInput.value = shareUrl;

    let acknowledged = alreadyCopied === true;
    // Guard against a stray click landing on the acknowledge button: it only
    // becomes usable once the link has been copied, or after a short delay.
    if (ackBtn) {
      ackBtn.disabled = !acknowledged;
      if (!acknowledged) {
        setTimeout(() => { if (ackBtn) ackBtn.disabled = false; }, 3000);
      }
    }

    if (copyBtn) {
      copyBtn.addEventListener('click', async () => {
        let ok = false;
        try {
          await navigator.clipboard.writeText(shareUrl);
          ok = true;
        } catch (e) {
          if (linkInput) {
            linkInput.select();
            try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
          }
        }
        if (ok) {
          copyBtn.textContent = 'Copied';
          acknowledged = true;
          if (ackBtn) ackBtn.disabled = false;
          showToast('Share link copied. Store it somewhere safe', 'success');
        } else {
          if (linkInput) linkInput.select();
          showToast('Copy failed. Select the link and copy it manually', 'error');
          if (ackBtn) ackBtn.disabled = false;
        }
      });
    }

    if (ackBtn) {
      ackBtn.addEventListener('click', () => {
        window.removeEventListener('beforeunload', guardUnload);
        resolve();
      });
    } else {
      window.removeEventListener('beforeunload', guardUnload);
      resolve();
    }
  });
}

const _CARD_ICONS = {
  up: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m6 11 6-6 6 6"/></svg>',
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>',
  box: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8"/><path d="M1 3h22v5H1z"/><path d="M10 12h4"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>'
};

// Progress card that replaces the drop zone while files are prepared and sent.
// `title` is trusted markup-free text; the file label goes in via textContent.
function _progressCardHTML(icon, title, status, cancellable) {
  return `
    <div class="upload-progress-card">
      <div class="upload-card-header">
        <span class="upload-card-icon" aria-hidden="true">${_CARD_ICONS[icon]}</span>
        <div class="upload-card-heading">
          <span class="upload-card-title">${title}</span>
          <span class="upload-card-sub" id="progressSub"></span>
        </div>
        ${cancellable ? '<button type="button" id="progressCancel" class="upload-card-close" title="Cancel upload" aria-label="Cancel upload"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button>' : ''}
      </div>
      <div class="upload-card-body">
        <div class="upload-card-bar"><div class="upload-card-fill" id="progressFill"></div></div>
        <div class="upload-card-stats" role="status" aria-live="polite">
          <div class="upload-card-stat"><span class="upload-card-stat-label">Status</span><span class="upload-card-stat-value" id="progressStatus">${status}</span></div>
          <div class="upload-card-stat"><span class="upload-card-stat-label">Progress</span><span class="upload-card-stat-value" id="progressPercent">0%</span></div>
          <div class="upload-card-stat"><span class="upload-card-stat-label" id="progressSpeedLabel">Speed</span><span class="upload-card-stat-value" id="progressSpeed">–</span></div>
        </div>
        <div class="upload-card-filename" id="progressEta"></div>
      </div>
    </div>`;
}

function formatBytes(bytes) {
  for (let unit of ['B', 'KB', 'MB', 'GB']) {
    if (bytes < 1024) {
      return Math.round(bytes * 100) / 100 + ' ' + unit;
    }
    bytes /= 1024;
    if (Math.floor(bytes) === 0 || !isFinite(bytes)) {
      return '0 B';
    }
  }
  return bytes.toFixed(2) + ' TB';
}

async function traverseDirectory(directory, files, path = '') {
  const dirReader = directory.createReader();
  // readEntries() returns results in batches (~100 entries at a time)
  // Must call repeatedly until it returns an empty array
  let entries;
  do {
    entries = await new Promise((resolve, reject) => dirReader.readEntries(resolve, reject));
    for (let entry of entries) {
      if (entry.isDirectory) {
        await traverseDirectory(entry, files, path + directory.name + '/');
      } else {
        const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
        // Store the full path in the file object
        const fullPath = path + directory.name + '/' + file.name;
        Object.defineProperty(file, 'fullPath', {
          value: fullPath,
          writable: false
        });
        files.push(file);
      }
    }
  } while (entries.length > 0);
}

// The files of a drop, from its entries (FileSystemEntry or File) taken
// synchronously in the drop handler. Also called by the landing page's stub
// for a drop that came before this script (_uploader.html).
async function filesFromDropEntries(entries) {
  const files = [];
  for (const entry of entries) {
    if (!entry) continue;
    if (entry instanceof File) {
      files.push(entry);
    } else if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      Object.defineProperty(file, 'fullPath', {
        value: file.name,
        writable: false
      });
      files.push(file);
    } else if (entry.isDirectory) {
      await traverseDirectory(entry, files, '');
    }
  }
  return files;
}

// Initialize drop zone upload handlers. Called on page load and also from SPA
// navigation to /share (since script.js is loaded once and skipped on re-nav,
// the drop zone element is new but has no handlers attached).
window.initShareUpload = function() {
  const dropZone = document.getElementById('dropZone');
  if (!dropZone) return;

  // Prevent double-init: mark the element after first setup
  if (dropZone._uploadInitialized) return;
  dropZone._uploadInitialized = true;
  syncUploaderEncryption();

  // On the landing page the stub in _uploader.html made it, with its own change handler.
  let fileInput = document.getElementById('fileInput');
  if (!fileInput) {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.id = 'fileInput';
    input.style.display = 'none';
    document.body.appendChild(input);
    fileInput = input;

    fileInput.addEventListener('change', (e) => {
      const files = Array.from(e.target.files);
      uploadFiles(files);
    });
  }

  // Always bind click on the (possibly new) drop zone to trigger the file dialog
  // But NOT when clicking on toggles (checkboxes/sliders/labels), and never while
  // an upload is in flight (its card's buttons and link input live in here too)
  dropZone.addEventListener('click', (e) => {
    if (e.target.closest('.drop-zone-toggles, .upload-progress-card')) return;
    if (_uploadInFlight || dropZone.classList.contains('uploading')) return;
    fileInput.value = '';
    fileInput.click();
  });

  function preventDefaults(e) {
    e.preventDefault();
    e.stopPropagation();
  }

  function highlight() {
    dropZone.classList.add('dragover');
  }

  function unhighlight() {
    dropZone.classList.remove('dragover');
  }

  ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(type => {
    dropZone.addEventListener(type, preventDefaults, false);
  });

  ['dragenter', 'dragover'].forEach(type => {
    dropZone.addEventListener(type, highlight, false);
  });

  ['dragleave', 'drop'].forEach(type => {
    dropZone.addEventListener(type, unhighlight, false);
  });

  dropZone.addEventListener('drop', async (e) => {
    if (_uploadInFlight || dropZone.classList.contains('uploading')) return;
    const items = e.dataTransfer.items;
    // The DataTransferItemList is emptied once this handler first awaits, so
    // take every entry synchronously before reading any of them.
    const entries = items && items.length > 0
      ? Array.from(items, item => (item.webkitGetAsEntry && item.webkitGetAsEntry()) || item.getAsFile())
      : Array.from(e.dataTransfer.files);
    uploadFiles(await filesFromDropEntries(entries));
  });

  _renderPendingUploads();
};

// Auto-initialize on page load (non-SPA path)
initShareUpload();

// Set for the whole of an upload, including the awaits before the progress
// card exists, so a second drop/pick cannot start a parallel upload.
let _uploadInFlight = false;

// Only small standard uploads use POST /upload. Encrypted quick shares always
// need the session's sealed recovery record before sending any file data.
const ONE_REQUEST_MAX = 64 * 1024 * 1024;
// Selections above ZIP_MAX are split: files above ZIP_FILE_MAX are sent as they
// are, each with its own link, and the rest in ZIPs of up to ZIP_MAX.
const ZIP_MAX = 1024 * 1024 * 1024;
const ZIP_FILE_MAX = 256 * 1024 * 1024;
const ZIP_MAX_FILES = 0xFFFF;

// resume: an interrupted upload (OneGyUpload.pending) these files belong to.
async function uploadFiles(files, resume) {
  if (_uploadInFlight) return;
  _uploadInFlight = true;
  try {
    return await _uploadFiles(files, resume);
  } finally {
    _uploadInFlight = false;
  }
}

async function _uploadFiles(files, resume) {
  if (files.length === 0) {
    showToast('No files to upload', 'error');
    return;
  }

  const dropZone = document.getElementById('dropZone');
  if (!dropZone) return;
  // Capture toggle states before replacing HTML so we can restore them
  const _shortChecked = document.getElementById('shortToggle')?.checked ?? false;
  const _e2eChecked = document.getElementById('e2eToggle')?.checked ?? true;

  let resumeItem = null;
  if (resume) {
    const found = await _findResumeItem(files, resume);
    if (found.is === 'other') {
      showToast(`This is not what "${resume.name}" was uploading`, 'error');
      return;
    }
    if (found.is === 'changed') {
      if (!OneGyUpload.mine(resume)) {
        showToast('It changed, so it cannot be continued. Drop it above to upload it as new', 'error');
        return;
      }
      try { await OneGyUpload.discard(resume); } catch (err) { showToast(String(err.message), 'error'); return; }
      showToast('The selection changed, so it is uploaded from the start', 'info');
      _renderPendingUploads();
      resume = null;
    } else {
      resumeItem = found.item;
    }
    files = found.item.files;
  }

  // The current limits; without an answer the server still checks every upload.
  let limits = null;
  try { limits = await OneGyUpload.limits(); } catch (e) { /* see above */ }
  const maxGb = typeof MAX_GB !== 'undefined' ? MAX_GB : 1.0;
  const maxBytes = limits ? limits.max_bytes : maxGb * 1024 * 1024 * 1024;

  // Check file sizes before upload
  const totalSize = _checkUploadSizes(files, maxBytes);
  if (totalSize < 0) return;
  const isE2E = resume ? resume.mode === 'e2ee' : _e2eChecked;
  const ui = _uploadDropZoneUI(dropZone, files, totalSize, _shortChecked, _e2eChecked, isE2E);

  // Lock the drop zone height so the progress card matches the idle panel exactly
  const dropZoneHeight = dropZone.offsetHeight;
  dropZone.style.height = dropZoneHeight + 'px';

  // Warn user if uploading without E2E encryption. Only an accepted warning
  // sends allow_unencrypted; logged-in uploads are refused without it.
  let unencryptedConfirmed = false;
  if (!isE2E && !resume && typeof showConfirm === 'function') {
    if (!(await _confirmUnencryptedUpload(files))) {
      dropZone.style.height = '';
      return;
    }
    unencryptedConfirmed = true;
  }

  const items = resume ? [resumeItem] : _planUpload(files);

  // An account's file above the backup limit exists on this server only.
  // (0: none is backed up, without an account or with backup turned off; the
  // uploader already asks to keep a copy.)
  const backupMax = limits && limits.signed_in ? limits.remote_backup_max_bytes : 0;
  if (!resume && backupMax > 0 && typeof showConfirm === 'function' &&
      items.some(item => _sizeOf(item.files) > backupMax)) {
    if (!(await showConfirm(items.length === 1 ? items[0].name : `${items.length} uploads`, OneGyUpload.localOnlyNote(backupMax), 'Upload anyway', _CARD_ICONS.warn, 'confirm-warn'))) {
      dropZone.style.height = '';
      return;
    }
  }

  const oneRequest = limits ? Math.min(ONE_REQUEST_MAX, limits.oneshot_max_bytes - 1024 * 1024) : ONE_REQUEST_MAX;
  if (isE2E || resume || items.length > 1 || totalSize > oneRequest) {
    await _uploadInParts(items, { ui, dropZone, isE2E, resume, shortUrl: _shortChecked });
    return;
  }

  // Quota and disk space, before any work (advisory: the upload decides).
  const refusal = await _preflightRefusal(totalSize, isE2E);
  if (refusal) {
    showToast(refusal, 'error');
    dropZone.style.height = '';
    return;
  }

  const payload = items[0].zip ? await _zipPlainUpload(files, ui) : files;
  if (!payload) return;
  await _uploadWithRetries(payload, {
    ui,
    dropZone,
    files,
    unencryptedConfirmed,
    // Collect form settings once (before innerHTML replacement)
    form: _collectUploadFormSettings(_shortChecked)
  });
}

// The idle markup comes from _uploader.html; snapshot it (checked is a
// property, not markup, so the toggles are re-applied on restore).
function _uploadDropZoneUI(dropZone, files, totalSize, shortChecked, e2eChecked, isE2E) {
  const idleHTML = dropZone.innerHTML;
  return {
    restore() {
      dropZone.classList.remove('uploading');
      dropZone.innerHTML = idleHTML;
      dropZone.style.height = '';
      const shortToggle = document.getElementById('shortToggle');
      const e2eToggle = document.getElementById('e2eToggle');
      if (shortToggle) shortToggle.checked = shortChecked;
      if (e2eToggle) e2eToggle.checked = e2eChecked;
      syncUploaderEncryption();
    },
    showCard(icon, title, status, cancellable) {
      dropZone.classList.add('uploading');
      dropZone.innerHTML = _progressCardHTML(icon, title, status, cancellable);
      syncUploaderEncryption(isE2E); // A resumed upload can differ from the idle switch.
      document.getElementById('progressSub').textContent = files.length === 1
        ? `${files[0].name} · ${formatBytes(files[0].size)}`
        : `${files.length} files · ${formatBytes(totalSize)}`;
    }
  };
}

// Total size of the selection, or -1 (after a toast) when one file is too big.
function _checkUploadSizes(files, maxBytes) {
  let totalSize = 0;
  for (let file of files) {
    if (file.size > maxBytes) {
      showToast(`File "${file.name}" (${formatBytes(file.size)}) exceeds maximum size of ${formatBytes(maxBytes)}`, 'error');
      return -1;
    }
    totalSize += file.size;
  }
  return totalSize;
}

function _sizeOf(files) {
  return files.reduce((sum, file) => sum + file.size, 0);
}

// The same selection always gives the same ZIP, so its upload can be resumed.
function _byPath(files) {
  const path = (f) => f.fullPath || f.name;
  return files.slice().sort((a, b) => (path(a) < path(b) ? -1 : path(a) > path(b) ? 1 : 0));
}

// The part of a selection an interrupted upload was sending: { is, item }, see
// OneGyUpload.compare. A split selection selected again as a whole has its ZIP
// among the groups of the same plan.
async function _findResumeItem(files, entry) {
  const items = entry.kind === 'file'
    ? files.map(file => ({ files: [file], zip: false, name: file.name }))
    : [{ files: _byPath(files), zip: true, name: entry.name }, ..._planUpload(files).filter(item => item.zip)];
  let changed = null;
  for (const item of items) {
    const is = OneGyUpload.compare(entry, await _selectionId(item));
    if (is === 'same') return { is, item };
    if (is === 'changed' && !changed) changed = { is, item };
  }
  return changed || { is: 'other', item: null };
}

// The uploads a selection becomes: { files, zip, name } each.
function _planUpload(files) {
  if (files.length === 1 && !_hasFolderStructure(files)) return [{ files, zip: false, name: files[0].name }];
  const zipOf = (group) => ({ files: group, zip: true, name: _zipUploadName(group, _hasFolderStructure(group)) });
  if (_sizeOf(files) <= ZIP_MAX && files.length <= ZIP_MAX_FILES) return [zipOf(_byPath(files))];
  const items = [];
  const groups = [];
  let room = 0;
  for (const file of _byPath(files)) {
    if (file.size > ZIP_FILE_MAX) { items.push({ files: [file], zip: false, name: file.name }); continue; }
    if (!groups.length || file.size > room || groups[groups.length - 1].length >= ZIP_MAX_FILES) { groups.push([]); room = ZIP_MAX; }
    groups[groups.length - 1].push(file);
    room -= file.size;
  }
  groups.forEach((group, i) => {
    const item = zipOf(group);
    if (groups.length > 1) item.name = item.name.replace(/\.zip$/, ` (${i + 1}).zip`);
    items.push(item);
  });
  return items;
}

// The server's reason to refuse an upload of this size, or null.
async function _preflightRefusal(size, isE2E) {
  try {
    const { preflight } = await OneGyUpload.limits(size, isE2E ? 'e2ee' : 'standard');
    return preflight && !preflight.ok ? (preflight.error || 'This upload does not fit') : null;
  } catch (e) {
    return null;
  }
}

function _confirmUnencryptedUpload(files) {
  const unlockIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.9-1"/></svg>';
  const fileLabel = files.length === 1 ? 'file' : 'files';
  return showConfirm(
    'No end-to-end encryption',
    `Your ${fileLabel} will be encrypted on the server only. ONE.GY can read the contents.`,
    'Upload anyway',
    unlockIcon,
    'confirm-no-e2e'
  );
}

// Check if any file has folder structure (fullPath property)
function _hasFolderStructure(files) {
  return files.some(file => file.fullPath && file.fullPath !== file.name);
}

// Use original folder name if this was a folder upload, otherwise generic name
function _zipUploadName(files, hasFolderStructure) {
  let zipName = `files_${files.length}.zip`;
  if (hasFolderStructure) {
    const firstPath = files.find(f => f.fullPath && f.fullPath.includes('/'));
    if (firstPath) {
      const folderName = firstPath.fullPath.split('/')[0];
      if (folderName) zipName = folderName + '.zip';
    }
  }
  return zipName;
}

// Zip a non-E2E multi-file/folder selection. Returns [zip File] or null.
async function _zipPlainUpload(files, ui) {
  ui.showCard('box', `Preparing ${files.length} ${files.length === 1 ? 'file' : 'files'}`, 'Zipping…', false);

  try {
    // Create zip with folder structure preserved
    const zipBlob = await createZip(files);
    const zipName = _zipUploadName(files, _hasFolderStructure(files));
    return [new File([zipBlob], zipName, { type: 'application/zip' })];
  } catch (error) {
    showToast('Failed to prepare files: ' + error.message, 'error');
    ui.restore();
    return null;
  }
}

async function _pendingUploadThumbnail(files, isE2E) {
  const thumb = { blob: null, dataUrl: null };
  if (isE2E && files.length === 1 && typeof OneGyCrypto !== 'undefined') {
    try {
      const thumbBlob = await OneGyCrypto.generateThumbnail(files[0]);
      if (thumbBlob) {
        thumb.blob = thumbBlob;
        thumb.dataUrl = await new Promise((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => resolve(null);
          reader.readAsDataURL(thumbBlob);
        });
      }
    } catch (e) {
      // Thumbnail generation is non-critical
    }
  }
  return thumb;
}

function _collectUploadFormSettings(shortChecked) {
  return {
    expires: document.getElementById('expires')?.value,
    maxDownloads: document.getElementById('maxDownloads')?.value,
    password: document.getElementById('password')?.value,
    isPublic: document.getElementById('isPublic')?.checked,
    // #shortToggle lives in the drop zone, which preparation has already
    // replaced by now; use the state captured before that rebuild.
    isShortUrl: shortChecked,
    csrfToken: getCSRFToken()
  };
}

// Build formData (needed for retries — FormData can't be reused after send)
function _buildUploadFormData(payload, fileId, opts) {
  const fd = new FormData();
  for (let file of payload) {
    fd.append('files', file);
  }
  fd.append('file_id', fileId);
  fd.append('upload_id', fileId);
  // Be explicit: this widget is the temp/quick-share uploader, so it always
  // wants an expiring public link. The server no longer defaults is_temp to
  // true for an authenticated user (an omitted flag used to give logged-in
  // users a public file that self-destructed in 24h), so the intent has to
  // be stated here rather than inferred.
  fd.append('is_temp', 'true');
  if (opts.unencryptedConfirmed) fd.append('allow_unencrypted', 'true');
  const s = opts.form;
  if (s.csrfToken) fd.append('csrf_token', s.csrfToken);
  if (s.expires) fd.append('expires', s.expires);
  if (s.maxDownloads) fd.append('max_downloads', s.maxDownloads);
  if (s.password) fd.append('password', s.password);
  if (s.isPublic) fd.append('is_public', 'true');
  if (s.isShortUrl) fd.append('short_url', 'true');
  return fd;
}

async function _uploadWithRetries(payload, opts) {
  const MAX_RETRIES = 3;
  const totalUploadSize = payload.reduce((sum, file) => sum + file.size, 0);

  // bodyFullySent: true once the request body has been fully sent — from that
  // moment the server is in its finalizing/saving phase and may already have
  // committed the file. Keep this true across retries to avoid orphaning it.
  const uploadToken = OneGyCrypto.toBase64(OneGyCrypto.randomBytes(32)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const state = { cancelled: false, activeXhr: null, bodyFullySent: false, uploadToken };

  opts.ui.showCard('up', `Uploading ${opts.files.length} ${opts.files.length === 1 ? 'file' : 'files'}`, 'Uploading…', true);
  _wireUploadCancel(state);

  const uploadFileId = OneGyCrypto.randomUUID(); // AUDIT FIX F6: CSPRNG, see crypto.js

  // Retry loop
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    if (state.cancelled) {
      opts.ui.restore();
      return;
    }

    if (attempt > 1) {
      await _waitBeforeUploadRetry(attempt, MAX_RETRIES);
      if (state.cancelled) { opts.ui.restore(); return; }
      _resetUploadProgress();
    }

    const formData = _buildUploadFormData(payload, uploadFileId, opts);

    try {
      const result = await _sendUploadXhr(formData, uploadFileId, totalUploadSize, state);
      // Success — handle response and exit
      await _onUploadSuccess(result, opts);
      return;

    } catch (err) {
      if (err.cancelled || state.cancelled) {
        opts.ui.restore();
        return;
      }

      // Don't retry client errors (4xx)
      const isRetryable = err.retryable || (err.statusCode && err.statusCode >= 500);
      if (!isRetryable || attempt === MAX_RETRIES) {
        // Final failure
        _reportUploadFailure(err);
        opts.ui.restore();
        return;
      }

      console.log(`[UPLOAD RETRY] Attempt ${attempt} failed: ${err.message}. Retrying...`);
    }
  }
}

// Wire up cancel button
function _wireUploadCancel(state) {
  document.getElementById('progressCancel').addEventListener('click', () => {
    // Refuse to abort once the body is fully sent: the server is already
    // finalizing and may have committed the file.
    if (state.bodyFullySent) {
      showToast('Upload already sent. The server is saving it and it can no longer be cancelled', 'error');
      return;
    }
    state.cancelled = true;
    if (state.activeXhr) state.activeXhr.abort();
  });
}

async function _waitBeforeUploadRetry(attempt, maxRetries) {
  const delay = Math.pow(2, attempt) * 1000;
  document.getElementById('progressStatus').textContent = `Retrying (${attempt}/${maxRetries})…`;
  document.getElementById('progressSpeed').textContent = `Wait ${delay / 1000}s`;
  const speedLabel = document.getElementById('progressSpeedLabel');
  if (speedLabel) speedLabel.textContent = 'Speed';
  await new Promise(r => setTimeout(r, delay));
}

function _resetUploadProgress() {
  document.getElementById('progressStatus').textContent = 'Uploading…';
  document.getElementById('progressFill').style.width = '0%';
  document.getElementById('progressPercent').textContent = '0%';
  document.getElementById('progressSpeed').textContent = '–';
  document.getElementById('progressEta').textContent = '';
}

function _reportUploadFailure(err) {
  showToast(err.message, 'error');
}

// One POST /upload attempt. Resolves { success, response } or rejects with an
// Error flagged retryable / cancelled / statusCode.
function _sendUploadXhr(formData, uploadFileId, totalUploadSize, state) {
  const baseTimeout = 600000; // 10 minutes base
  const transferTimeout = Math.ceil(totalUploadSize / (1024 * 1024)) * 1000;
  const processingTimeout = Math.ceil(totalUploadSize / (1024 * 1024)) * 500;

  const prog = { startTime: performance.now(), uploadFinished: false, pollInterval: null, lastDisplayedPercent: 0 };

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    state.activeXhr = xhr;
    xhr.open('POST', '/upload');
    // Header copy of upload_id: lets the server return an already-committed
    // upload on retry before the body is checked against remaining quota.
    xhr.setRequestHeader('X-Upload-Id', uploadFileId);
    xhr.setRequestHeader('X-Upload-Token', state.uploadToken);
    xhr.timeout = Math.max(baseTimeout, transferTimeout + processingTimeout);

    xhr.upload.addEventListener('progress', function(e) {
      _onUploadBodyProgress(e, prog, state, uploadFileId);
    });

    // Settle exactly once. A throw inside an xhr event handler happens
    // OUTSIDE the executor's synchronous scope, so without this the promise
    // could hang forever and the retry loop would never advance.
    let settled = false;
    function _settle(fn, arg) {
      if (settled) return;
      settled = true;
      _stopUploadProgressPolling(prog);
      state.activeXhr = null;
      fn(arg);
    }

    _bindUploadXhrSettlers(xhr, _settle, resolve, reject, () => settled);

    xhr.send(formData);
  });
}

function _bindUploadXhrSettlers(xhr, settle, resolve, reject, isSettled) {
  xhr.onload = function() {
    if (xhr.status >= 200 && xhr.status < 300) {
      let parsed;
      try {
        parsed = JSON.parse(xhr.responseText);
        if (!OneGyUpload.validResult(parsed)) throw new Error('Invalid upload response');
      } catch (parseErr) {
        // A damaged or incomplete response may hide a successful commit.
        // Reuse the same upload ID and token to recover the original link.
        const err = new Error('Server returned an unreadable response; retrying to recover the upload');
        err.retryable = true;
        settle(reject, err);
        return;
      }
      settle(resolve, { success: true, response: parsed });
    } else {
      let errorMessage = 'Upload failed';
      let statusCode = xhr.status;
      try {
        const data = JSON.parse(xhr.responseText);
        errorMessage = data.error || errorMessage;
      } catch {}
      const err = new Error(errorMessage);
      err.statusCode = statusCode;
      settle(reject, err);
    }
  };

  xhr.onerror = function() {
    const err = new Error('Network error during upload');
    err.retryable = true;
    settle(reject, err);
  };

  xhr.ontimeout = function() {
    const timeoutMinutes = Math.round(xhr.timeout / 60000);
    const err = new Error(`Upload timed out after ${timeoutMinutes} minutes`);
    err.retryable = true;
    settle(reject, err);
  };

  xhr.onabort = function() {
    const err = new Error('Upload cancelled');
    err.cancelled = true;
    settle(reject, err);
  };

  // Safety net: loadend always fires after load/error/timeout/abort, so
  // the promise settles even if one of those handlers threw first.
  xhr.addEventListener('loadend', function() {
    if (isSettled()) return;
    const err = new Error('Upload ended without a usable server response');
    err.retryable = true;
    settle(reject, err);
  });
}

function _onUploadBodyProgress(e, prog, state, uploadFileId) {
  if (!e.lengthComputable) return;
  const percent = Math.round((e.loaded / e.total) * 100);
  if (percent >= prog.lastDisplayedPercent) {
    prog.lastDisplayedPercent = percent;
    document.getElementById('progressFill').style.width = percent + '%';
    document.getElementById('progressPercent').textContent = percent + '%';
  }

  const elapsed = (performance.now() - prog.startTime) / 1000;
  if (elapsed > 0) {
    const speed = (e.loaded / (elapsed * 1024 * 1024)).toFixed(1);
    const remaining = e.total - e.loaded;
    const secondsRemaining = (remaining / (e.loaded / elapsed)).toFixed(0);
    const timeStr = secondsRemaining < 60 ? `${secondsRemaining}s` : `${Math.ceil(secondsRemaining / 60)}m`;
    document.getElementById('progressSpeed').textContent = speed + ' MB/s';
    const etaEl = document.getElementById('progressEta');
    if (etaEl) etaEl.textContent = timeStr + ' remaining';
  }

  if (e.loaded === e.total && !prog.uploadFinished) {
    prog.uploadFinished = true;
    // Body is committed to the wire — close the cancel window.
    state.bodyFullySent = true;
    const cancelNowBtn = document.getElementById('progressCancel');
    if (cancelNowBtn) {
      cancelNowBtn.style.opacity = '.45';
      cancelNowBtn.title = 'Already sent. It cannot be cancelled while the server saves it';
      cancelNowBtn.setAttribute('aria-disabled', 'true');
    }
    prog.lastDisplayedPercent = 0;
    document.getElementById('progressStatus').textContent = 'Processing…';
    document.getElementById('progressSpeed').textContent = '–';
    const etaEl = document.getElementById('progressEta');
    if (etaEl) etaEl.textContent = '';
    _startUploadProgressPolling(uploadFileId, prog, state.uploadToken);
  }
}

// The next poll is scheduled once the previous reply is in, so slow replies
// never pile up; pollToken stops a reply that lands after the stop.
function _startUploadProgressPolling(uploadFileId, prog, uploadToken) {
  const token = {};
  prog.pollToken = token;
  const poll = async () => {
    try {
      const resp = await fetch(`/upload/progress/${uploadFileId}`, { headers: { 'X-Upload-Token': uploadToken }, redirect: 'error' });
      if (resp.ok) {
        const data = await resp.json();
        if (prog.pollToken === token) _renderUploadPhase(data, prog);
      }
    } catch (e) {
      // Polling errors are non-critical
    }
    if (prog.pollToken === token) prog.pollInterval = setTimeout(poll, 1000);
  };
  prog.pollInterval = setTimeout(poll, 1000);
}

function _stopUploadProgressPolling(prog) {
  if (prog.pollInterval) {
    clearTimeout(prog.pollInterval);
    prog.pollInterval = null;
    prog.pollToken = null;
    const speedLabel = document.getElementById('progressSpeedLabel');
    if (speedLabel) speedLabel.textContent = 'Speed';
  }
}

function _renderUploadPhase(data, prog) {
  const statusEl = document.getElementById('progressStatus');
  const speedEl = document.getElementById('progressSpeed');
  const speedLabel = document.getElementById('progressSpeedLabel');
  const percentEl = document.getElementById('progressPercent');
  const fillEl = document.getElementById('progressFill');
  const etaEl = document.getElementById('progressEta');
  if (!statusEl) return;

  if (data.phase === 'encrypting') {
    statusEl.textContent = 'Encrypting…';
    if (data.percent >= prog.lastDisplayedPercent) {
      prog.lastDisplayedPercent = data.percent;
      percentEl.textContent = data.percent + '%';
      fillEl.style.width = data.percent + '%';
    }
    if (speedLabel) speedLabel.textContent = 'Speed';
    speedEl.textContent = data.speed ? data.speed + ' MB/s' : '--';
    if (etaEl) etaEl.textContent = '';
  } else if (data.phase === 'zipping') {
    statusEl.textContent = 'Zipping…';
    if (data.percent >= prog.lastDisplayedPercent) {
      prog.lastDisplayedPercent = data.percent;
      percentEl.textContent = data.percent + '%';
      fillEl.style.width = data.percent + '%';
    }
    if (speedLabel) speedLabel.textContent = 'Speed';
    speedEl.textContent = '–';
    if (etaEl) etaEl.textContent = '';
  } else if (data.phase === 'finalizing') {
    statusEl.textContent = 'Saving…';
    percentEl.textContent = '100%';
    fillEl.style.width = '100%';
    if (speedLabel) speedLabel.textContent = 'Speed';
    speedEl.textContent = '–';
    if (etaEl) etaEl.textContent = '';
  } else if (data.phase === 'saving') {
    statusEl.textContent = 'Processing…';
    if (speedLabel) speedLabel.textContent = 'Speed';
    speedEl.textContent = '–';
    if (etaEl) etaEl.textContent = '';
  }
}

function _showUploadComplete(dropZone) {
  document.getElementById('progressStatus').textContent = 'Complete';
  document.getElementById('progressFill').style.width = '100%';
  document.getElementById('progressPercent').textContent = '100%';
  const speedDone = document.getElementById('progressSpeed');
  if (speedDone) speedDone.textContent = 'Done';
  const etaDone = document.getElementById('progressEta');
  if (etaDone) etaDone.textContent = '';
  // Hide cancel button on success
  const cancelBtn = document.getElementById('progressCancel');
  if (cancelBtn) cancelBtn.style.display = 'none';
  const doneCard = dropZone.querySelector('.upload-progress-card');
  if (doneCard) {
    doneCard.classList.add('is-done');
    doneCard.querySelector('.upload-card-icon').innerHTML = _CARD_ICONS.check;
    doneCard.querySelector('.upload-card-title').textContent = 'Uploaded';
  }
}

// ---- Uploads in parts (upload-session.js) ----------------------------------

// What identifies a selection for OneGyUpload.compare: hashes of the members'
// paths, and of their paths, sizes and times.
async function _selectionId(item) {
  if (!item.zip) return { name: item.files[0].name, stamp: String(item.files[0].lastModified), size: item.files[0].size };
  const path = (f) => f.fullPath || f.name;
  const hash = async (list) => OneGyCrypto.toBase64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(list))));
  return {
    name: item.name,
    paths: await hash(item.files.map(path)),
    stamp: await hash(item.files.map(f => [path(f), f.size, f.lastModified]))
  };
}

async function _uploadSource(item) {
  const files = item.files;
  const kind = !item.zip ? 'file' : _hasFolderStructure(files) ? 'folder' : 'files';
  let dataToEncrypt = files[0];
  if (item.zip) dataToEncrypt = await createZip(files);
  return { ...(await _selectionId(item)), kind, blob: dataToEncrypt };
}

function _renderPartsProgress(p) {
  const d = OneGyUpload.describe(p);
  const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
  set('progressStatus', d.status);
  set('progressPercent', d.percent + '%');
  set('progressSpeed', d.speed);
  set('progressEta', d.detail);
  const fill = document.getElementById('progressFill');
  if (fill) fill.style.width = d.percent + '%';
  const cancel = document.getElementById('progressCancel');
  if (cancel) {
    cancel.style.opacity = p.canCancel ? '' : '.45';
    cancel.title = p.canCancel ? 'Cancel upload' : 'Already sent. It cannot be cancelled while the server saves it';
    cancel.setAttribute('aria-disabled', String(!p.canCancel));
  }
}

// Sends the items one after the other. One item ends like any quick share;
// several end on a card with a link for each.
async function _uploadInParts(items, opts) {
  const { ui, dropZone, isE2E } = opts;
  const mode = isE2E ? 'e2ee' : 'standard';
  const finished = [];
  let job = null, cancelled = false;

  for (let n = 0; n < items.length && !cancelled; n++) {
    const item = items[n];
    job = null;
    ui.showCard('up', items.length === 1 ? 'Uploading 1 file' : `Uploading ${n + 1} of ${items.length}`, item.zip ? 'Zipping…' : 'Preparing…', true);
    document.getElementById('progressSub').textContent = `${item.name} · ${formatBytes(_sizeOf(item.files))}`;
    document.getElementById('progressCancel').addEventListener('click', () => {
      if (job && !job.cancel()) {
        showToast('Upload already sent. The server is saving it and it can no longer be cancelled', 'error');
        return;
      }
      cancelled = true;
      const status = document.getElementById('progressStatus');
      if (status) status.textContent = 'Cancelling…';
    });

    try {
      const source = await _uploadSource(item);
      const entry = opts.resume || await OneGyUpload.find({ source, temp: true, mode });
      if (entry) _removePendingRow(entry.id);
      else {
        const refusal = await _preflightRefusal(source.blob.size, isE2E);
        if (refusal) throw new Error(refusal);
      }
      if (cancelled) break;
      const thumb = _pendingUploadThumbnail(item.files, isE2E && !item.zip);
      job = OneGyUpload.start({
        source, entry, mode, temp: true, shortUrl: opts.shortUrl,
        passphrase: isE2E ? _generatePassphrase() : null,
        thumb: thumb.then(t => t.blob),
        onProgress: (p) => { if (!cancelled) _renderPartsProgress(p); }
      });
      const sent = await job.done;
      const thumbDataUrl = (await thumb).dataUrl;

      if (items.length === 1) {
        await _onUploadSuccess({ response: sent.result }, {
          ui, dropZone, thumbDataUrl,
          e2e: sent.passphrase ? { passphrase: sent.passphrase } : null,
          onSaved: job.forget
        });
        _renderPendingUploads();
        return;
      }
      if (thumbDataUrl) _getMemThumbStore().set(sent.result.file_id, thumbDataUrl);
      const saved = !sent.passphrase || await _storePassphraseVerified(sent.result.file_id, sent.passphrase);
      // Unsaved, the record stays: the next visit to this page tries again.
      if (saved) await job.forget();
      finished.push({ name: item.name, url: _shareUrl(sent.result, sent.passphrase), saved });
    } catch (err) {
      if (err.code === 'cancelled') break;
      const hint = err.resumable ? '. WHAT WAS SENT IS KEPT: SELECT THE FILE AGAIN TO CONTINUE' : '';
      if (items.length === 1) showToast(String(err.message) + hint, 'error');
      else finished.push({ name: item.name, error: err.message });
    }
  }

  if (finished.length) _showUploadResults(dropZone, finished);
  else ui.restore();
  _renderPendingUploads();
}

function _showUploadResults(dropZone, finished) {
  const good = finished.filter(f => !f.error).length;
  const unsaved = finished.some(f => f.saved === false);
  dropZone.style.height = '';
  dropZone.innerHTML = `
    <div class="upload-progress-card upload-results ${good === finished.length ? 'is-done' : 'upload-card-warn'}">
      <div class="upload-card-header">
        <span class="upload-card-icon" aria-hidden="true">${good === finished.length ? _CARD_ICONS.check : _CARD_ICONS.warn}</span>
        <div class="upload-card-heading">
          <span class="upload-card-title" role="status">${good} of ${finished.length} uploaded</span>
          <span class="upload-card-sub">Each one has its own link</span>
        </div>
      </div>
      ${unsaved ? '<p class="upload-card-note">This browser could not store every link secret. Copy the links now: a lost link can never be opened again.</p>' : ''}
      <ul class="upload-list"></ul>
      <div class="upload-card-actions"><button type="button" class="rd-btn rd-btn-primary upload-results-done">Done</button></div>
    </div>`;
  const list = dropZone.querySelector('.upload-list');
  finished.forEach((f) => {
    const { row, side } = _uploadListRow(f.name, f.error ? 'Failed: ' + f.error : 'Uploaded');
    if (f.error) row.classList.add('is-bad');
    else {
      const copy = _uploadListButton('Copy link', async () => {
        try {
          await navigator.clipboard.writeText(f.url);
          copy.textContent = 'Copied';
        } catch (e) {
          await _showUnsavedShareLinkPanel(f.url, false);
          _showUploadResults(dropZone, finished);
        }
      });
      side.appendChild(copy);
    }
    list.appendChild(row);
  });
  dropZone.querySelector('.upload-results-done').addEventListener('click', () => window.location.assign('/share'));
}

function _uploadListRow(name, note) {
  const row = document.createElement('li');
  row.className = 'upload-list-row';
  row.innerHTML = '<div class="upload-list-text"><span class="upload-list-name"></span><span class="upload-list-note"></span></div><div class="upload-list-side"></div>';
  row.querySelector('.upload-list-name').textContent = row.title = name;
  row.querySelector('.upload-list-note').textContent = note;
  return { row, side: row.lastChild, note: row.querySelector('.upload-list-note') };
}

function _uploadListButton(label, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'rd-btn rd-btn-ghost rd-btn-sm';
  button.textContent = label;
  button.addEventListener('click', onClick);
  return button;
}

// Uploads interrupted earlier in this browser, below the drop zone. The file
// has to be selected again; one the server has completely is just finished.
async function _renderPendingUploads() {
  const box = document.getElementById('uploadPending');
  if (!box || typeof OneGyUpload === 'undefined') return;
  const entries = await OneGyUpload.pending({ temp: true });
  box.hidden = !entries.length;
  box.innerHTML = '<h3 class="upload-pending-title">Unfinished uploads</h3><ul class="upload-list"></ul>';
  const list = box.querySelector('.upload-list');
  entries.forEach((entry) => {
    const { row, side, note } = _uploadListRow(entry.name, 'The server is saving it…');
    row.dataset.uploadId = entry.id;
    list.appendChild(row);
    if (entry.ready) _finishPendingUpload(entry, note, side);
    else _offerResume(entry, note, side);
  });
}

function _removePendingRow(id) {
  const box = document.getElementById('uploadPending');
  if (!box) return;
  box.querySelectorAll('[data-upload-id]').forEach((row) => { if (row.dataset.uploadId === id) row.remove(); });
  if (!box.querySelector('[data-upload-id]')) box.hidden = true;
}

function _offerResume(entry, note, side) {
  const sent = entry.sent == null ? 'Interrupted' : `${formatBytes(entry.sent)} of ${formatBytes(entry.size)} sent`;
  const what = { file: 'file', files: 'files', folder: 'folder' }[entry.kind];
  note.textContent = `${sent}. Select the same ${what} to continue`;
  side.textContent = '';
  side.appendChild(_uploadListButton('Select ' + what, () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = entry.kind !== 'file';
    input.webkitdirectory = entry.kind === 'folder';
    input.addEventListener('change', () => {
      const files = Array.from(input.files);
      // The paths a dropped folder has.
      files.forEach((f) => { if (f.webkitRelativePath) Object.defineProperty(f, 'fullPath', { value: f.webkitRelativePath }); });
      if (files.length) uploadFiles(files, entry);
    });
    input.click();
  }));
  side.appendChild(_uploadListButton('Discard', async (e) => {
    e.currentTarget.disabled = true;
    try { await OneGyUpload.discard(entry); } catch (err) { showToast(String(err.message), 'error'); }
    _renderPendingUploads();
  }));
}

// Every part is on the server: get the result, and with it the file whose link
// secret only this browser's record holds.
async function _finishPendingUpload(entry, note, side) {
  try {
    const job = OneGyUpload.start({ entry, temp: true, mode: entry.mode });
    const { result, passphrase } = await job.done;
    if (passphrase && !(await _storePassphraseVerified(result.file_id, passphrase))) {
      note.textContent = 'Uploaded, but this browser could not store its link';
      side.appendChild(_uploadListButton('Copy link', () => _offerShareLinkCopy(_shareUrl(result, passphrase))));
      return;
    }
    await job.forget();
    showToast('An earlier upload is finished: ' + entry.name, 'success');
    if (!_uploadInFlight && window.location.pathname === '/share' && !document.querySelector('.manage-modal-visible')) window.location.replace('/share');
    else note.textContent = 'Uploaded. It is in your quick shares';
  } catch (err) {
    // The server lacks a part after all: that takes the file.
    if (err.code === 'need_file') { _offerResume({ ...entry, sent: null }, note, side); return; }
    note.textContent = err.message;
    side.textContent = '';
    if (err.resumable) {
      side.appendChild(_uploadListButton('Try again', () => {
        side.textContent = '';
        note.textContent = 'The server is saving it…';
        _finishPendingUpload(entry, note, side);
      }));
    }
  }
}

async function _onUploadSuccess(result, opts) {
  if (typeof _pendingUploadRefresh !== 'undefined') _pendingUploadRefresh = true;
  _showUploadComplete(opts.dropZone);
  // Keep the client-side thumbnail in memory only — it is a plaintext
  // render of a file we just end-to-end encrypted (see _getMemThumbStore)
  if (opts.thumbDataUrl && result.response.file_id) {
    _getMemThumbStore().set(result.response.file_id, opts.thumbDataUrl);
  }
  // E2EE guest upload: persist passphrase to the per-file keychain only
  if (opts.e2e && opts.e2e.passphrase) {
    const goOn = await _finishE2EGuestUpload(result.response, opts.e2e.passphrase, opts.ui);
    if (!goOn) return;
  }
  if (opts.onSaved) await opts.onSaved();
  // The landing page has no manage-modal markup. Once its upload secret
  // is safely persisted, continue on the dedicated quick-share page.
  if (window.location.pathname !== '/share') {
    window.location.assign('/share');
    return;
  }
  // Reset drop zone then open manage overlay (loaded on first use, _uploader.html)
  opts.ui.restore();
  if (typeof ManageModal === 'undefined' && typeof loadUploaderExtras === 'function') {
    try { await loadUploaderExtras(); } catch (e) { /* falls back to the redirect below */ }
  }
  if (typeof ManageModal !== 'undefined') {
    ManageModal.openFileByToken(result.response.management_token);
  } else if (result.response.redirect) {
    window.location.href = result.response.redirect;
  }
}

function _shareUrl(response, passphrase) {
  const downloadUrl = response.download_url || '';
  if (!downloadUrl) return '';
  const url = downloadUrl.startsWith('http') ? downloadUrl : window.location.origin + downloadUrl;
  return passphrase ? url + '#passphrase=' + btoa(unescape(encodeURIComponent(passphrase))) : url;
}

// Persists the guest passphrase and offers the share link. Returns false when
// the upload flow ended here (the user had to save the link by hand).
async function _finishE2EGuestUpload(response, passphrase, ui) {
  const fullShareUrl = _shareUrl(response, passphrase);
  // Persist for the current browser session and VERIFY it landed: a write
  // can fail (storage full/blocked), and this passphrase is the only way to
  // decrypt the upload.
  const persisted = await _storePassphraseVerified(response.file_id, passphrase);

  let copied = false;
  if (fullShareUrl && typeof showConfirm === 'function') {
    copied = await _offerShareLinkCopy(fullShareUrl);
  }

  if (!persisted && fullShareUrl) {
    // The manage panel rebuilds the link from this same keychain, so it
    // will NOT have the passphrase. Never promise a link that will not
    // exist — block here until the user has actually saved it, and keep
    // the passphrase in memory in the meantime.
    console.error(`[UPLOAD] Passphrase could not be persisted for ${response.file_id} — forcing manual save`);
    await _showUnsavedShareLinkPanel(fullShareUrl, copied);
    ui.restore();
    showToast('Upload complete. Keep the saved link to decrypt it', 'success');
    return false;
  }

  if (!persisted) {
    // No share link could even be built — say so plainly.
    showToast('Uploaded, but the decryption secret could not be saved. This file may not be recoverable', 'error');
    ui.restore();
    return false;
  } else if (!copied) {
    showToast('Share link ready in the manage panel', 'success');
  }
  return true;
}

async function _offerShareLinkCopy(fullShareUrl) {
  const lockIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="10" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';
  const shouldCopy = await showConfirm(
    'Copy share link?',
    'This link contains the decryption secret. Copying it may expose the secret in clipboard history.',
    'Copy link',
    lockIcon,
    'confirm-warn'
  );
  if (!shouldCopy) return false;
  try {
    await navigator.clipboard.writeText(fullShareUrl);
    showToast('Share link copied to clipboard', 'success');
    return true;
  } catch (e) {
    showToast('Copy failed - save the link shown below', 'error');
    return false;
  }
}

async function createZip(files) {
  const zipParts = [];
  const ZIP32_MAX = 0xFFFFFFFF; // 4,294,967,295 bytes (~4.29 GB)
  // ZIP32 stores the entry count in 16 bits; more would silently wrap.
  if (files.length > 0xFFFF) throw new Error('TOO MANY FILES FOR ONE ARCHIVE (MAX 65535)');
  
  // Local file header template
  function writeLocalFileHeader(filename, compressedSize, uncompressedSize, crc32) {
    const filenameBytes = new TextEncoder().encode(filename);
    const header = new DataView(new ArrayBuffer(30 + filenameBytes.length));
    header.setUint32(0, 0x04034b50, true); // Local file header signature
    header.setUint16(4, 20, true); // Version needed to extract
    header.setUint16(6, 0x0800, true); // General purpose bit flag (bit 11 = UTF-8 filenames)
    header.setUint16(8, 0, true); // Compression method (0 = store)
    header.setUint16(10, 0, true); // Last mod time
    header.setUint16(12, 0, true); // Last mod date
    header.setUint32(14, crc32, true); // CRC-32
    header.setUint32(18, compressedSize, true); // Compressed size
    header.setUint32(22, uncompressedSize, true); // Uncompressed size
    header.setUint16(26, filenameBytes.length, true); // Filename length (UTF-8 byte length)
    header.setUint16(28, 0, true); // Extra field length
    
    for (let i = 0; i < filenameBytes.length; i++) {
      header.setUint8(30 + i, filenameBytes[i]);
    }
    
    return header.buffer;
  }

  // Central directory header template
  function writeCentralDirectoryHeader(filename, compressedSize, uncompressedSize, crc32, localHeaderOffset) {
    const filenameBytes = new TextEncoder().encode(filename);
    const header = new DataView(new ArrayBuffer(46 + filenameBytes.length));
    header.setUint32(0, 0x02014b50, true); // Central directory file header signature
    header.setUint16(4, 20, true); // Version made by
    header.setUint16(6, 20, true); // Version needed to extract
    header.setUint16(8, 0x0800, true); // General purpose bit flag (bit 11 = UTF-8 filenames)
    header.setUint16(10, 0, true); // Compression method (0 = store)
    header.setUint16(12, 0, true); // Last mod time
    header.setUint16(14, 0, true); // Last mod date
    header.setUint32(16, crc32, true); // CRC-32
    header.setUint32(20, compressedSize, true); // Compressed size
    header.setUint32(24, uncompressedSize, true); // Uncompressed size
    header.setUint16(28, filenameBytes.length, true); // Filename length (UTF-8 byte length)
    header.setUint16(30, 0, true); // Extra field length
    header.setUint16(32, 0, true); // File comment length
    header.setUint16(34, 0, true); // Disk number start
    header.setUint16(36, 0, true); // Internal file attributes
    header.setUint32(38, 0, true); // External file attributes
    header.setUint32(42, localHeaderOffset, true); // Relative offset of local header
    
    for (let i = 0; i < filenameBytes.length; i++) {
      header.setUint8(46 + i, filenameBytes[i]);
    }
    
    return header.buffer;
  }

  // End of central directory record
  function writeEndOfCentralDirectory(centralDirOffset, centralDirSize, totalEntries) {
    const record = new DataView(new ArrayBuffer(22));
    record.setUint32(0, 0x06054b50, true); // End of central dir signature
    record.setUint16(4, 0, true); // Number of this disk
    record.setUint16(6, 0, true); // Disk with start of central directory
    record.setUint16(8, totalEntries, true); // Entries on this disk
    record.setUint16(10, totalEntries, true); // Total entries
    record.setUint32(12, centralDirSize, true); // Size of central directory
    record.setUint32(16, centralDirOffset, true); // Offset of central directory
    record.setUint16(20, 0, true); // Comment length
    return record.buffer;
  }

  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c;
  }

  // Read and hashed in slices: no member is ever held whole, however large.
  const CRC_CHUNK = 4 * 1024 * 1024;
  async function crc32(file) {
    let crc = 0xFFFFFFFF;
    for (let start = 0; start < file.size; start += CRC_CHUNK) {
      const data = new Uint8Array(await file.slice(start, start + CRC_CHUNK).arrayBuffer());
      for (let i = 0; i < data.length; i++) {
        crc = crcTable[(crc ^ data[i]) & 0xFF] ^ (crc >>> 8);
      }
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  const centralDirEntries = [];
  let currentOffset = 0;

  // Two dropped files can share a name; identical member paths make extraction
  // keep only one. Case-insensitive, like the server's ZIP naming.
  const usedNames = new Set();
  function uniqueName(name) {
    if (!usedNames.has(name.toLowerCase())) { usedNames.add(name.toLowerCase()); return name; }
    const slash = name.lastIndexOf('/');
    const dir = name.slice(0, slash + 1), base = name.slice(slash + 1);
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base, ext = dot > 0 ? base.slice(dot) : '';
    for (let n = 1; ; n++) {
      const candidate = `${dir}${stem} (${n})${ext}`;
      if (!usedNames.has(candidate.toLowerCase())) { usedNames.add(candidate.toLowerCase()); return candidate; }
    }
  }

  for (const file of files) {
    // Use fullPath if available (from folder uploads), otherwise use file.name
    const filename = uniqueName(file.fullPath || file.name);
    if (file.size > ZIP32_MAX) {
      throw new Error(
        `File "${file.name}" (${(file.size / (1024 * 1024 * 1024)).toFixed(1)}GB) exceeds the 4GB ZIP format limit. ` +
        `Please upload it individually instead of in a batch.`
      );
    }
    const compressedSize = file.size;
    const uncompressedSize = file.size;
    const crc = await crc32(file);

    // Local file header
    const localHeader = writeLocalFileHeader(filename, compressedSize, uncompressedSize, crc);
    zipParts.push(localHeader);
    currentOffset += localHeader.byteLength;
    if (currentOffset > ZIP32_MAX) {
      throw new Error('BATCH ZIP EXCEEDS THE 4GB ZIP FORMAT LIMIT. PLEASE UPLOAD FEWER FILES AT ONCE.')
    }

    // File data (stored, not compressed): the Blob refers to the file on disk
    zipParts.push(file);
    currentOffset += compressedSize;
    if (currentOffset > ZIP32_MAX) {
      throw new Error('BATCH ZIP EXCEEDS THE 4GB ZIP FORMAT LIMIT. PLEASE UPLOAD FEWER FILES AT ONCE.')
    }

    // Central directory entry
    const centralDirEntry = writeCentralDirectoryHeader(
      filename,
      compressedSize,
      uncompressedSize,
      crc,
      currentOffset - compressedSize - localHeader.byteLength
    );
    centralDirEntries.push(centralDirEntry);
  }

  const centralDirOffset = currentOffset;
  let centralDirSize = 0;

  for (const entry of centralDirEntries) {
    zipParts.push(entry);
    centralDirSize += entry.byteLength;
    currentOffset += entry.byteLength;
  }
  if (centralDirOffset > ZIP32_MAX || centralDirSize > ZIP32_MAX || currentOffset > ZIP32_MAX) {
    throw new Error('BATCH ZIP EXCEEDS THE 4GB ZIP FORMAT LIMIT. PLEASE UPLOAD FEWER FILES AT ONCE.')
  }

  // End of central directory
  const endOfCentralDir = writeEndOfCentralDirectory(
    centralDirOffset,
    centralDirSize,
    centralDirEntries.length
  );
  zipParts.push(endOfCentralDir);

  return new Blob(zipParts, { type: 'application/zip' });
}

// deriveKey() — removed, now handled by OneGyCrypto.deriveWrappingKey()

function autoDismissFlash() {
  const flashMessage = document.querySelector('.flash-message');
  if (flashMessage) {
    setTimeout(() => {
      flashMessage.style.opacity = '0';
      flashMessage.style.transition = 'opacity 0.5s ease';
      setTimeout(() => {
        flashMessage.remove();
      }, 500);
    }, 3500);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', autoDismissFlash);
} else {
  autoDismissFlash();
}
