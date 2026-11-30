/* review — reproductor con markers
   Todo corre en el navegador: los videos no se suben a ningún lado
   y los markers se guardan en localStorage. */
(() => {
  'use strict';

  const CFG = window.REVIEW_CONFIG || {};
  const API_KEY = String(CFG.driveApiKey || '').trim();
  const DICT_LANG = CFG.dictationLang || 'es-AR';
  const DICT_MAX = 15; // segundos
  // Versión de prueba dentro de Claude: sin Drive ni micrófono, y el .srt se guarda como .txt
  const ARTIFACT = !!window.REVIEW_ARTIFACT;

  const CATS = [
    { id: 'corte',   name: 'Corte',   key: '1' },
    { id: 'color',   name: 'Color',   key: '2' },
    { id: 'sonido',  name: 'Sonido',  key: '3' },
    { id: 'vfx',     name: 'VFX',     key: '4' },
    { id: 'revisar', name: 'Revisar', key: '5' }
  ];
  const CAT = Object.fromEntries(CATS.map((c) => [c.id, c]));
  const FPS_LIST = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60];
  const STORE_KEY = 'review:v1';

  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  const catVar = (id) => `var(--c-${id})`;

  // ---------- Elementos ----------
  const home = $('#home'), review = $('#review');
  const video = $('#video'), player = $('#player'), playerMsg = $('#player-msg');
  const timeline = $('#timeline'), fillEl = $('#fill'), knob = $('#knob'), ticks = $('#ticks');
  const tcNow = $('#tc-now'), tcLeft = $('#tc-left');
  const layout = $('#layout'), listEl = $('#marker-list'), emptyEl = $('#empty'), countEl = $('#count');
  const noteInput = $('#note-input'), noteDot = $('#note-dot'), noteTagText = $('#note-tag-text');
  const micBtn = $('#mic-btn'), micLbl = $('#mic-lbl');
  const pill = $('#current-pill'), pillDot = $('#pill-dot'), pillText = $('#pill-text');
  const settings = $('#settings'), settingsBtn = $('#settings-btn'), metaText = $('#meta-text');
  const setFps = $('#set-fps'), setTc = $('#set-tc'), setComp = $('#set-comp'), setOffset = $('#set-offset'), fpsNote = $('#fps-note');
  const toastEl = $('#toast'), toastText = $('#toast-text'), toastUndo = $('#toast-undo');

  // ---------- Almacenamiento ----------
  function loadStore() {
    try {
      const s = JSON.parse(localStorage.getItem(STORE_KEY));
      if (s && s.videos) return Object.assign({ prefs: {} }, s);
    } catch (e) { /* sin almacenamiento */ }
    return { videos: {}, prefs: {} };
  }
  let store = loadStore();
  let storeWarned = false;
  function saveStore() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(store)); }
    catch (e) {
      if (!storeWarned) { storeWarned = true; toast('No se pudo guardar en este navegador. Exportá el .srt para no perder los markers.'); }
    }
  }

  // ---------- Estado ----------
  let cur = null;         // video abierto
  let selectedId = null;  // marker activo (recibe la nota)
  let undoStack = [];
  let objectUrl = null;
  let pendingLocalKey = null;

  // ---------- Timecode ----------
  const nominal = (fps) => Math.round(fps);
  function framesToTc(frames, fps) {
    const n = nominal(fps);
    frames = Math.max(0, Math.round(frames));
    const f = frames % n, s = Math.floor(frames / n);
    return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}:${pad(f)}`;
  }
  function parseTc(str, fps) {
    const m = String(str || '').trim().match(/^(\d{1,2})[:;.](\d{2})[:;.](\d{2})[:;.](\d{2})$/);
    if (!m) return null;
    const n = nominal(fps);
    const [h, mi, s, f] = m.slice(1).map(Number);
    if (mi > 59 || s > 59 || f >= n) return null;
    return ((h * 60 + mi) * 60 + s) * n + f;
  }
  const frameOf = (t) => Math.floor(t * cur.fps + 1e-6);
  const tcAt = (t) => framesToTc(cur.tcStartFrames + frameOf(t), cur.fps);
  const fpsLabel = (f) => String(f).replace('.', ',');

  // ---------- Toast ----------
  let toastTimer = null, toastAction = null;
  function toast(text, action) {
    toastText.textContent = text;
    toastAction = action || null;
    toastUndo.hidden = !action;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, action ? 4500 : 3000);
  }
  toastUndo.addEventListener('click', () => { if (toastAction) toastAction(); toastEl.hidden = true; });

  // ================= INICIO =================
  const fileInput = $('#file-input'), drop = $('#drop');
  const driveForm = $('#drive-form'), driveLink = $('#drive-link'), driveHint = $('#drive-hint'), driveBtn = $('#drive-btn');
  const DRIVE_HINT = driveHint.textContent;

  $('#file-label').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
  });
  fileInput.addEventListener('change', () => {
    const f = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    if (f) openLocal(f);
  });
  ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, () => drop.classList.remove('over')));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) openLocal(f);
  });
  // Soltar un video en cualquier parte del inicio también funciona
  document.addEventListener('dragover', (e) => { if (!home.hidden) e.preventDefault(); });
  document.addEventListener('drop', (e) => {
    if (home.hidden || drop.contains(e.target)) return;
    e.preventDefault();
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) openLocal(f);
  });

  driveForm.addEventListener('submit', (e) => { e.preventDefault(); openDrive(driveLink.value); });

  function setHint(text, isErr) {
    driveHint.textContent = text;
    driveHint.classList.toggle('err', !!isErr);
  }

  function renderRecents() {
    const items = Object.entries(store.videos)
      .map(([key, v]) => Object.assign({ key }, v))
      .filter((v) => (v.markers && v.markers.length) || v.source === 'drive')
      .sort((a, b) => (b.updated || 0) - (a.updated || 0))
      .slice(0, 8);
    const box = $('#recent-list');
    box.replaceChildren();
    $('#recent-group').hidden = !items.length;
    items.forEach((v) => {
      const b = el('button', 'rec');
      b.type = 'button';
      const th = el('span', 'rec-thumb');
      th.innerHTML = v.source === 'drive'
        ? '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18a5 5 0 1 1 .9-9.9A6 6 0 0 1 19 10a4 4 0 0 1-1 8z"/></svg>'
        : '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10 9.5v5l4.5-2.5z"/></svg>';
      const body = el('span', 'rec-body');
      body.append(el('span', 'rec-name', v.name || 'Video'));
      const n = (v.markers || []).length;
      body.append(el('span', 'rec-info', `${n} ${n === 1 ? 'marker' : 'markers'} · ${relDate(v.updated)} · ${v.source === 'drive' ? 'Drive' : 'Este dispositivo'}`));
      const chev = el('span', 'chev');
      chev.innerHTML = '<svg width="10" height="16" viewBox="0 0 10 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 2l6 6-6 6"/></svg>';
      b.append(th, body, chev);
      b.addEventListener('click', () => {
        if (v.source === 'drive') openDrive(v.driveId);
        else {
          pendingLocalKey = v.key;
          toast(`Elegí de nuevo «${v.name}» para seguir`);
          fileInput.click();
        }
      });
      box.append(b);
    });
  }
  function relDate(ts) {
    if (!ts) return '';
    const d = new Date(ts), now = new Date();
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(now) - day(d)) / 86400000);
    if (diff === 0) return 'Hoy';
    if (diff === 1) return 'Ayer';
    return d.toLocaleDateString('es-AR', { day: 'numeric', month: 'short' });
  }

  // ---------- Abrir videos ----------
  function openLocal(file) {
    const isVideo = (file.type || '').startsWith('video/') || /\.(mov|mp4|m4v|webm|mkv|avi)$/i.test(file.name);
    if (!isVideo) { toast('Ese archivo no parece un video.'); return; }
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = URL.createObjectURL(file);
    const key = `local:${file.name}:${file.size}:${file.lastModified}`;
    if (pendingLocalKey && pendingLocalKey !== key && store.videos[pendingLocalKey]) {
      // Mismo nombre pero el archivo cambió: seguimos con sus markers igual
      const old = store.videos[pendingLocalKey];
      if (old.name === file.name && !store.videos[key]) {
        store.videos[key] = old;
        delete store.videos[pendingLocalKey];
      }
    }
    pendingLocalKey = null;
    openVideo({ key, name: file.name, source: 'local', src: objectUrl });
  }

  function parseDriveId(s) {
    s = String(s || '').trim();
    const m = s.match(/\/d\/([\w-]{20,})/) || s.match(/[?&]id=([\w-]{20,})/);
    if (m) return m[1];
    if (/^[\w-]{20,}$/.test(s)) return s;
    return null;
  }

  async function openDrive(input) {
    const id = parseDriveId(input);
    if (!id) { setHint('Ese link no parece de Google Drive. Copiá el link del archivo desde “Compartir”.', true); return; }
    if (!API_KEY) { setHint('Falta configurar la clave de Google Drive en el archivo config.js.', true); return; }
    setHint('Abriendo…');
    driveBtn.disabled = true;
    const base = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}`;
    const q = `supportsAllDrives=true&key=${encodeURIComponent(API_KEY)}`;
    let name = 'Video de Drive';
    try {
      const r = await fetch(`${base}?fields=name,mimeType&${q}`);
      if (!r.ok) {
        const body = await r.text().catch(() => '');
        if (/referer|referrer/i.test(body)) setHint('La clave de Drive no está habilitada para esta dirección. Revisá las restricciones de la clave en Google Cloud.', true);
        else if (r.status === 404 || r.status === 403) setHint('No pudimos abrir el video. Revisá el link y que esté compartido como “Cualquier persona con el enlace”.', true);
        else if (r.status === 400) setHint('La clave de Drive no es válida. Revisá config.js.', true);
        else setHint(`Google Drive respondió con un error (${r.status}). Probá de nuevo en un rato.`, true);
        return;
      }
      const meta = await r.json();
      if (meta.mimeType && !/^video\//.test(meta.mimeType)) { setHint('Ese archivo no es un video.', true); return; }
      name = meta.name || name;
    } catch (e) {
      setHint('No hay conexión con Google Drive. Revisá tu internet.', true);
      return;
    } finally {
      driveBtn.disabled = false;
    }
    setHint(DRIVE_HINT);
    driveLink.value = '';
    openVideo({ key: `drive:${id}`, name, source: 'drive', driveId: id, src: `${base}?alt=media&${q}` });
  }

  function openVideo(info) {
    const saved = store.videos[info.key] || {};
    const prefs = store.prefs || {};
    cur = {
      key: info.key, name: info.name, source: info.source, driveId: info.driveId || null,
      fps: saved.fps || 24,
      fpsManual: !!saved.fpsManual,
      fpsDetected: false,
      tcStart: saved.tcStart || prefs.tcStart || '00:00:00:00',
      comp: saved.comp != null ? saved.comp : (prefs.comp || 0),
      srtOffset: saved.srtOffset != null ? saved.srtOffset : !!prefs.srtOffset,
      markers: Array.isArray(saved.markers) ? saved.markers.filter((m) => m && CAT[m.cat] && isFinite(m.t)) : []
    };
    cur.tcStartFrames = parseTc(cur.tcStart, cur.fps) || 0;
    sortMarkers();
    undoStack = [];
    selectedId = cur.markers.length ? cur.markers[cur.markers.length - 1].id : null;
    playerMsg.hidden = true;
    video.playbackRate = 1;
    setSpeedUI(1);
    video.src = info.src;
    video.load();
    $('#video-name').textContent = cur.name;
    document.title = `${cur.name} · review`;
    if (cur.source === 'drive') history.replaceState(null, '', `${location.pathname}?v=${encodeURIComponent(cur.driveId)}${location.hash}`);
    lastImport = null;
    $('#received').hidden = true;
    home.hidden = true;
    review.hidden = false;
    settings.hidden = true;
    settingsBtn.setAttribute('aria-expanded', 'false');
    applyListVisibility();
    fillSettings();
    renderAll();
    persist();
    window.scrollTo(0, 0);
    startLoop();
    if (pendingImport) {
      const data = pendingImport;
      pendingImport = null;
      $('#incoming').hidden = true;
      applyImport(data);
    }
    fpsDetectArmed = !cur.fpsManual;
  }

  function closeVideo() {
    stopDictation();
    video.pause();
    video.removeAttribute('src');
    video.load();
    if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; }
    persistNow();
    cur = null;
    selectedId = null;
    lastImport = null;
    closeSend();
    closeReport();
    review.hidden = true;
    home.hidden = false;
    document.title = 'review';
    if (location.search) history.replaceState(null, '', location.pathname);
    renderRecents();
  }
  $('#back-btn').addEventListener('click', closeVideo);

  // ---------- Guardar ----------
  let persistTimer = null;
  function persistNow() {
    if (!cur) return;
    clearTimeout(persistTimer);
    store.videos[cur.key] = {
      name: cur.name, source: cur.source, driveId: cur.driveId,
      fps: cur.fps, fpsManual: cur.fpsManual, tcStart: cur.tcStart, comp: cur.comp, srtOffset: cur.srtOffset,
      markers: cur.markers, updated: Date.now()
    };
    saveStore();
  }
  function persist() { clearTimeout(persistTimer); persistTimer = setTimeout(persistNow, 250); }
  window.addEventListener('pagehide', persistNow);
  document.addEventListener('visibilitychange', () => { if (document.hidden) persistNow(); });

  // ================= MARKERS =================
  const sortMarkers = () => cur.markers.sort((a, b) => a.t - b.t);
  const getMarker = (id) => cur && cur.markers.find((m) => m.id === id);

  function snapshot() {
    undoStack.push(JSON.stringify({ markers: cur.markers, selectedId }));
    if (undoStack.length > 60) undoStack.shift();
  }
  function undo() {
    if (!cur || !undoStack.length) { toast('No hay nada para deshacer'); return; }
    const s = JSON.parse(undoStack.pop());
    cur.markers = s.markers;
    selectedId = getMarker(s.selectedId) ? s.selectedId : null;
    persist();
    renderAll();
    toast('Deshecho');
  }

  function addMarker(catId) {
    if (!cur) return;
    if (!(video.readyState >= 1)) { toast('Esperá a que cargue el video'); return; }
    const playing = !video.paused;
    let t = video.currentTime - (playing ? Number(cur.comp) || 0 : 0);
    const dur = isFinite(video.duration) ? video.duration : t;
    t = Math.max(0, Math.min(t, dur));
    t = (frameOf(t) + 0.5) / cur.fps; // centro del cuadro: estable aunque después cambien los fps
    snapshot();
    const m = { id: uid(), t, cat: catId, note: '', created: Date.now() };
    if (myName()) m.by = myName();
    cur.markers.push(m);
    sortMarkers();
    selectedId = m.id;
    persist();
    renderAll();
    flashCat(catId);
    toast(`${CAT[catId].name} · ${tcAt(t)}`, undo);
    return m;
  }

  function deleteMarker(id) {
    const m = getMarker(id);
    if (!m) return;
    snapshot();
    cur.markers = cur.markers.filter((x) => x.id !== id);
    if (selectedId === id) selectedId = null;
    persist();
    renderAll();
    toast(`Marker borrado · ${tcAt(m.t)}`, undo);
  }

  function selectMarker(id, seek) {
    const m = getMarker(id);
    if (!m) return;
    selectedId = id;
    if (seek) seekTo(m.t);
    renderSelection();
  }

  function stepMarker(dir) {
    if (!cur || !cur.markers.length) return;
    const now = video.currentTime;
    const eps = 0.6 / cur.fps;
    const list = cur.markers;
    const m = dir > 0 ? list.find((x) => x.t > now + eps) : [...list].reverse().find((x) => x.t < now - eps - (video.paused ? 0 : 0.4));
    if (m) selectMarker(m.id, true);
  }

  // ---------- Render ----------
  function renderAll() {
    renderList();
    renderTicks();
    renderSelection();
    renderMeta();
  }

  function renderList() {
    const n = cur.markers.length;
    countEl.textContent = n;
    $('#show-list-text').textContent = `${n} ${n === 1 ? 'marker' : 'markers'} · Mostrar`;
    emptyEl.hidden = n > 0;
    listEl.hidden = n === 0;
    listEl.replaceChildren();
    const showBy = authors().length > 1;
    cur.markers.forEach((m) => {
      const row = el('div', 'mk');
      row.setAttribute('role', 'listitem');
      row.dataset.id = m.id;
      row.style.setProperty('--c', catVar(m.cat));
      const main = el('button', 'mk-main');
      main.type = 'button';
      main.setAttribute('aria-label', `Ir a ${CAT[m.cat].name} ${tcAt(m.t)}`);
      const body = el('span', 'mk-body');
      const top = el('span', 'mk-top');
      top.append(el('span', 'mk-tc', tcAt(m.t)), el('span', 'mk-cat', CAT[m.cat].name));
      const note = el('span', 'mk-note' + (m.note ? '' : ' empty-note'), m.note || 'Sin nota');
      body.append(top, note);
      if (showBy && m.by) body.append(el('span', 'mk-by', m.by));
      if (m.dict) body.append(el('span', 'mk-dict', 'Dictado · revisá el texto'));
      main.append(el('span', 'dot'), body);
      main.addEventListener('click', () => selectMarker(m.id, true));
      main.addEventListener('dblclick', () => { selectMarker(m.id, true); focusNote(); });
      const del = el('button', 'mk-del');
      del.type = 'button';
      del.setAttribute('aria-label', `Borrar marker ${tcAt(m.t)}`);
      del.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
      del.addEventListener('click', () => deleteMarker(m.id));
      row.append(main, del);
      listEl.append(row);
    });
  }

  function updateRowNote(m) {
    const row = listEl.querySelector(`[data-id="${m.id}"]`);
    if (!row) return;
    const note = row.querySelector('.mk-note');
    note.textContent = m.note || 'Sin nota';
    note.classList.toggle('empty-note', !m.note);
    let d = row.querySelector('.mk-dict');
    if (m.dict && !d) { d = el('span', 'mk-dict', 'Dictado · revisá el texto'); row.querySelector('.mk-body').append(d); }
  }

  function renderTicks() {
    ticks.replaceChildren();
    const dur = video.duration;
    if (!isFinite(dur) || dur <= 0) return;
    cur.markers.forEach((m) => {
      const b = el('button', 'tick');
      b.type = 'button';
      b.dataset.id = m.id;
      b.style.left = `${(m.t / dur) * 100}%`;
      b.style.setProperty('--c', catVar(m.cat));
      b.setAttribute('aria-label', `${CAT[m.cat].name} ${tcAt(m.t)}${m.note ? ': ' + m.note : ''}`);
      b.title = `${tcAt(m.t)} · ${CAT[m.cat].name}${m.note ? ' — ' + m.note : ''}`;
      b.addEventListener('click', (e) => { e.stopPropagation(); selectMarker(m.id, true); });
      ticks.append(b);
    });
  }

  function renderSelection() {
    const m = getMarker(selectedId);
    listEl.querySelectorAll('.mk').forEach((r) => r.classList.toggle('sel', r.dataset.id === selectedId));
    ticks.querySelectorAll('.tick').forEach((t) => t.classList.toggle('sel', t.dataset.id === selectedId));
    if (m) {
      noteInput.disabled = false;
      if (document.activeElement !== noteInput) noteInput.value = m.note;
      noteInput.placeholder = 'Agregá una nota (opcional)';
      noteDot.style.setProperty('--c', catVar(m.cat));
      noteTagText.textContent = `${tcAt(m.t)} · ${CAT[m.cat].name}`;
      const row = listEl.querySelector(`[data-id="${m.id}"]`);
      if (row && !layout.classList.contains('list-hidden')) row.scrollIntoView({ block: 'nearest' });
    } else {
      noteInput.disabled = true;
      noteInput.value = '';
      noteInput.placeholder = 'Tocá una categoría para empezar';
      noteDot.style.setProperty('--c', 'var(--muted)');
      noteTagText.textContent = 'Sin marker';
    }
  }

  function renderMeta() {
    metaText.textContent = `${fpsLabel(cur.fps)} fps · TC ${cur.tcStart}`;
  }

  // ---------- Botones de categoría ----------
  const catsBox = $('#cats');
  CATS.forEach((c) => {
    const b = el('button', 'cat');
    b.type = 'button';
    b.dataset.cat = c.id;
    b.style.setProperty('--c', catVar(c.id));
    b.setAttribute('aria-label', `Marcar ${c.name} (tecla ${c.key})`);
    const top = el('span', 'cat-top');
    top.append(el('span', 'dot'), el('kbd', null, c.key));
    b.append(top, el('span', 'cat-name', c.name));
    b.addEventListener('click', () => addMarker(c.id));
    catsBox.append(b);
  });
  function flashCat(id) {
    const b = catsBox.querySelector(`[data-cat="${id}"]`);
    if (!b) return;
    b.classList.remove('hit');
    void b.offsetWidth;
    b.classList.add('hit');
  }

  // ---------- Nota ----------
  noteInput.addEventListener('input', () => {
    const m = getMarker(selectedId);
    if (!m) return;
    m.note = noteInput.value;
    m.dict = false;
    updateRowNote(m);
    persist();
  });
  noteInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); noteInput.blur(); }
  });
  noteInput.addEventListener('blur', () => {
    const m = getMarker(selectedId);
    if (m) { m.note = m.note.trim(); updateRowNote(m); renderTicks(); renderSelection(); persist(); }
  });
  function focusNote() {
    if (noteInput.disabled) return;
    noteInput.focus();
    const v = noteInput.value; noteInput.setSelectionRange(v.length, v.length);
  }

  // ================= REPRODUCTOR =================
  function togglePlay() {
    if (!cur) return;
    if (video.paused) {
      const p = video.play();
      if (p && p.catch) p.catch(() => {});
    } else video.pause();
  }
  function syncPlayState() {
    const playing = !video.paused && !video.ended;
    review.classList.toggle('is-playing', playing);
    const label = playing ? 'Pausar' : 'Reproducir';
    ['#play-btn', '#m-play', '#big-play'].forEach((s) => $(s).setAttribute('aria-label', label));
  }
  ['play', 'pause', 'ended'].forEach((ev) => video.addEventListener(ev, syncPlayState));
  $('#play-btn').addEventListener('click', togglePlay);
  $('#m-play').addEventListener('click', togglePlay);
  $('#big-play').addEventListener('click', togglePlay);
  video.addEventListener('click', togglePlay);
  $('#prev-btn').addEventListener('click', () => stepMarker(-1));
  $('#next-btn').addEventListener('click', () => stepMarker(1));

  video.addEventListener('loadedmetadata', () => { renderTicks(); updateTime(); });
  video.addEventListener('durationchange', renderTicks);
  video.addEventListener('play', () => { if (fpsDetectArmed) detectFps(); });
  video.addEventListener('error', () => {
    if (!cur) return;
    const code = video.error && video.error.code;
    let msg = 'No se pudo reproducir el video.';
    if (code === 4) msg = cur.source === 'drive'
      ? 'No se pudo reproducir este video desde Drive. Si es muy pesado o está en un formato como ProRes, probá con una versión H.264 (MP4).'
      : 'Este navegador no puede reproducir este formato. Probá exportarlo en H.264 (MP4); ProRes y algunos .mov no funcionan en todos los navegadores.';
    else if (code === 2) msg = 'Se cortó la conexión mientras cargaba el video.';
    playerMsg.textContent = msg;
    playerMsg.hidden = false;
  });

  function seekTo(t) {
    const dur = isFinite(video.duration) ? video.duration : t;
    video.currentTime = Math.max(0, Math.min(t, dur));
    updateTime();
  }
  function stepFrames(n) {
    if (!cur) return;
    video.pause();
    const f = frameOf(video.currentTime + 0.5 / cur.fps) + n;
    seekTo((Math.max(0, f) + 0.5) / cur.fps);
  }

  // Velocidad
  const speedBox = $('#speed');
  function setSpeedUI(rate) {
    speedBox.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.rate) === rate)));
  }
  speedBox.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-rate]');
    if (!b) return;
    const r = Number(b.dataset.rate);
    video.playbackRate = r;
    setSpeedUI(r);
  });

  // Línea de tiempo (arrastrar para moverse)
  let scrubbing = false, wasPlaying = false;
  function scrubAt(clientX) {
    const r = timeline.getBoundingClientRect();
    const p = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    if (isFinite(video.duration)) seekTo(p * video.duration);
  }
  timeline.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.tick')) return;
    scrubbing = true;
    wasPlaying = !video.paused;
    video.pause();
    timeline.setPointerCapture(e.pointerId);
    scrubAt(e.clientX);
  });
  timeline.addEventListener('pointermove', (e) => { if (scrubbing) scrubAt(e.clientX); });
  const endScrub = () => {
    if (!scrubbing) return;
    scrubbing = false;
    if (wasPlaying) video.play().catch(() => {});
  };
  timeline.addEventListener('pointerup', endScrub);
  timeline.addEventListener('pointercancel', endScrub);

  // Bucle de actualización (timecode, barra y pastilla)
  let loopOn = false;
  function startLoop() {
    if (loopOn) return;
    loopOn = true;
    const tick = () => {
      if (!cur) { loopOn = false; return; }
      updateTime();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
  let lastPillId = undefined;
  function updateTime() {
    if (!cur) return;
    const t = video.currentTime || 0;
    const dur = isFinite(video.duration) ? video.duration : 0;
    const p = dur ? (t / dur) * 100 : 0;
    fillEl.style.width = `${p}%`;
    knob.style.left = `${p}%`;
    timeline.setAttribute('aria-valuenow', String(Math.round(p)));
    timeline.setAttribute('aria-valuetext', tcAt(t));
    tcNow.textContent = tcAt(t);
    tcLeft.textContent = '−' + framesToTc(Math.max(0, frameOf(dur) - frameOf(t)), cur.fps);
    // Pastilla con el último marker de los últimos 2 segundos
    let show = null;
    for (let i = cur.markers.length - 1; i >= 0; i--) {
      const m = cur.markers[i];
      if (m.t <= t + 0.02) { if (t - m.t < 2) show = m; break; }
    }
    const id = show ? show.id + '|' + show.note : null;
    if (id !== lastPillId) {
      lastPillId = id;
      pill.hidden = !show;
      if (show) {
        pillDot.style.setProperty('--c', catVar(show.cat));
        pillText.textContent = show.note || CAT[show.cat].name;
      }
    }
  }

  // ---------- Detección de cuadros por segundo ----------
  let fpsDetectArmed = false;
  function detectFps() {
    fpsDetectArmed = false;
    if (!('requestVideoFrameCallback' in HTMLVideoElement.prototype) || !cur || cur.fpsManual) return;
    const key = cur.key;
    let last = null;
    const deltas = [];
    const cb = (now, meta) => {
      if (!cur || cur.key !== key || cur.fpsManual) return;
      if (last != null && !video.paused) {
        const d = meta.mediaTime - last;
        if (d > 0.005 && d < 0.2) deltas.push(d);
      }
      last = meta.mediaTime;
      if (deltas.length < 96) { video.requestVideoFrameCallback(cb); return; }
      // Promedio de los saltos normales (sin cuadros salteados): corrige el redondeo de algunos formatos
      const sorted = [...deltas].sort((a, b) => a - b);
      const med = sorted[Math.floor(sorted.length / 2)];
      const normal = deltas.filter((d) => d > med * 0.5 && d < med * 1.5);
      const est = normal.length / normal.reduce((a, b) => a + b, 0);
      const best = FPS_LIST.reduce((a, b) => (Math.abs(b - est) < Math.abs(a - est) ? b : a));
      if (Math.abs(best - est) / best < 0.02) {
        cur.fpsDetected = true;
        if (best !== cur.fps) changeFps(best, false);
        else fillSettings();
      }
    };
    video.requestVideoFrameCallback(cb);
  }

  function changeFps(fps, manual) {
    const tcFrames = parseTc(cur.tcStart, fps);
    cur.fps = fps;
    cur.fpsManual = manual;
    if (tcFrames == null) { cur.tcStart = '00:00:00:00'; cur.tcStartFrames = 0; }
    else cur.tcStartFrames = tcFrames;
    persist();
    fillSettings();
    renderAll();
  }

  // ================= AJUSTES =================
  FPS_LIST.forEach((f) => {
    const o = el('option', null, `${fpsLabel(f)} fps`);
    o.value = String(f);
    setFps.append(o);
  });
  function fillSettings() {
    if (!cur) return;
    setFps.value = String(cur.fps);
    fpsNote.textContent = cur.fpsManual ? 'Elegido a mano' : (cur.fpsDetected ? 'Detectado al reproducir' : 'Se detecta al reproducir (si el navegador lo permite)');
    setTc.value = cur.tcStart;
    setComp.value = String(cur.comp);
    setOffset.checked = !!cur.srtOffset;
    renderMeta();
  }
  settingsBtn.addEventListener('click', () => {
    const open = settings.hidden;
    settings.hidden = !open;
    settingsBtn.setAttribute('aria-expanded', String(open));
  });
  document.addEventListener('click', (e) => {
    if (!settings.hidden && !settings.contains(e.target) && !settingsBtn.contains(e.target)) {
      settings.hidden = true;
      settingsBtn.setAttribute('aria-expanded', 'false');
    }
  });
  setFps.addEventListener('change', () => changeFps(Number(setFps.value), true));
  setTc.addEventListener('change', () => {
    const f = parseTc(setTc.value, cur.fps);
    if (f == null) { toast(`Timecode inválido. Usá el formato 01:00:00:00 (cuadros hasta ${nominal(cur.fps) - 1}).`); setTc.value = cur.tcStart; return; }
    cur.tcStart = framesToTc(f, cur.fps);
    cur.tcStartFrames = f;
    store.prefs.tcStart = cur.tcStart;
    persist();
    fillSettings();
    renderAll();
  });
  setComp.addEventListener('change', () => { cur.comp = Number(setComp.value); store.prefs.comp = cur.comp; persist(); });
  setOffset.addEventListener('change', () => { cur.srtOffset = setOffset.checked; store.prefs.srtOffset = cur.srtOffset; persist(); });
  $('#clear-btn').addEventListener('click', () => {
    if (!cur.markers.length) { toast('No hay markers para borrar'); return; }
    snapshot();
    const n = cur.markers.length;
    cur.markers = [];
    selectedId = null;
    persist();
    renderAll();
    toast(`${n} markers borrados`, undo);
  });

  // ================= LISTA OCULTABLE =================
  function applyListVisibility() {
    const open = store.prefs.listOpen !== false;
    layout.classList.toggle('list-hidden', !open);
    const t = $('#toggle-list');
    t.setAttribute('aria-pressed', String(open));
    t.setAttribute('aria-label', open ? 'Ocultar markers' : 'Mostrar markers');
    $('#toggle-list-lbl').textContent = open ? 'Ocultar markers' : 'Mostrar markers';
    $('#show-list').hidden = open;
  }
  function toggleList(force) {
    store.prefs.listOpen = typeof force === 'boolean' ? force : store.prefs.listOpen === false;
    saveStore();
    applyListVisibility();
    if (store.prefs.listOpen) renderSelection();
  }
  $('#toggle-list').addEventListener('click', () => toggleList());
  $('#hide-list').addEventListener('click', () => toggleList(false));
  $('#show-list').addEventListener('click', () => toggleList(true));

  // ================= DICTADO =================
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let rec = null, recTimer = null, recLeft = 0, recBase = '', recTarget = null, recVol = null;
  function toggleDictation() {
    if (rec) { rec.stop(); return; }
    if (!SR) { toast('Este navegador no permite dictado. Probá con Chrome, Edge o Safari.'); return; }
    if (!cur) return;
    let m = getMarker(selectedId);
    if (!m) m = addMarker('revisar');
    if (!m) return;
    recTarget = m.id;
    recBase = m.note ? m.note.trim() + ' ' : '';
    try {
      rec = new SR();
      rec.lang = DICT_LANG;
      rec.interimResults = true;
      rec.continuous = true;
      rec.maxAlternatives = 1;
    } catch (e) { rec = null; toast('No se pudo iniciar el dictado.'); return; }
    rec.onresult = (e) => {
      let txt = '';
      for (let i = 0; i < e.results.length; i++) txt += e.results[i][0].transcript;
      const mk = getMarker(recTarget);
      if (!mk) return;
      mk.note = (recBase + txt).replace(/\s+/g, ' ').trim();
      mk.dict = true;
      if (selectedId === mk.id) noteInput.value = mk.note;
      updateRowNote(mk);
    };
    rec.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') toast('Permití el uso del micrófono para dictar.');
      else if (e.error === 'no-speech') toast('No se escuchó nada. Probá de nuevo.');
      else if (e.error === 'network') toast('El dictado necesita conexión a internet.');
    };
    rec.onend = () => {
      rec = null;
      clearInterval(recTimer);
      micBtn.setAttribute('aria-pressed', 'false');
      micLbl.textContent = 'Dictar';
      if (recVol != null) { video.volume = recVol; recVol = null; }
      const mk = getMarker(recTarget);
      if (mk) { renderTicks(); renderSelection(); }
      persist();
    };
    try { rec.start(); } catch (e) { rec = null; toast('No se pudo iniciar el dictado.'); return; }
    // Bajamos el volumen del video para que el micrófono no lo capte
    recVol = video.volume;
    video.volume = Math.min(recVol, 0.15);
    micBtn.setAttribute('aria-pressed', 'true');
    recLeft = DICT_MAX;
    micLbl.textContent = `Escuchando… ${recLeft}`;
    clearInterval(recTimer);
    recTimer = setInterval(() => {
      recLeft -= 1;
      micLbl.textContent = `Escuchando… ${recLeft}`;
      if (recLeft <= 0 && rec) rec.stop();
    }, 1000);
  }
  function stopDictation() { if (rec) { try { rec.abort(); } catch (e) {} } }
  micBtn.addEventListener('click', toggleDictation);
  if (!SR) micBtn.title = 'El dictado funciona en Chrome, Edge y Safari';

  // ================= EXPORTAR .SRT =================
  function srtTime(sec) {
    const ms = Math.max(0, Math.round(sec * 1000));
    return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
  }
  function buildSrt() {
    const list = [...cur.markers].sort((a, b) => a.t - b.t);
    const off = cur.srtOffset ? cur.tcStartFrames / cur.fps : 0;
    const frame = 1 / cur.fps;
    const start = (m) => frameOf(m.t) / cur.fps; // inicio exacto del cuadro
    const showBy = authors().length > 1;
    return '﻿' + list.map((m, i) => {
      const s = start(m);
      const next = list[i + 1];
      let end = s + 1;
      if (next && start(next) - frame > s) end = Math.min(end, start(next) - frame);
      if (end - s < 0.2) end = s + 0.2;
      const note = (m.note || '').replace(/\s+/g, ' ').trim();
      const text = `[${CAT[m.cat].name}]${note ? ' ' + note : ''}${showBy && m.by ? ` (${m.by})` : ''}`;
      return `${i + 1}\r\n${srtTime(s + off)} --> ${srtTime(end + off)}\r\n${text}\r\n`;
    }).join('\r\n');
  }
  // .zip mínimo (sin compresión) con un solo archivo
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  function makeZip(name, text) {
    const enc = new TextEncoder();
    const nameB = enc.encode(name), data = enc.encode(text), crc = crc32(data);
    const d = new Date();
    const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const local = new DataView(new ArrayBuffer(30));
    [[0, 0x04034b50, 4], [4, 20, 2], [6, 0x0800, 2], [8, 0, 2], [10, dosTime, 2], [12, dosDate, 2],
     [14, crc, 4], [18, data.length, 4], [22, data.length, 4], [26, nameB.length, 2], [28, 0, 2]]
      .forEach(([o, v, s]) => (s === 4 ? local.setUint32(o, v, true) : local.setUint16(o, v, true)));
    const central = new DataView(new ArrayBuffer(46));
    [[0, 0x02014b50, 4], [4, 20, 2], [6, 20, 2], [8, 0x0800, 2], [10, 0, 2], [12, dosTime, 2], [14, dosDate, 2],
     [16, crc, 4], [20, data.length, 4], [24, data.length, 4], [28, nameB.length, 2], [30, 0, 2], [32, 0, 2],
     [34, 0, 2], [36, 0, 2], [38, 0, 4], [42, 0, 4]]
      .forEach(([o, v, s]) => (s === 4 ? central.setUint32(o, v, true) : central.setUint16(o, v, true)));
    const cdOffset = 30 + nameB.length + data.length;
    const cdSize = 46 + nameB.length;
    const end = new DataView(new ArrayBuffer(22));
    [[0, 0x06054b50, 4], [4, 0, 2], [6, 0, 2], [8, 1, 2], [10, 1, 2], [12, cdSize, 4], [16, cdOffset, 4], [20, 0, 2]]
      .forEach(([o, v, s]) => (s === 4 ? end.setUint32(o, v, true) : end.setUint16(o, v, true)));
    return new Blob([local, nameB, data, central, nameB, end], { type: 'application/zip' });
  }

  // ---------- Entregar archivos ----------
  async function deliverFile(fname, text, mime) {
    if (ARTIFACT) {
      // Dentro de Claude solo se pueden bajar ciertos tipos: el .srt va dentro de un .zip
      const dl = window.claude && window.claude.use ? await window.claude.use('downloads') : null;
      if (!dl) { toast('Esta vista no permite descargar archivos'); return; }
      const isSrt = /\.srt$/i.test(fname);
      try {
        await dl.save(isSrt ? { filename: fname.replace(/\.srt$/i, '.zip'), data: makeZip(fname, text) } : { filename: fname, data: text });
        toast(isSrt ? 'Descargado. Abrí el .zip: adentro está el .srt' : `Descargado ${fname}`);
      } catch (e) {
        if (e && e.code === 'declined') return;
        toast(e && e.code === 'rate_limited' ? 'Esperá un momento y probá de nuevo' : 'No se pudo guardar el archivo');
      }
      return;
    }
    const touch = window.matchMedia('(pointer: coarse)').matches;
    if (touch && navigator.canShare) {
      try {
        const file = new File([text], fname, { type: 'text/plain' });
        if (navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: fname }); return; }
      } catch (e) { if (e && e.name === 'AbortError') return; }
    }
    const url = URL.createObjectURL(new Blob([text], { type: `${mime};charset=utf-8` }));
    const a = el('a');
    a.href = url;
    a.download = fname;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    toast(`Descargado ${fname}`);
  }
  const baseName = () => (cur.name.replace(/\.[^.]+$/, '') || 'video').replace(/[\\/:*?"<>|]+/g, '_');
  function needMarkers() {
    if (cur && cur.markers.length) return true;
    toast('Todavía no hay markers');
    return false;
  }
  function exportSrt() {
    if (!needMarkers()) return;
    persistNow();
    deliverFile(`${baseName()}_markers.srt`, buildSrt(), 'application/x-subrip');
  }
  function exportTxt() {
    if (!needMarkers()) return;
    persistNow();
    deliverFile(`${baseName()}_notas.txt`, buildTxt(), 'text/plain');
  }

  // ---------- Nombre de quien revisa ----------
  const myName = () => String((store.prefs && store.prefs.who) || '').trim();
  function authors() {
    if (!cur) return [];
    const set = [];
    cur.markers.forEach((m) => { if (m.by && !set.includes(m.by)) set.push(m.by); });
    return set;
  }
  // Las notas propias que todavía no tienen autor pasan a tener el nombre actual
  function stampAuthor() {
    const me = myName();
    if (!me || !cur) return;
    let changed = false;
    cur.markers.forEach((m) => { if (!m.by && !m.rx) { m.by = me; changed = true; } });
    if (changed) { persist(); renderList(); }
  }

  // ---------- Reporte de texto ----------
  const fmtDate = (d) => d.toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' }) + ' ' + d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false });
  function buildTxt() {
    const list = [...cur.markers].sort((a, b) => a.t - b.t);
    const by = authors();
    const showBy = by.length > 1;
    const L = [];
    L.push('NOTAS DE REVISIÓN');
    L.push('='.repeat(60));
    L.push(`Video:     ${cur.name}`);
    if (by.length) L.push(`Revisó:    ${by.join(', ')}`);
    L.push(`Fecha:     ${fmtDate(new Date())}`);
    L.push(`Formato:   ${fpsLabel(cur.fps)} fps · TC de inicio ${cur.tcStart}`);
    L.push(`Notas:     ${list.length}`);
    if (cur.driveId) L.push(`Video en Drive: https://drive.google.com/file/d/${cur.driveId}/view`);
    L.push('='.repeat(60));
    L.push('');
    const catW = Math.max(...CATS.map((c) => c.name.length));
    list.forEach((m, i) => {
      const note = (m.note || '').replace(/\s+/g, ' ').trim() || '(sin nota)';
      L.push(`${pad(i + 1)}  ${tcAt(m.t)}  ${CAT[m.cat].name.toUpperCase().padEnd(catW)}  ${note}${showBy && m.by ? `  — ${m.by}` : ''}`);
    });
    L.push('');
    L.push('-'.repeat(60));
    const counts = CATS.map((c) => [c.name, list.filter((m) => m.cat === c.id).length]).filter((x) => x[1]);
    L.push('Resumen: ' + counts.map(([n, k]) => `${k} ${n}`).join(' · '));
    L.push('Hecho con review');
    return '﻿' + L.join('\r\n') + '\r\n';
  }

  // ================= ENVIAR AL EDITOR =================
  const sendEl = $('#send'), whoInput = $('#who-input'), linkBox = $('#link-box'), linkOut = $('#link-out');
  function openSend() {
    if (!cur) return;
    if (!cur.markers.length) { toast('Marcá algo primero: todavía no hay markers'); return; }
    whoInput.value = myName();
    whoInput.closest('.who').classList.remove('need');
    linkBox.hidden = true;
    const n = cur.markers.length;
    $('#send-summary').textContent = `${n} ${n === 1 ? 'nota' : 'notas'} de «${cur.name}»`;
    $('#link-sub').textContent = cur.source === 'drive'
      ? 'El editor lo abre y ve el video con tus notas cargadas'
      : 'Lleva tus notas; el editor tiene que abrir el mismo archivo de video';
    sendEl.hidden = false;
    if (!myName()) setTimeout(() => whoInput.focus(), 50);
  }
  function closeSend() { sendEl.hidden = true; }
  $('#send-btn').addEventListener('click', openSend);
  $('#send-close').addEventListener('click', closeSend);
  sendEl.addEventListener('click', (e) => { if (e.target === sendEl) closeSend(); });
  whoInput.addEventListener('input', () => {
    store.prefs.who = whoInput.value.trim();
    saveStore();
    whoInput.closest('.who').classList.toggle('need', false);
  });
  whoInput.addEventListener('change', stampAuthor);
  function requireName() {
    if (myName()) { stampAuthor(); return true; }
    whoInput.closest('.who').classList.add('need');
    whoInput.focus();
    toast('Escribí tu nombre así el editor sabe de quién son las notas');
    return false;
  }
  sendEl.querySelector('.options').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'srt') { exportSrt(); return; }
    if (!requireName()) return;
    if (act === 'txt') exportTxt();
    else if (act === 'report') { closeSend(); openReport(); }
    else if (act === 'link') shareLink();
  });

  // ---------- El link lleva las notas adentro (comprimidas) ----------
  const b64url = (bytes) => {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  const unb64url = (str) => {
    const s = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  };
  async function pipeBytes(bytes, stream) {
    const res = new Response(new Blob([bytes]).stream().pipeThrough(stream));
    return new Uint8Array(await res.arrayBuffer());
  }
  async function encodeNotes() {
    const me = myName();
    const payload = {
      v: 1, d: cur.driveId || null, n: cur.name, f: cur.fps, s: cur.tcStart, w: me, a: Date.now(),
      m: [...cur.markers].sort((a, b) => a.t - b.t).map((m) => {
        const row = [frameOf(m.t), CATS.findIndex((c) => c.id === m.cat), (m.note || '').trim()];
        if (m.by && m.by !== me) row.push(m.by);
        return row;
      })
    };
    const raw = new TextEncoder().encode(JSON.stringify(payload));
    if ('CompressionStream' in window) {
      try { return 'z' + b64url(await pipeBytes(raw, new CompressionStream('deflate-raw'))); } catch (e) { /* sin compresión */ }
    }
    return 'j' + b64url(raw);
  }
  async function decodeNotes(str) {
    const kind = str[0], body = unb64url(str.slice(1));
    let bytes;
    if (kind === 'z') bytes = await pipeBytes(body, new DecompressionStream('deflate-raw'));
    else if (kind === 'j') bytes = body;
    else throw new Error('formato');
    const p = JSON.parse(new TextDecoder().decode(bytes));
    // Validación: el contenido del link viene de afuera
    const txt = (x, max) => (typeof x === 'string' ? x.slice(0, max) : '');
    if (!p || p.v !== 1 || !Array.isArray(p.m)) throw new Error('formato');
    const fps = FPS_LIST.includes(Number(p.f)) ? Number(p.f) : 24;
    const markers = p.m.slice(0, 2000).filter((r) => Array.isArray(r) && Number.isInteger(r[0]) && r[0] >= 0 && CATS[r[1]])
      .map((r) => ({ frame: r[0], cat: CATS[r[1]].id, note: txt(r[2], 2000), by: txt(r[3], 60) || txt(p.w, 60) }));
    return {
      driveId: typeof p.d === 'string' && /^[\w-]{20,}$/.test(p.d) ? p.d : null,
      name: txt(p.n, 300) || 'video', fps, tcStart: parseTc(p.s, fps) != null ? p.s : '00:00:00:00',
      who: txt(p.w, 60), at: Number(p.a) || null, markers
    };
  }
  async function shareLink() {
    persistNow();
    const enc = await encodeNotes();
    const url = `${location.origin}${location.pathname}${cur.driveId ? `?v=${encodeURIComponent(cur.driveId)}` : ''}#n=${enc}`;
    const tooLong = url.length > 7000;
    const touch = window.matchMedia('(pointer: coarse)').matches;
    const msg = `Notas de ${myName()} sobre «${cur.name}» (${cur.markers.length})`;
    if (touch && navigator.share && !tooLong) {
      try { await navigator.share({ title: msg, text: msg, url }); return; }
      catch (e) { if (e && e.name === 'AbortError') return; }
    }
    linkOut.value = url;
    linkBox.hidden = false;
    let copied = false;
    try { await navigator.clipboard.writeText(url); copied = true; } catch (e) { /* lo copia a mano */ }
    if (!copied) { linkOut.focus(); linkOut.select(); }
    if (tooLong) toast('El link quedó muy largo para algunos chats. Si no llega bien, mandá el reporte .txt o el .srt.');
    else toast(copied ? 'Link copiado. Pegalo en WhatsApp o en un mail.' : 'Copiá el link de abajo');
  }

  // ---------- Recibir notas desde un link ----------
  let pendingImport = null;
  let lastImport = null;
  async function readIncoming() {
    const m = location.hash.match(/[#&]n=([\w-]+)/);
    if (!m) return null;
    try { return await decodeNotes(m[1]); }
    catch (e) { toast('El link de notas está incompleto o dañado. Pedí que te lo manden de nuevo.'); return null; }
  }
  function applyImport(data) {
    const isNew = !store.videos[cur.key] || !(store.videos[cur.key].markers || []).length;
    if (isNew) {
      // Video nuevo para este navegador: usamos el mismo formato que quien revisó
      cur.fps = data.fps; cur.fpsManual = true;
      cur.tcStart = data.tcStart; cur.tcStartFrames = parseTc(data.tcStart, data.fps) || 0;
    }
    let added = 0;
    const half = 0.5 / data.fps;
    data.markers.forEach((x) => {
      const t = (x.frame + 0.5) / data.fps;
      const dup = cur.markers.some((m) => Math.abs(m.t - t) < half + 1e-4 && m.cat === x.cat && (m.note || '') === x.note);
      if (dup) return;
      cur.markers.push({ id: uid(), t, cat: x.cat, note: x.note, by: x.by || undefined, rx: true, created: Date.now() });
      added++;
    });
    sortMarkers();
    persistNow();
    fillSettings();
    renderAll();
    lastImport = { who: data.who, total: data.markers.length, added, at: data.at, name: data.name };
    showReceived();
    history.replaceState(null, '', location.pathname + location.search);
  }
  function showReceived() {
    if (!lastImport) { $('#received').hidden = true; return; }
    const r = lastImport;
    $('#received-title').textContent = `Notas de ${r.who || 'alguien'} · ${r.total} ${r.total === 1 ? 'marker' : 'markers'}`;
    const when = r.at ? ` · enviadas el ${fmtDate(new Date(r.at))}` : '';
    const nameNote = cur && r.name && r.name !== cur.name ? ` · ojo: las notas eran para «${r.name}»` : '';
    $('#received-sub').textContent = (r.added === 0 ? 'Ya las tenías todas' : r.added < r.total ? `${r.added} nuevas, el resto ya las tenías` : 'Ya están en la línea de tiempo') + when + nameNote;
    $('#received').hidden = false;
  }
  $('#received-close').addEventListener('click', () => { $('#received').hidden = true; });
  $('#received').querySelector('.received-actions').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'srt') exportSrt();
    else if (b.dataset.act === 'txt') exportTxt();
    else openReport();
  });

  // ================= REPORTE IMPRIMIBLE =================
  const reportEl = $('#report');
  let reportToken = 0;
  async function openReport() {
    if (!needMarkers()) return;
    const token = ++reportToken;
    const list = [...cur.markers].sort((a, b) => a.t - b.t);
    const by = authors();
    const showBy = by.length > 1;
    const meta = $('#rp-meta');
    meta.replaceChildren();
    const rows = [['Video', cur.name], ['Revisó', by.join(', ') || '—'], ['Fecha', fmtDate(new Date())],
      ['Formato', `${fpsLabel(cur.fps)} fps · TC de inicio ${cur.tcStart}`], ['Notas', String(list.length)]];
    rows.forEach(([k, v]) => meta.append(el('dt', null, k), el('dd', null, v)));
    const body = $('#rp-body');
    body.replaceChildren();
    const imgs = [];
    list.forEach((m) => {
      const tr = el('tr');
      const tdImg = el('td', 'rp-img');
      const img = el('img');
      img.alt = '';
      tdImg.append(img);
      imgs.push([m, img]);
      const cat = el('span', 'rp-cat');
      const dot = el('span', 'dot');
      dot.style.setProperty('--rc', getComputedStyle(document.documentElement).getPropertyValue(`--c-${m.cat}`).trim());
      cat.append(dot, el('span', null, CAT[m.cat].name));
      const note = el('td', 'rp-note', (m.note || '').trim() || 'Sin nota');
      if (showBy && m.by) note.append(el('span', 'rp-by', m.by));
      const tdCat = el('td'); tdCat.append(cat);
      tr.append(tdImg, el('td', 'rp-tc', tcAt(m.t)), tdCat, note);
      body.append(tr);
    });
    const counts = CATS.map((c) => [c.name, list.filter((m) => m.cat === c.id).length]).filter((x) => x[1]);
    $('#rp-foot').textContent = 'Resumen: ' + counts.map(([n, k]) => `${k} ${n}`).join(' · ');
    reportEl.classList.add('no-thumbs');
    reportEl.hidden = false;
    reportEl.scrollTop = 0;
    await makeThumbs(imgs, token);
  }
  // Miniaturas: funcionan con videos locales; con Drive el navegador suele impedir copiar el cuadro
  async function makeThumbs(imgs, token) {
    const status = $('#report-status');
    if (!imgs.length || imgs.length > 120) { status.textContent = ''; return; }
    // Las miniaturas salen de una copia oculta del video: no mueve el que estás mirando.
    // Para Drive se carga en modo "anonymous", que es lo que permite copiar el cuadro.
    const src = video.currentSrc || video.src;
    const cap = document.createElement('video');
    cap.muted = true;
    cap.playsInline = true;
    cap.preload = 'auto';
    if (cur && cur.source === 'drive') cap.crossOrigin = 'anonymous';
    cap.src = src;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const once = (ev, ms) => new Promise((res) => {
      let t = null;
      const done = (ok) => { cap.removeEventListener(ev, onEv); cap.removeEventListener('error', onErr); clearTimeout(t); res(ok); };
      const onEv = () => done(true), onErr = () => done(false);
      cap.addEventListener(ev, onEv);
      cap.addEventListener('error', onErr);
      t = setTimeout(() => done(false), ms);
    });
    let ok = 0;
    try {
      status.textContent = 'Preparando miniaturas…';
      if (cap.readyState < 2 && !(await once('loadeddata', 20000))) throw new Error('no carga');
      for (let i = 0; i < imgs.length; i++) {
        if (token !== reportToken || reportEl.hidden) break;
        status.textContent = `Preparando miniaturas ${i + 1}/${imgs.length}…`;
        const [m, img] = imgs[i];
        const seeked = once('seeked', 8000);
        cap.currentTime = m.t;
        await seeked;
        const w = 320, h = Math.round(w * (cap.videoHeight || 9) / (cap.videoWidth || 16));
        canvas.width = w; canvas.height = h;
        ctx.drawImage(cap, 0, 0, w, h);
        img.src = canvas.toDataURL('image/jpeg', 0.78);
        ok++;
        if (ok === 1) reportEl.classList.remove('no-thumbs');
      }
    } catch (e) {
      if (!ok) reportEl.classList.add('no-thumbs');
    } finally {
      status.textContent = '';
      cap.removeAttribute('src');
      cap.load();
    }
  }
  function closeReport() { reportEl.hidden = true; reportToken++; }
  $('#report-close').addEventListener('click', closeReport);
  $('#report-print').addEventListener('click', () => window.print());

  // ================= TECLADO =================
  document.addEventListener('keydown', (e) => {
    if (review.hidden || !cur) return;
    if (!sendEl.hidden || !reportEl.hidden) {
      if (e.key === 'Escape') { closeSend(); closeReport(); }
      return;
    }
    const tag = (e.target && e.target.tagName) || '';
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag) || (e.target && e.target.isContentEditable)) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && (e.key === 'z' || e.key === 'Z') && !e.shiftKey) { e.preventDefault(); undo(); return; }
    if (mod || e.altKey) return;
    const cat = CATS.find((c) => c.key === e.key);
    if (cat) { e.preventDefault(); addMarker(cat.id); return; }
    switch (e.key) {
      case ' ': case 'k': case 'K':
        // El espacio siempre pausa/reproduce, aunque haya un botón enfocado (evita markers duplicados)
        e.preventDefault(); togglePlay(); break;
      case 'ArrowLeft':
        e.preventDefault(); if (e.shiftKey) seekTo(video.currentTime - 5); else stepFrames(-1); break;
      case 'ArrowRight':
        e.preventDefault(); if (e.shiftKey) seekTo(video.currentTime + 5); else stepFrames(1); break;
      case ',': stepFrames(-1); break;
      case '.': stepFrames(1); break;
      case 'j': case 'J': seekTo(video.currentTime - 5); break;
      case 'l': case 'L': if (video.paused) togglePlay(); break;
      case 'ArrowUp': e.preventDefault(); stepMarker(-1); break;
      case 'ArrowDown': e.preventDefault(); stepMarker(1); break;
      case 'Enter': case 'n': case 'N':
        if (tag === 'BUTTON' && e.key === 'Enter') return;
        e.preventDefault(); focusNote(); break;
      case 'r': case 'R': e.preventDefault(); toggleDictation(); break;
      case 'h': case 'H': toggleList(); break;
      case 'Backspace': case 'Delete':
        if (selectedId) { e.preventDefault(); deleteMarker(selectedId); } break;
      case 'Escape':
        if (!settings.hidden) { settings.hidden = true; settingsBtn.setAttribute('aria-expanded', 'false'); }
        break;
    }
  });

  // ================= INICIO DE LA APP =================
  renderRecents();
  if (ARTIFACT) {
    driveLink.disabled = true;
    driveBtn.disabled = true;
    driveLink.placeholder = 'Disponible en la versión publicada';
    setHint('En esta versión de prueba solo se abren videos de tu dispositivo. Drive y el dictado funcionan en la versión publicada en GitHub.');
    micBtn.hidden = true;
  } else if (!API_KEY) setHint('Para abrir links de Drive falta configurar la clave en config.js (ver LEEME).');
  // Si llega otro link de notas con la app ya abierta, se carga de nuevo para recibirlo
  window.addEventListener('hashchange', () => { if (/[#&]n=/.test(location.hash)) { persistNow(); location.reload(); } });
  (async () => {
    const incoming = await readIncoming();
    const startId = new URLSearchParams(location.search).get('v') || (incoming && incoming.driveId);
    if (incoming) {
      pendingImport = incoming;
      const n = incoming.markers.length;
      $('#incoming-text').textContent = incoming.driveId
        ? `Recibiste ${n} ${n === 1 ? 'nota' : 'notas'} de ${incoming.who || 'alguien'} para «${incoming.name}». Abriendo el video…`
        : `Recibiste ${n} ${n === 1 ? 'nota' : 'notas'} de ${incoming.who || 'alguien'} para «${incoming.name}». Abrí ese archivo de video para verlas en la línea de tiempo.`;
      $('#incoming').hidden = false;
    }
    if (startId) await openDrive(startId);
  })();

  if (!ARTIFACT && 'serviceWorker' in navigator && location.protocol === 'https:') {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }

  // Para pruebas
  window.__review = { buildSrt: () => cur && buildSrt(), buildTxt: () => cur && buildTxt(), encodeNotes: () => cur && encodeNotes(), state: () => cur, makeZip };
})();
