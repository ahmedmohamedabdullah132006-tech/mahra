import './styles.css';
import { db, auth, ADMIN_EMAIL } from './firebase.js';
import { DAILY_MESSAGES, todayMessage } from './messages.js';
import {
  collection, doc, addDoc,
  onSnapshot, serverTimestamp,
} from 'firebase/firestore';
import { onAuthStateChanged } from 'firebase/auth';
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { markContentUpdated } from './updates.js';
import { randomCaption, captionForIndex } from './captions.js';
import { VIDEOS } from './videos.js';

// ---------- helpers ----------
// NOTE: this is the visitor app. It contains NO admin login UI and no admin
// panel. Admin work happens on the separate admin page (admin.html).
// The only admin-related state here is a boolean used to tag visits and
// photos ("ahmed" when the admin is signed in, else "mahra").
const $ = (id) => document.getElementById(id);

let isAdmin = false;
let remoteMessages = new Map(); // dayNumber -> text
let poemsCache = [];
let photosCache = [];

// Read-receipt buttons visibility state. There are TWO buttons under
// today's message, one per person, and each is shown ONLY to its owner:
// Mahra's ("سجّلي قراءة الرسالة") for a non-admin visitor, Ahmed's
// ("سجّل قراءتي") for the admin. Neither is shown while identity is
// still being determined (see resolveReadButton()). A read can never be
// recorded for the wrong person.
let readButtonAdmin = false;
let readButtonResolved = false;
let readButtonResolveStarted = false;

// Session state only (drives visit/photo tagging, never any admin UI).
onAuthStateChanged(auth, (user) => {
  isAdmin = !!user && (user.email || '').toLowerCase() === ADMIN_EMAIL;
  // Late admin session restore: switch to Ahmed's own read button even
  // if Mahra's was briefly shown while Auth was still settling.
  if (isAdmin) {
    readButtonAdmin = true;
    readButtonResolved = true;
    updateReadButton();
  }
});

// ---------- navigation ----------
const navButtons = [...document.querySelectorAll('.bottom-nav button')];
// The section currently on screen; 'messages' is the default view on load.
let currentSection = 'messages';
const SECTION_VIEWS = ['messages', 'poems', 'photos', 'videos'];
function showView(name) {
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  const el = $('view-' + name);
  if (el) el.classList.add('active');
  navButtons.forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  window.scrollTo({ top: 0 });
  // Opening the section with a pending update marks it as seen.
  if (pendingUpdate && KIND_VIEW[pendingUpdate.kind] === name) markUpdateSeen();
  // A real section change counts as a visit to the new section (tapping
  // the already-active tab does not log again).
  if (SECTION_VIEWS.includes(name) && name !== currentSection) {
    currentSection = name;
    logSectionVisit(name);
  }
}
navButtons.forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));

// ---------- daily message ----------
function renderToday() {
  const now = new Date();
  const { index, dayNumber, total, text } = todayMessage(now);
  const remote = remoteMessages.get(dayNumber);
  const finalText = remote || text;
  $('todayDate').textContent = new Intl.DateTimeFormat('ar-EG', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  }).format(now);
  $('dayNumber').textContent = `اليوم ${dayNumber}`;
  $('todayMessage').textContent = finalText;
  $('messageSource').textContent = '';
  updateReadButton();
  return { dayNumber, finalText, index };
}

function listenDailyMessages() {
  try {
    onSnapshot(collection(db, 'daily_messages'), (snap) => {
      remoteMessages = new Map();
      snap.forEach((d) => {
        const data = d.data();
        const day = data.day || parseInt(String(d.id).replace('day-', ''), 10);
        if (day >= 1 && day <= 100 && data.text) remoteMessages.set(day, data.text);
      });
      renderToday();
    }, () => renderToday());
  } catch {
    renderToday();
  }
}

// ---------- read receipts (visitor taps, admin sees the list) ----------
function cairoDateString(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d);
}
const readKeyFor = (dateStr) => `mahra_read_${dateStr}`;
// Ahmed's own key — deliberately different from Mahra's, so his earlier
// test tap (doc deleted, key possibly still set on his device) can never
// block his new button.
const readKeyAhmedFor = (dateStr) => `mahra_read_ahmed_${dateStr}`;

// Resolve which read-receipt button may be shown. Same pattern as
// logSectionVisit(): the admin-device flag is checked synchronously, Auth state
// is awaited with the ~1.5s fallback. While undecided NEITHER button is
// shown; once resolved, exactly one appears — Ahmed's for the admin,
// Mahra's for everyone else. Once resolved as admin, Mahra's button never
// shows again.
function resolveReadButton() {
  if (readButtonResolveStarted) return;
  readButtonResolveStarted = true;
  if (isAdminDevice()) {
    readButtonAdmin = true;
    readButtonResolved = true;
    updateReadButton();
    return;
  }
  try {
    if (isAdminUser(auth.currentUser)) {
      readButtonAdmin = true;
      readButtonResolved = true;
      updateReadButton();
      return;
    }
    let unsub = null;
    const timer = setTimeout(() => {
      if (unsub) { unsub(); unsub = null; }
      if (isAdminUser(auth.currentUser) || isAdminDevice()) {
        readButtonAdmin = true;
      }
      readButtonResolved = true;
      updateReadButton();
    }, 1500);
    unsub = onAuthStateChanged(auth, (user) => {
      if (isAdminUser(user)) {
        clearTimeout(timer);
        if (unsub) { unsub(); unsub = null; }
        readButtonAdmin = true;
        readButtonResolved = true;
        updateReadButton();
      }
      // Signed out so far: keep waiting for the timeout — the session may
      // still be restoring. A genuine visitor gets the button then.
    });
  } catch {
    readButtonResolved = true;
    updateReadButton();
  }
}

function updateReadButton() {
  const btn = $('markReadBtn');
  const done = $('readDoneMsg');
  const btnAhmed = $('markReadAhmedBtn');
  const doneAhmed = $('readDoneAhmedMsg');
  if (!btn || !done || !btnAhmed || !doneAhmed) return;
  // Still deciding who the visitor is: NEITHER button is shown.
  if (!readButtonResolved) {
    btn.classList.add('hidden');
    done.classList.add('hidden');
    btnAhmed.classList.add('hidden');
    doneAhmed.classList.add('hidden');
    return;
  }
  if (readButtonAdmin) {
    // Ahmed's own button only — Mahra's stays hidden.
    let recorded = false;
    try { recorded = !!localStorage.getItem(readKeyAhmedFor(cairoDateString())); } catch { /* ignore */ }
    btnAhmed.classList.toggle('hidden', recorded);
    doneAhmed.classList.toggle('hidden', !recorded);
    btn.classList.add('hidden');
    done.classList.add('hidden');
    return;
  }
  // Mahra's button only — Ahmed's stays hidden.
  let recorded = false;
  try { recorded = !!localStorage.getItem(readKeyFor(cairoDateString())); } catch { /* ignore */ }
  btn.classList.toggle('hidden', recorded);
  done.classList.toggle('hidden', !recorded);
  btnAhmed.classList.add('hidden');
  doneAhmed.classList.add('hidden');
}

$('markReadBtn').addEventListener('click', async () => {
  const btn = $('markReadBtn');
  // Belt-and-braces: this button belongs to Mahra only — never write
  // a read if this is the admin.
  if (readButtonAdmin || isAdminDevice() || isAdminUser(auth.currentUser)) return;
  const { dayNumber } = todayMessage(new Date());
  const dateStr = cairoDateString();
  btn.disabled = true;
  try {
    await addDoc(collection(db, 'message_reads'), {
      at: serverTimestamp(), day: dayNumber, date: dateStr, who: 'mahra',
    });
    try { localStorage.setItem(readKeyFor(dateStr), '1'); } catch { /* ignore */ }
  } catch { /* silent — rules may block until they are opened for message_reads */ }
  updateReadButton();
  btn.disabled = false;
});

$('markReadAhmedBtn').addEventListener('click', async () => {
  const btn = $('markReadAhmedBtn');
  // Belt-and-braces: this button belongs to Ahmed only — never write
  // a read if this is not the admin.
  if (!readButtonAdmin && !isAdminDevice() && !isAdminUser(auth.currentUser)) return;
  const { dayNumber } = todayMessage(new Date());
  const dateStr = cairoDateString();
  btn.disabled = true;
  try {
    await addDoc(collection(db, 'message_reads'), {
      at: serverTimestamp(), day: dayNumber, date: dateStr, who: 'ahmed',
    });
    try { localStorage.setItem(readKeyAhmedFor(dateStr), '1'); } catch { /* ignore */ }
  } catch { /* silent — rules may block until they are opened for message_reads */ }
  updateReadButton();
  btn.disabled = false;
});

// ---------- poems (read-only for visitors) ----------
// Writings ACCUMULATE: every writing is its own Firestore document and is
// never replaced by a newer one. The date shown is the original createdAt,
// falling back to updatedAt when createdAt is missing.
function poemDateText(p) {
  const t = p.createdAt || p.updatedAt;
  return t && t.toDate ? t.toDate().toLocaleDateString('ar-EG') : '';
}

function renderPoems() {
  const list = $('poemsList');
  if (!poemsCache.length) {
    list.innerHTML = '<div class="empty">لسه مفيش كتابات…<br/>أول حاجة هيكتبها أحمد هتظهر هنا.</div>';
    return;
  }
  list.innerHTML = '';
  poemsCache.forEach((p) => {
    const div = document.createElement('div');
    div.className = 'card poem';
    div.style.padding = '16px';
    div.style.marginTop = '12px';
    const title = document.createElement('h3');
    title.textContent = p.title || 'كتابة';
    const body = document.createElement('p');
    body.textContent = p.text || '';
    const meta = document.createElement('div');
    meta.className = 'meta';
    const dateText = poemDateText(p);
    meta.textContent = dateText ? '📅 ' + dateText : '';
    div.append(title, body, meta);
    list.appendChild(div);
  });
}

function listenPoems() {
  try {
    onSnapshot(collection(db, 'poems'), (snap) => {
      poemsCache = [];
      snap.forEach((d) => poemsCache.push({ id: d.id, ...d.data() }));
      poemsCache.sort((a, b) => {
        const ta = a.createdAt?.toMillis ? a.createdAt.toMillis() : 0;
        const tb = b.createdAt?.toMillis ? b.createdAt.toMillis() : 0;
        return tb - ta;
      });
      renderPoems();
    }, () => renderPoems());
  } catch {
    renderPoems();
  }
}

// ---------- photos ----------
// Resolve the displayable image for a photo doc: Storage download URL or
// the data-URL fallback stored in `imageData`.
const photoSrc = (p) => p.url || p.imageData || '';
const photoDate = (p) => {
  const t = p.at || p.createdAt;
  return t && t.toDate ? t.toDate() : null;
};

function renderPhotos() {
  const grid = $('photosGrid');
  const empty = $('photosEmpty');
  grid.innerHTML = '';
  let shown = 0;
  photosCache.forEach((p, i) => {
    const src = photoSrc(p);
    if (!src) return;
    // Every photo shows a dua under it: the stored `caption` when
    // present, otherwise a deterministic pick by gallery position so
    // older photos (added before captions) still get one.
    const caption = (p.caption || '').trim() || captionForIndex(i);
    const fig = document.createElement('figure');
    fig.className = 'photo-item';
    const img = document.createElement('img');
    img.src = src;
    img.alt = 'صورة';
    img.loading = 'lazy';
    const cap = document.createElement('figcaption');
    cap.className = 'photo-caption';
    cap.textContent = caption;
    fig.append(img, cap);
    img.onclick = () => {
      $('photoModalImg').src = src;
      $('photoModalCaption').textContent = caption;
      const d = photoDate(p);
      $('photoModalMeta').textContent =
        (p.addedBy || (p.by === 'ahmed' ? 'أحمد (الأدمن)' : 'مهرة')) +
        (d ? ' — ' + d.toLocaleDateString('ar-EG') : '');
      $('photoModal').classList.remove('hidden');
    };
    grid.appendChild(fig);
    shown += 1;
  });
  empty.classList.toggle('hidden', shown > 0);
}

function listenPhotos() {
  try {
    onSnapshot(collection(db, 'photos'), (snap) => {
      photosCache = [];
      snap.forEach((d) => photosCache.push({ id: d.id, ...d.data() }));
      photosCache.sort((a, b) => {
        const tOf = (d) => {
          const t = d.at || d.createdAt;
          return t && t.toMillis ? t.toMillis() : 0;
        };
        return tOf(b) - tOf(a);
      });
      renderPhotos();
    }, () => renderPhotos());
  } catch {
    renderPhotos();
  }
}

// Downscale to max 1280px on the longest side, JPEG quality ~0.82, so
// uploads stay small and the Firestore data-URL fallback stays under the
// 1 MB document limit.
function downscaleImage(file, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const max = 1280;
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('تعذّر تجهيز الصورة'))), 'image/jpeg', quality);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('تعذّر قراءة الصورة')); };
    img.src = url;
  });
}

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('تعذّر تجهيز الصورة'));
    reader.readAsDataURL(blob);
  });
}

// Add photo — open to BOTH the admin (Ahmed, signed in) and the visitor
// (Mahra, no login). There is no auth gate here on purpose.
$('photoInput').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const status = $('photoStatus');
  const label = $('photoAddLabel');
  if (!file.type || !file.type.startsWith('image/')) {
    status.textContent = 'اختاري ملف صورة من فضلك.';
    return;
  }
  const setUploading = (on) => {
    if (!label) return;
    label.classList.toggle('uploading', on);
    label.textContent = on ? 'جارٍ رفع الصورة…' : '📷 إضافة صورة';
  };
  setUploading(true);
  status.textContent = 'جارٍ رفع الصورة…';
  const by = isAdmin ? 'ahmed' : 'mahra';
  const addedBy = isAdmin ? 'أحمد (الأدمن)' : 'مهرة';
  try {
    const blob = await downscaleImage(file, 0.82);
    const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
    // A dua is picked automatically for the photo — the uploader
    // types nothing. It rides in `base`, so BOTH upload paths (Storage
    // URL and the data-URL fallback) store it in the photo doc.
    const base = { at: serverTimestamp(), createdAt: serverTimestamp(), by, addedBy, caption: randomCaption() };
    let docData;
    try {
      const storageRef = ref(storage, `photos/${name}`);
      await uploadBytes(storageRef, blob, { contentType: 'image/jpeg' });
      const url = await getDownloadURL(storageRef);
      docData = { ...base, url, storedAs: 'storage' };
    } catch (storageErr) {
      // Fallback: Storage unavailable / rules block the upload — keep the
      // photo as a data URL inside the Firestore doc so it still appears
      // in the gallery. Re-encode smaller if needed to stay under the
      // Firestore 1 MB document limit.
      let dataUrl = await blobToDataURL(blob);
      for (const q of [0.7, 0.55]) {
        if (dataUrl.length <= 900000) break;
        dataUrl = await blobToDataURL(await downscaleImage(file, q));
      }
      if (dataUrl.length > 950000) throw new Error('الصورة كبيرة جدًا حتى بعد التصغير، جرّبي صورة أصغر.');
      docData = { ...base, imageData: dataUrl, storedAs: 'dataUrl' };
    }
    await addDoc(collection(db, 'photos'), docData);
    markContentUpdated('photo', 'صورة جديدة في الألبوم');
    status.textContent = docData.storedAs === 'storage'
      ? 'تمت إضافة الصورة بنجاح ✨'
      : 'تمت إضافة الصورة بنجاح ✨ (حُفظت داخل قاعدة البيانات لأن التخزين السحابي غير متاح حاليًا)';
  } catch (err) {
    status.textContent = 'تعذّر إضافة الصورة: ' + (err.message || err);
  } finally {
    setUploading(false);
  }
});

$('photoModalClose').addEventListener('click', () => $('photoModal').classList.add('hidden'));
$('photoModal').addEventListener('click', (e) => {
  if (e.target === $('photoModal')) $('photoModal').classList.add('hidden');
});

// ---------- videos (bundled files, no links, no Firestore) ----------
// Videos are FILES bundled inside the app (public/videos/), listed in
// src/videos.js. Ahmed rejected video links entirely (no YouTube, no
// links), so there is NO add-video form here and NO Firestore `videos`
// collection: when Ahmed sends a video in chat, the file goes into
// public/videos/ and one entry is added to videos.js, then the app is
// pushed. The list starts empty and the gallery handles that gracefully.
// The section still logs a 'videos' section visit like the other
// sections (see SECTION_VIEWS above).
function renderVideos() {
  const list = $('videosList');
  const empty = $('videosEmpty');
  list.innerHTML = '';
  let shown = 0;
  VIDEOS.forEach((v) => {
    const file = (v.file || '').trim();
    if (!file) return;
    const item = document.createElement('div');
    item.className = 'video-item';
    const video = document.createElement('video');
    video.className = 'video-player';
    // BASE_URL is the Vite base ('/mahra/' in production, '/' in dev),
    // so the bundled file resolves under the deployed site.
    video.src = import.meta.env.BASE_URL + file;
    video.controls = true;
    video.preload = 'metadata';
    item.appendChild(video);
    if ((v.title || '').trim()) {
      const t = document.createElement('h3');
      t.className = 'video-title';
      t.textContent = v.title.trim();
      item.appendChild(t);
    }
    list.appendChild(item);
    shown += 1;
  });
  empty.classList.toggle('hidden', shown > 0);
}

// ---------- visit logging ----------
// Counting rules (per Ahmed) — the tap itself IS the registration:
// - NO visit is logged on app load anymore.
// - Enter button ("ادخلي ♡") on the welcome screen = MAHRA's registration:
//   one visit {who: 'mahra'} is written when she taps it (see
//   dismissWelcome() below). It always records 'mahra', no identity check.
// - Double-tap on the small "صُنع بحب وهدوء" text at the bottom of the
//   welcome screen = AHMED's registration: one visit {who: 'ahmed'} is
//   written, then the MAIN page opens (not the admin page).
// - Ahmed's visit also counts when he enters through the footer of the
//   main app (triple-tap → admin page): see logAdminEntry() below.
// A single `welcomeDismissed` flag (plus disabling the enter button after
// the first tap) guarantees exactly one visit per load. Writes fail
// silently if Firestore rules block them.
const isAdminDevice = () => {
  try { return localStorage.getItem('mahra_admin_device') === '1'; } catch { return false; }
};
const isAdminUser = (user) => !!user && (user.email || '').toLowerCase() === ADMIN_EMAIL;

// ---------- section visits (Mahra only, shown in the VIP box) ----------
// Every time Mahra opens a section, one doc is written to `section_visits`
// {at, who: 'mahra', section}. The admin is skipped entirely: the device
// flag is checked synchronously, and Auth state is awaited with the ~1.5s
// fallback, so the admin's opens are never mis-logged as Mahra's. Writes fail silently if the Firestore
// rules for `section_visits` are not published yet, and never block
// navigation or the app.
function logSectionVisit(section) {
  if (!SECTION_VIEWS.includes(section)) return;
  if (isAdminDevice()) return; // admin device — never log
  const write = () => {
    try {
      addDoc(collection(db, 'section_visits'), {
        at: serverTimestamp(),
        who: 'mahra',
        section,
      }).catch(() => {});
    } catch { /* silent */ }
  };
  try {
    if (isAdminUser(auth.currentUser)) return; // admin signed in — never log
    let unsub = null;
    const timer = setTimeout(() => {
      if (unsub) { unsub(); unsub = null; }
      if (isAdminUser(auth.currentUser) || isAdminDevice()) return;
      write();
    }, 1500);
    unsub = onAuthStateChanged(auth, (user) => {
      if (isAdminUser(user)) {
        clearTimeout(timer);
        if (unsub) { unsub(); unsub = null; }
      }
      // Signed out so far: keep waiting for the timeout — the session may
      // still be restoring. A genuine visitor is logged as 'mahra' then.
    });
  } catch {
    write();
  }
}

// ---------- what's new alerts ----------
const LAST_SEEN_KEY = 'mahra_last_seen';
const KIND_VIEW = { poem: 'poems', photo: 'photos', message: 'messages' };
let pendingUpdate = null; // { ms, kind, label }

function markUpdateSeen() {
  if (!pendingUpdate) return;
  try { localStorage.setItem(LAST_SEEN_KEY, String(pendingUpdate.ms)); } catch { /* ignore */ }
  pendingUpdate = null;
  $('whatsNewBanner').classList.add('hidden');
  ['messages', 'poems', 'photos', 'videos'].forEach((v) => {
    const dot = $('dot-' + v);
    if (dot) dot.classList.add('hidden');
  });
}

function checkUpdate(data) {
  const ms = data && data.updatedAt && data.updatedAt.toMillis ? data.updatedAt.toMillis() : 0;
  if (!ms) return;
  let lastSeen = 0;
  try { lastSeen = parseInt(localStorage.getItem(LAST_SEEN_KEY) || '0', 10) || 0; } catch { /* ignore */ }
  if (ms <= lastSeen) {
    pendingUpdate = null;
    $('whatsNewBanner').classList.add('hidden');
    return;
  }
  pendingUpdate = { ms, kind: data.kind || 'message', label: data.label || 'فيه حاجة جديدة' };
  $('whatsNewLabel').textContent = pendingUpdate.label;
  $('whatsNewBanner').classList.remove('hidden');
  const view = KIND_VIEW[pendingUpdate.kind] || 'messages';
  ['messages', 'poems', 'photos', 'videos'].forEach((v) => {
    const dot = $('dot-' + v);
    if (dot) dot.classList.toggle('hidden', v !== view);
  });
}

function listenUpdates() {
  try {
    onSnapshot(doc(db, 'meta', 'updates'), (snap) => {
      if (!snap.exists()) return;
      checkUpdate(snap.data());
    }, () => {});
  } catch { /* silent */ }
}

$('whatsNewBanner').addEventListener('click', (e) => {
  if (e.target && e.target.id === 'whatsNewClose') return;
  const view = pendingUpdate ? (KIND_VIEW[pendingUpdate.kind] || 'messages') : 'messages';
  markUpdateSeen();
  showView(view);
});
$('whatsNewClose').addEventListener('click', (e) => {
  e.stopPropagation();
  markUpdateSeen();
});

// ---------- discreet admin entry ----------
// Triple-tap on the small footer text opens the separate admin page.
// No visible button, no hint — nothing a visitor would notice or reach
// by accident. Entering through the footer is one of two ways an Ahmed
// visit is counted (the other is the double-tap on the welcome screen's
// small "صُنع بحب وهدوء" text): one visit {who: 'ahmed'} is written before
// navigating (fire-and-forget — navigation happens as soon as the write
// settles, or after ~400ms at most, and never blocks on failure).
// A burst of taps within 10s of a logged entry still navigates but does
// not double-count. No visit logging lives in admin.js itself.
let footerTaps = 0;
let footerTimer = null;
let lastAdminEntryAt = 0;
function logAdminEntry() {
  let navigated = false;
  const go = () => {
    if (!navigated) { navigated = true; window.location.href = './admin.html'; }
  };
  if (Date.now() - lastAdminEntryAt < 10000) { go(); return; }
  lastAdminEntryAt = Date.now();
  try {
    addDoc(collection(db, 'visits'), {
      at: serverTimestamp(),
      who: 'ahmed',
      ua: (navigator.userAgent || '').slice(0, 120),
    }).catch(() => {}).finally(go);
    setTimeout(go, 400);
  } catch {
    go();
  }
}
const footerEl = $('appFooter');
if (footerEl) {
  footerEl.addEventListener('click', () => {
    footerTaps += 1;
    clearTimeout(footerTimer);
    footerTimer = setTimeout(() => { footerTaps = 0; }, 2000);
    if (footerTaps >= 3) {
      footerTaps = 0;
      logAdminEntry();
    }
  });
}

// ---------- welcome screen ----------
// Full-screen overlay shown on every app load, before the main page.
// The tap itself IS the registration — no visit is logged on app load:
//  - Enter button ("ادخلي ♡") = MAHRA's registration: one visit
//    {who: 'mahra'} is written (fail-silent), then the overlay fades away
//    and the main app is shown. It always records 'mahra', no identity
//    check — this is Mahra's path.
//  - Double-tap on the small "صُنع بحب وهدوء" text at the bottom of the
//    overlay = AHMED's registration: one visit {who: 'ahmed'} is written
//    (fail-silent), then the overlay fades away and the MAIN page is
//    shown (not the admin page). A deliberate admin gesture, so it
//    records 'ahmed' directly, no identity check.
// A single `welcomeDismissed` flag (plus disabling the enter button after
// the first tap) guarantees exactly one visit per load; the two paths are
// mutually exclusive — once dismissed, nothing more is logged from here.
// The default 'messages' section visit is logged once on dismiss, when
// she actually enters the main page. The overlay stays dismissed until
// the next app load (a reload shows it again).
let welcomeDismissed = false;
const welcomeOverlay = $('welcomeOverlay');
const welcomeEnterBtn = $('welcomeEnterBtn');
const welcomeCredit = $('welcomeCredit');
function dismissWelcome(who) {
  if (welcomeDismissed) return;
  welcomeDismissed = true;
  if (welcomeEnterBtn) welcomeEnterBtn.disabled = true;
  try {
    addDoc(collection(db, 'visits'), {
      at: serverTimestamp(),
      who,
      ua: (navigator.userAgent || '').slice(0, 120),
    }).catch(() => {});
  } catch { /* silent */ }
  logSectionVisit('messages'); // default section counts once, on entry
  if (welcomeOverlay) {
    welcomeOverlay.classList.add('fading');
    setTimeout(() => { welcomeOverlay.classList.add('hidden'); }, 500);
  }
}
if (welcomeOverlay && welcomeEnterBtn) {
  welcomeEnterBtn.addEventListener('click', () => dismissWelcome('mahra'));
}
let welcomeCreditTaps = 0;
let welcomeCreditTimer = null;
if (welcomeOverlay && welcomeCredit) {
  welcomeCredit.addEventListener('click', () => {
    welcomeCreditTaps += 1;
    clearTimeout(welcomeCreditTimer);
    welcomeCreditTimer = setTimeout(() => { welcomeCreditTaps = 0; }, 2000);
    if (welcomeCreditTaps >= 2) {
      welcomeCreditTaps = 0;
      dismissWelcome('ahmed');
    }
  });
}

// ---------- boot ----------
renderToday();
resolveReadButton(); // start the admin check for the read-receipt button
listenDailyMessages();
listenPoems();
listenPhotos();
renderVideos(); // bundled list (src/videos.js) — static, no listener needed
// No visit is logged here: the welcome-screen tap IS the registration
// (see dismissWelcome() above), and the default 'messages' section visit
// is logged when the overlay is dismissed.
listenUpdates();

// PWA service worker (best-effort, only when served over http)
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}
