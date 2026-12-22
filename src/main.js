import './styles.css';
import { db, auth, ADMIN_EMAIL } from './firebase.js';
import { DAILY_MESSAGES, todayMessage } from './messages.js';
import {
  collection, doc, addDoc, setDoc, getDoc, increment,
  onSnapshot, serverTimestamp,
} from 'firebase/firestore';
import { onAuthStateChanged } from 'firebase/auth';
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { markContentUpdated } from './updates.js';
import { randomCaption, captionForIndex } from './captions.js';
import { initThemes } from './themes.js';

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
  if (lastPushToken) registerPushToken(lastPushToken);
});

// ---------- navigation ----------
const navButtons = [...document.querySelectorAll('.bottom-nav button')];
// The section currently on screen; 'messages' is the default view on load.
let currentSection = 'messages';
const SECTION_VIEWS = ['messages', 'garden', 'photos', 'themes'];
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
  if (!list) return;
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
      updateWelcomePhoto();
      if (window.__puzzleRefresh) window.__puzzleRefresh();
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

// ---------- visit logging ----------
// Counting rules (per Ahmed) — the tap itself IS the registration:
// - NO visit is logged on app load anymore.
// - Enter button ("ادخلي ♡") on the welcome screen = ALAA's registration:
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
const KIND_VIEW = { photo: 'photos', message: 'messages', bouquet: 'garden' };
let pendingUpdate = null; // { ms, kind, label }

function markUpdateSeen() {
  if (!pendingUpdate) return;
  try { localStorage.setItem(LAST_SEEN_KEY, String(pendingUpdate.ms)); } catch { /* ignore */ }
  pendingUpdate = null;
  $('whatsNewBanner').classList.add('hidden');
  ['messages', 'photos'].forEach((v) => {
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
  ['messages', 'photos'].forEach((v) => {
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

// ---------- push notifications (FCM) ----------
// The native v2.0.0 wrapper hands its FCM token to this page through
// window.__mahraFcmToken(token) (and through the MahraApp JS
// bridge). The token is written to Firestore collection `push_tokens`
// (doc id = the token) with a `who` field — 'ahmed' when this device
// belongs to the admin (admin-device flag or a signed-in admin user),
// 'mahra' otherwise — so the Apps Script sender can notify the OTHER
// person only. Writes fail silently when the push_tokens rule is not
// published yet; the token is re-sent on every app start, so a missed
// write is healed by the next open.
let lastPushToken = '';
let lastPushWho = '';
async function registerPushToken(token) {
  if (!token || typeof token !== 'string') return;
  const who = (isAdminDevice() || isAdminUser(auth.currentUser)) ? 'ahmed' : 'mahra';
  if (token === lastPushToken && who === lastPushWho) return; // already stored
  try {
    await setDoc(doc(db, 'push_tokens', token), {
      token, who, platform: 'android',
      // createdAt refreshes on re-register (merge) — effectively "last
      // seen with this token"; routing only needs token/who/updatedAt.
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }, { merge: true });
    lastPushToken = token;
    lastPushWho = who;
  } catch { /* silent — push_tokens rule may not be published yet */ }
}
window.__mahraFcmToken = (token) => { registerPushToken(token); };

// Ask the native wrapper for its token (v2.0 only; v1.5 has no bridge).
// Called at boot and again after identity resolves, because `who`
// depends on the admin check.
function requestPushToken() {
  try {
    const bridge = window.MahraApp;
    if (!bridge) return;
    const cached = typeof bridge.getToken === 'function' ? bridge.getToken() : '';
    if (cached) registerPushToken(cached);
    if (typeof bridge.requestToken === 'function') bridge.requestToken();
  } catch { /* not a native wrapper */ }
}

// ---------- in-app update banner (old wrapper → v2.0) ----------
// The old v1.0 wrapper has no FCM and no self-update. When the live site
// runs inside it, show a one-tap banner to download the new APK.
// Detection: a WebView UA contains "wv"; the v2.0.0 wrapper adds the
// "MahraApp/2.0" marker (regular browsers have no "wv" at all).
// The banner appears ONLY when the APK file actually exists on the site
// (HEAD check) — it must never ship before the APK does. Dismissible
// per version. NOTE: in the OLD v1.5 wrapper the tap does nothing —
// v1.0 has no DownloadListener, so WebView drops the download silently.
// The button works in Chrome and in v2.0+ wrappers. The reliable path
// for Mahra is Ahmed sending her the APK file once, as he did for v1.0.
const UPDATE_VERSION = '2.0.0';
const UPDATE_APK_URL = './app/Mø7rtÿ-v2.1.0.apk';
const UPDATE_DISMISS_KEY = 'mahra_update_dismissed_' + UPDATE_VERSION;
function maybeShowUpdateBanner() {
  try {
    const ua = navigator.userAgent || '';
    const inOldWrapper = /wv/.test(ua) && !/MahraApp\//.test(ua);
    if (!inOldWrapper) return;
    if (localStorage.getItem(UPDATE_DISMISS_KEY)) return;
    fetch(UPDATE_APK_URL, { method: 'HEAD' }).then((r) => {
      if (r && r.ok) $('updateBanner').classList.remove('hidden');
    }).catch(() => {});
  } catch { /* silent */ }
}
$('updateBannerClose').addEventListener('click', (e) => {
  e.stopPropagation();
  try { localStorage.setItem(UPDATE_DISMISS_KEY, '1'); } catch { /* ignore */ }
  $('updateBanner').classList.add('hidden');
});

// ---------- entry music ----------
// Song clip (public/audio/entry.mp3) starts on the welcome-screen tap
// (browsers block sound autoplay before a user gesture). Small floating
// button toggles it; muting is remembered per device.
let entryAudio = null;
let entryMusicBtn = null;
let entryMusicStarted = false;
function updateMusicBtn() {
  if (!entryMusicBtn) return;
  const playing = entryAudio && !entryAudio.paused;
  entryMusicBtn.textContent = playing ? '🔊' : '🔇';
  entryMusicBtn.setAttribute('aria-label', playing ? 'كتم الأغنية' : 'تشغيل الأغنية');
}
function startEntryMusic() {
  if (window.__APP_LOCKED__) return; // temp lock: no entry song behind lock overlay
  try {
    if (!entryAudio) {
      entryAudio = new Audio(import.meta.env.BASE_URL + 'audio/entry.mp3');
      entryAudio.preload = 'auto';
      entryAudio.addEventListener('play', updateMusicBtn);
      entryAudio.addEventListener('pause', updateMusicBtn);
      entryAudio.addEventListener('ended', updateMusicBtn);
    }
    if (!entryMusicBtn) {
      entryMusicBtn = document.createElement('button');
      entryMusicBtn.id = 'musicToggleBtn';
      entryMusicBtn.type = 'button';
      entryMusicBtn.addEventListener('click', () => {
        entryMusicStarted = true;
        if (!entryAudio) return;
        if (entryAudio.paused) {
          entryAudio.volume = 1;
          entryAudio.play().catch(() => {});
          try { localStorage.removeItem('mahra_music_muted'); } catch {}
        } else {
          entryAudio.pause();
          try { localStorage.setItem('mahra_music_muted', '1'); } catch {}
        }
      });
      document.body.appendChild(entryMusicBtn);
    }
    updateMusicBtn();
    let muted = false;
    try { muted = localStorage.getItem('mahra_music_muted') === '1'; } catch {}
    if (!muted && entryAudio.paused) {
      entryAudio.volume = 0;
      entryAudio.play().then(() => {
        entryMusicStarted = true;
        const fade = setInterval(() => {
          entryAudio.volume = Math.min(1, entryAudio.volume + 0.05);
          if (entryAudio.volume >= 1) clearInterval(fade);
        }, 80);
      }).catch(() => {});
    }
  } catch { /* silent */ }
}

// Try to start the song as soon as the app opens. Browsers and the
// Android WebView usually block sound before the first tap, so also
// start it on the first tap anywhere on the screen.
startEntryMusic();
document.addEventListener('pointerdown', (e) => {
  if (!entryMusicStarted && e.target !== entryMusicBtn) startEntryMusic();
}, { passive: true });

// ---------- welcome screen ----------
// Full-screen overlay shown on every app load, before the main page.
// The tap itself IS the registration — no visit is logged on app load:
//  - Enter button ("ادخلي ♡") = ALAA's registration: one visit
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
// Deep link from a notification tap (?view=messages|poems|photos|themes):
// parsed at boot, applied once the welcome screen is dismissed.
let pendingDeepLinkView = null;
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
  if (who === 'mahra') waterGarden(); // her entry waters the rose
  if (welcomeOverlay) {
    welcomeOverlay.classList.add('fading');
    setTimeout(() => { welcomeOverlay.classList.add('hidden'); }, 500);
  }
  // A notification tap asked for a specific tab — open it once the
  // welcome screen is gone.
  if (pendingDeepLinkView) {
    const view = pendingDeepLinkView;
    pendingDeepLinkView = null;
    setTimeout(() => showView(view), 550);
  }
}
let enterDodges = 0;
const DODGE_TEXTS = [
  'لااا مش هنا 😜',
  'قربتي قربتي 🙈',
  'حاولي تاني يا مهرتي ♡',
  'خلاص آخر مرة... ادخلي يا مهرتي ♡',
];
if (welcomeOverlay && welcomeEnterBtn) {
  welcomeEnterBtn.addEventListener('click', () => {
    if (enterDodges < 4) {
      enterDodges += 1;
      const x = Math.round((Math.random() * 2 - 1) * 115) || 90;
      const y = Math.round((Math.random() * 2 - 1) * 65);
      welcomeEnterBtn.style.transform = `translate(${x}px, ${y}px)`;
      welcomeEnterBtn.textContent = DODGE_TEXTS[enterDodges - 1];
      return;
    }
    dismissWelcome('mahra');
  });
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


// ---------- حديقتنا: garden, mood, bottle, wish, gratitude, bouquet ----------
// Cairo calendar day key (YYYY-MM-DD) — all daily features roll over at
// Cairo midnight, same as the daily message.
function cairoDayKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(date);
}
function shiftDayKey(key, days) {
  const [y, m, d] = key.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}
const dayWord = (n) => (n === 1 ? 'يوم' : n === 2 ? 'يومين' : n <= 10 ? 'أيام' : 'يوم');

// --- rose garden: grows with her daily entry, wilts when she misses a day
let gardenBrokenStreak = false;
function renderGarden(data) {
  const rose = $('gardenRose');
  const status = $('gardenStatus');
  if (!rose || !status) return;
  if (!data || !data.lastDay) {
    rose.textContent = '🌱';
    rose.classList.remove('wilted');
    status.textContent = 'الوردة مستنياكي تسقيها بدخولك ♡';
    return;
  }
  const today = cairoDayKey();
  const missed = data.lastDay < shiftDayKey(today, -1);
  const streak = data.streak || 1;
  rose.textContent = missed ? '🥀' : streak === 1 ? '🌱' : streak === 2 ? '🌿' : streak === 3 ? '🌷' : '🌹';
  rose.classList.toggle('wilted', missed);
  if (missed) {
    status.textContent = 'الوردة دبلانة شوية عشان غبتي... ادخلي واسقيها ♡';
  } else if (gardenBrokenStreak) {
    status.textContent = 'الوردة كانت دبلانة، بس رجعتي وسقيتيها ♡ نبدأ من جديد';
  } else {
    status.textContent = `الوردة بقالها ${streak} ${dayWord(streak)} بتكبر معاكي 🌹`;
  }
}
function initGarden() {
  try {
    onSnapshot(doc(db, 'garden', 'state'), (snap) => {
      renderGarden(snap.exists() ? snap.data() : null);
    }, () => {});
  } catch { /* silent */ }
}
async function waterGarden() {
  try {
    const ref = doc(db, 'garden', 'state');
    const snap = await getDoc(ref);
    const today = cairoDayKey();
    const d = snap.exists() ? snap.data() : null;
    if (d && d.lastDay === today) { renderGarden(d); return; }
    const continued = d && d.lastDay === shiftDayKey(today, -1);
    gardenBrokenStreak = !!d && !continued;
    const next = {
      streak: continued ? (d.streak || 1) + 1 : 1,
      total: (d && d.total ? d.total : 0) + 1,
      lastDay: today,
      updatedAt: serverTimestamp(),
    };
    await setDoc(ref, next, { merge: true });
    renderGarden(next);
  } catch { /* silent */ }
}



// --- Mahra's rose: a rose named after her, blooming more every visit day
function initNamedRose() {
  const rose = $('namedRose');
  if (!rose) return;
  function bloom(total) {
    const t = total || 0;
    const stage = t <= 0 ? '🌱' : t === 1 ? '🌿' : t === 2 ? '🌷' : '🌹';
    rose.textContent = stage;
    rose.style.fontSize = (56 + Math.min(t, 50) * 1.2) + 'px';
    rose.style.filter = `drop-shadow(0 0 ${12 + Math.min(t, 40)}px rgba(244,114,182,0.55))`;
    $('namedRoseText').textContent = t
      ? `وردة مهرة اتفتحت ${t} ${t === 1 ? 'مرة' : t === 2 ? 'مرتين' : 'مرات'}، وكل يوم تدخلي فيه تكبر أكتر 🌹`
      : 'وردة متسمية باسمك، بتتفتح أكتر كل يوم تدخلي فيه ♡';
  }
  bloom(0);
  try {
    onSnapshot(doc(db, 'garden', 'state'), (snap) => {
      bloom(snap.exists() ? (snap.data().total || 0) : 0);
    }, () => {});
  } catch { /* silent */ }
}

// --- moon tonight: real phase computed from the lunar cycle
const MOON_PHASES = [
  { name: 'محاق', ic: '🌑', dua: 'اللهم اجعل بداية الشهر ده بداية خير وبركة عليكي يا مهرة، واكتب لك فيه كل اللي بتتمنيه.' },
  { name: 'هلال أول الشهر', ic: '🌒', dua: 'ربنا يهل عليكي بالخير والرزق وراحة البال، ويجعل أيامك كلها نور.' },
  { name: 'تربيع أول', ic: '🌓', dua: 'اللهم نور قلبك وطريقك، واهديكي للي فيه خيرك وسعادتك دايمًا.' },
  { name: 'أحدب متزايد', ic: '🌔', dua: 'ربنا يكملك فرحتك على خير، ويزيدك من فضله وكرمه يا مهرتي.' },
  { name: 'بدر', ic: '🌕', dua: 'يا بدر الليالي، ربنا يجعل وشك منور دايمًا زي القمر، ويحفظك من كل شر.' },
  { name: 'أحدب متناقص', ic: '🌖', dua: 'اللهم اجعل همومك تتناقص زي نور القمر، وفرحتك تزيد كل يوم.' },
  { name: 'تربيع أخير', ic: '🌗', dua: 'ربنا يريح قلبك ويطمنك، ويكتب لك في اللي جاي أجمل مما فات.' },
  { name: 'هلال آخر الشهر', ic: '🌘', dua: 'اللهم اختم الشهر ده عليكي بالستر والعافية، وابدأ اللي جاي بالفرحة.' },
];
function initMoon() {
  const emojiEl = $('moonEmoji');
  if (!emojiEl) return;
  const SYNODIC = 29.530588853;
  const EPOCH = Date.UTC(2000, 0, 6, 18, 14); // known new moon
  const age = (((Date.now() - EPOCH) / 86400000) % SYNODIC + SYNODIC) % SYNODIC;
  const idx = Math.floor(((age / SYNODIC) * 8) + 0.5) % 8;
  const phase = MOON_PHASES[idx];
  const illumination = Math.round(((1 - Math.cos((2 * Math.PI * age) / SYNODIC)) / 2) * 100);
  emojiEl.textContent = phase.ic;
  $('moonName').textContent = phase.name;
  $('moonInfo').textContent = `نور القمر النهاردة ${illumination}٪ · عمره ${Math.floor(age) + 1} ${dayWord(Math.floor(age) + 1)}`;
  $('moonDua').textContent = phase.dua;
  const says = [
    'القمر بيقولك: أنا لسه صغير، بس نورك سابقني يا مهرة 🌙',
    'القمر بيقولك: هلالي شبه ابتسامتك النهاردة يا مهرتي 🌙',
    'القمر بيقولك: نصي منور ونصك انتي منور الدنيا كلها 🌙',
    'القمر بيقولك: قربت أكمل، وانتي كاملة من زمان يا قمر 🌙',
    'القمر بيقولك: النهاردة أنا بدر، بس انتي أحلى مني يا مهرة 🌕',
    'القمر بيقولك: نوري بيقل ونورك بيزيد كل يوم 🌙',
    'القمر بيقولك: حتى وأنا نص، شايفك كاملة الجمال 🌙',
    'القمر بيقولك: هختفي شوية، بس انتي عمرك ما تختفي من القلب 🌙',
  ];
  const saysEl = $('moonSays');
  if (saysEl) {
    saysEl.textContent = says[idx];
    saysEl.classList.remove('hidden');
  }
  // the moon winks at her every few seconds
  if (!window.__moonWink) {
    window.__moonWink = true;
    const wink = () => {
      emojiEl.classList.remove('wink');
      void emojiEl.offsetWidth;
      emojiEl.classList.add('wink');
      const original = emojiEl.textContent;
      emojiEl.textContent = '😉';
      setTimeout(() => { emojiEl.textContent = original; }, 550);
      setTimeout(wink, 4200 + Math.random() * 3800);
    };
    setTimeout(wink, 2600);
  }
}


// --- her horoscope today: she picks her sign once, a new reading daily
const ZODIAC = [
  { name: 'الحمل', ic: '♈' }, { name: 'الثور', ic: '♉' }, { name: 'الجوزاء', ic: '♊' },
  { name: 'السرطان', ic: '♋' }, { name: 'الأسد', ic: '♌' }, { name: 'العذراء', ic: '♍' },
  { name: 'الميزان', ic: '♎' }, { name: 'العقرب', ic: '♏' }, { name: 'القوس', ic: '♐' },
  { name: 'الجدي', ic: '♑' }, { name: 'الدلو', ic: '♒' }, { name: 'الحوت', ic: '♓' },
];
const HOROSCOPES = [
  'النهاردة قلبك هيبقى أخف من امبارح، وفي كلمة حلوة جاية في طريقك هتغير مودك كله.',
  'النجوم بتقول إن في حد بيفكر فيكي دلوقتي وبيبتسم من غير سبب.',
  'يوم مناسب للهدوء والدلع، متحمليش نفسك فوق طاقتها يا مهرتي.',
  'في فرحة صغيرة مستنياكي النهاردة، خلي عينيكي مفتوحة عليها.',
  'طاقتك النهاردة عالية وضحكتك هتعدي اللي حواليكي، استغليها.',
  'النهاردة يوم الحظ في الحب، كلمة منك هتوصل لقلب اللي بتحبيه على طول.',
  'خدي بالك من نفسك النهاردة، جسمك محتاج راحة وقلبك محتاج طبطبة.',
  'في خبر حلو بيقرب منك خطوة خطوة، اصبري وكملي زي ما انتي.',
  'النهاردة لونك هيبقى منور أكتر من العادة، والكل هيلاحظ.',
  'متخافيش من قرار صغير واقف قدامك، قلبك عارف الطريق الصح.',
  'يومك هيبدأ هادي ويخلص بضحكة، وعد من النجوم.',
  'في ذكرى حلوة هتعدي على بالك النهاردة وهتخليكي تبتسمي لوحدك.',
  'النهاردة مناسب تكلمي حد وحشك، الكلام هيفرق معاكي أوي.',
  'ربنا كاتب لك النهاردة ستر ورضا، امشي مطمنة.',
  'طاقتك الرومانسية في أعلى مستوياتها النهاردة، استعدي لدلع زيادة.',
  'في حاجة كنتِ مستنياها هتتحرك النهاردة أخيرًا.',
  'النهاردة يومك في الشغل والدراسة، تركيزك عالي ونجاحك قريب.',
  'خليكي قريبة من اللي بيحبوكي النهاردة، حضنهم دوا.',
  'النجوم بتطمنك: اللي جاي أحلى من اللي فات بكتير.',
  'في مفاجأة صغيرة من حد بيحبك في الطريق إليكي.',
  'النهاردة اسمعي أغنيتك المفضلة وارقصي، روحك محتاجة ده.',
  'قلبك النهاردة هيبقى دافي، وكل اللي يقرب منك هيحس بده.',
  'متردديش في طلب المساعدة النهاردة، اللي حواليكي بيحبوكي.',
  'يوم مناسب لبداية عادة حلوة صغيرة هتفرق معاكي بعدين.',
  'النهاردة عينيكي هتلمع زيادة، يمكن عشان حد شايفك أجمل واحدة في الدنيا.',
  'في باب خير هيتفتح لك النهاردة من حيث لا تحتسبي.',
  'خدي نفس عميق وابتسمي، النهاردة يومك يا قمر.',
  'النهاردة كلامك هيوصل ويأثر، اختاري كلماتك بحب.',
  'ربنا هيعوضك النهاردة عن تعب فات، خلي قلبك مستعد للفرحة.',
  'آخر اليوم هيبقى أحلى من أوله، استني الحلو جاي.',
];
const LUCKY_COLORS = ['وردي', 'أحمر', 'ذهبي', 'موف', 'أبيض', 'سماوي', 'خوخي', 'فضي'];
function initHoroscope() {
  const grid = $('zodiacGrid');
  if (!grid) return;
  let picked = 5; // Mahra born Sep 10 — Virgo ♍ العذراء (Ahmed, 2026-12-13)
  try {
    const saved = localStorage.getItem('mahra_zodiac');
    if (saved !== null) picked = Number(saved);
  } catch { /* ignore */ }
  const { dayNumber } = todayMessage(new Date());
  function render() {
    grid.querySelectorAll('.zodiac-btn').forEach((b, i) => b.classList.toggle('picked', i === picked));
    if (picked < 0) {
      $('horoscopeText').textContent = 'اختاري برجك يا مهرتي عشان تعرفي حظك النهاردة 🔮';
      $('horoscopeMeta').textContent = '';
      return;
    }
    const sign = ZODIAC[picked];
    const text = HOROSCOPES[(dayNumber + picked * 7) % HOROSCOPES.length];
    const lucky = ((dayNumber * 3 + picked * 5) % 9) + 1;
    const color = LUCKY_COLORS[(dayNumber + picked * 3) % LUCKY_COLORS.length];
    $('horoscopeText').textContent = `${sign.ic} برج ${sign.name}: ${text}`;
    $('horoscopeMeta').textContent = `رقم حظك النهاردة ${lucky} · لون حظك ${color} ♡`;
  }
  ZODIAC.forEach((sign, i) => {
    const b = document.createElement('button');
    b.className = 'zodiac-btn';
    b.innerHTML = `<span class="zodiac-ic">${sign.ic}</span>${sign.name}`;
    b.onclick = () => {
      picked = i;
      try { localStorage.setItem('mahra_zodiac', String(i)); } catch { /* ignore */ }
      render();
    };
    grid.appendChild(b);
  });
  render();
}


// --- mirror of sweet words: a new compliment every tap
const COMPLIMENTS = [
  'المراية بتقول: النهاردة شكلك أحلى من امبارح، وده صعب أصلًا.',
  'عيونك النهاردة فيها لمعة تخطف القلب يا مهرة.',
  'ضحكتك دي أحلى حاجة في اليوم كله، خليها على طول.',
  'وشك منور زي القمر، والمراية شاهدة.',
  'انتي النهاردة أميرة بجد، مش بس اسم التطبيق.',
  'شعرك وحجابك وكل تفاصيلك حلوين أوي النهاردة.',
  'المراية بتسأل: هو في حد أجمل منك؟ والإجابة لأ.',
  'ابتسامتك دي دوا لأي حد يشوفها.',
  'النهاردة طلتك تخلي الدنيا أخف وأجمل.',
  'انتي مش بس حلوة، انتي راحة وسكينة.',
  'المراية شايفة قلبك قبل شكلك، وقلبك أجمل.',
  'كل يوم بتزيدي جمال، المراية تعبت من العد.',
  'نظرتك النهاردة فيها دلع الدنيا كله.',
  'انتي أجمل وردة في الحديقة دي كلها.',
  'وجودك بيخلي المكان أحلى، دي حقيقة مش مجاملة.',
  'المراية بتقولك: احمدي ربنا على الجمال ده، واحنا بنحمده عليكي.',
  'خدودك وردي وروحك أخف من النسيم النهاردة.',
  'انتي الحلوة اللي الكلام الحلو اتعمل عشانها.',
  'لو الجمال ليه عنوان، عنوانه مهرة.',
  'النهاردة شكلك يفتح النفس على الحياة.',
  'عيونك بحر، واللي يبص فيهم يغرق وهو مبسوط.',
  'انتي نجمة، والمراية مجرد بتعكس نورك.',
  'كل تفصيلة فيكي حلوة، حتى سكوتك حلو.',
  'المراية بتختم: انتي أحلى صدفة في حياة أحمد.',
];
function initMirror() {
  const btn = $('mirrorBtn');
  if (!btn) return;
  let last = -1;
  btn.onclick = () => {
    let i = Math.floor(Math.random() * COMPLIMENTS.length);
    if (i === last) i = (i + 1) % COMPLIMENTS.length;
    last = i;
    const el = $('mirrorMsg');
    el.textContent = COMPLIMENTS[i];
    el.classList.remove('hidden');
  };
}


// --- puzzle of her photo: tap two tiles to swap, complete the picture
let puzzleSrc = './welcome-bg.jpg';
let puzzleDay = '';
function dailyPuzzleSrc() {
  const tOf = (p) => { const t = p.at || p.createdAt; return t && t.toMillis ? t.toMillis() : 0; };
  const sorted = photosCache.filter((p) => photoSrc(p)).sort((a, b) => tOf(a) - tOf(b));
  if (!sorted.length) return './welcome-bg.jpg';
  const start = Date.parse('2026-12-08T00:00:00+02:00');
  // changes daily at 12 noon Cairo, like the welcome photo (Ahmed, 2026-12-13)
  const day = Math.max(Math.floor((Date.now() - start - 43200000) / 86400000), 0);
  return photoSrc(sorted[day % sorted.length]) || './welcome-bg.jpg';
}
function initPuzzle() {
  const board = $('puzzle');
  if (!board) return;
  const N = 3;
  let order = [];
  let picked = -1;
  let moves = 0;
  const msgs = [
    'برافو يا مهرتي 🎉 ركبتي الصورة، وقلبي متركب عليكي من زمان ♡',
    'كملتيها يا قمر 🌙 زي ما انتي مكملة أيامي.',
    'أجمل صورة لأجمل واحدة، وخلصتيها بسرعة كمان ♡',
  ];
  function render() {
    board.innerHTML = '';
    order.forEach((tile, pos) => {
      const b = document.createElement('button');
      b.className = 'puzzle-tile' + (pos === picked ? ' picked' : '');
      const col = tile % N;
      const row = Math.floor(tile / N);
      b.style.backgroundImage = `url("${puzzleSrc}")`;
      b.style.backgroundSize = '300% 300%';
      b.style.backgroundPosition = `${(col / (N - 1)) * 100}% ${(row / (N - 1)) * 100}%`;
      b.setAttribute('aria-label', 'قطعة بازل');
      b.onclick = () => {
        if (board.classList.contains('done')) return;
        if (picked === -1) { picked = pos; render(); return; }
        if (picked === pos) { picked = -1; render(); return; }
        [order[picked], order[pos]] = [order[pos], order[picked]];
        picked = -1;
        moves += 1;
        render();
        if (order.every((t, i) => t === i)) {
          board.classList.add('done');
          const el = $('puzzleMsg');
          el.textContent = msgs[Math.floor(Math.random() * msgs.length)] + ` (في ${moves} حركة)`;
          el.classList.remove('hidden');
        }
      };
      board.appendChild(b);
    });
  }
  function shuffle() {
    order = Array.from({ length: N * N }, (_, i) => i);
    do {
      for (let i = order.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
    } while (order.every((t, i) => t === i));
    picked = -1;
    moves = 0;
    board.classList.remove('done');
    $('puzzleMsg').classList.add('hidden');
    render();
  }
  $('puzzleShuffle').onclick = shuffle;
  window.__puzzleRefresh = () => {
    const src = dailyPuzzleSrc();
    const day = String(welcomeSlot()); // noon slot, matches dailyPuzzleSrc
    if (src !== puzzleSrc || day !== puzzleDay) { puzzleSrc = src; puzzleDay = day; shuffle(); }
  };
  puzzleSrc = dailyPuzzleSrc();
  puzzleDay = String(welcomeSlot());
  shuffle();
}


// --- photo tree: every leaf is one of her photos
function initPhotoTree() {
  const tree = $('photoTree');
  if (!tree) return;
  try {
    onSnapshot(collection(db, 'photos'), (snap) => {
      const items = [];
      snap.forEach((d) => {
        const data = d.data();
        const src = data.url || data.imageData;
        if (src) items.push({ src, at: data.at || data.createdAt });
      });
      items.sort((a, b) => {
        const tOf = (d) => (d.at && d.at.toMillis ? d.at.toMillis() : 0);
        return tOf(a) - tOf(b);
      });
      const leaves = items.slice(0, 14);
      tree.innerHTML = '';
      if (!leaves.length) {
        tree.innerHTML = '<p class="muted" style="text-align:center;padding-top:120px">الشجرة مستنية أول صورة 🌳</p>';
      }
      leaves.forEach((it, i) => {
        const angle = (i / Math.max(leaves.length, 1)) * Math.PI * 2;
        const ring = i % 3;
        const rx = 26 + ring * 13;
        const ry = 30 + ring * 10;
        const size = 58 - ring * 8;
        const leaf = document.createElement('div');
        leaf.className = 'tree-leaf';
        leaf.style.width = size + 'px';
        leaf.style.height = size + 'px';
        leaf.style.left = `calc(${50 + Math.cos(angle) * rx}% - ${size / 2}px)`;
        leaf.style.top = `calc(${38 + Math.sin(angle) * ry}% - ${size / 2}px)`;
        leaf.style.backgroundImage = `url("${it.src}")`;
        leaf.style.animationDelay = (i * 0.35) + 's';
        leaf.style.zIndex = String(10 - ring);
        tree.appendChild(leaf);
      });
      $('photoTreeCount').textContent = items.length
        ? `في الشجرة ${items.length} ${items.length === 1 ? 'صورة' : items.length === 2 ? 'صورتين' : 'صور'} وبتكبر مع كل صورة جديدة 🌳`
        : '';
    }, () => {});
  } catch { /* silent */ }
}


// --- a star that follows her finger and leaves a trail of light
function initTouchStar() {
  const canvas = $('touchStar');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  const bgStars = Array.from({ length: 80 }, () => ({
    x: Math.random() * W, y: Math.random() * H,
    r: 0.5 + Math.random() * 1.2, phase: Math.random() * Math.PI * 2,
  }));
  let star = { x: W / 2, y: H / 2 };
  let target = { x: W / 2, y: H / 2 };
  let trail = [];
  function toCanvas(e) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * W,
      y: ((e.clientY - rect.top) / rect.height) * H,
    };
  }
  canvas.addEventListener('pointermove', (e) => { target = toCanvas(e); });
  canvas.addEventListener('pointerdown', (e) => { target = toCanvas(e); });
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  function draw(t) {
    ctx.clearRect(0, 0, W, H);
    bgStars.forEach((st) => {
      ctx.globalAlpha = 0.25 + 0.3 * (0.5 + 0.5 * Math.sin(t / 900 + st.phase));
      ctx.fillStyle = '#e9d5ff';
      ctx.beginPath();
      ctx.arc(st.x, st.y, st.r, 0, Math.PI * 2);
      ctx.fill();
    });
    star.x += (target.x - star.x) * 0.12;
    star.y += (target.y - star.y) * 0.12;
    trail.push({ x: star.x, y: star.y, life: 1 });
    if (trail.length > 42) trail.shift();
    trail.forEach((pt) => {
      pt.life -= 0.022;
      if (pt.life <= 0) return;
      ctx.globalAlpha = pt.life * 0.8;
      ctx.fillStyle = '#fde68a';
      ctx.shadowColor = 'rgba(253,230,138,0.95)';
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 1 + pt.life * 3.2, 0, Math.PI * 2);
      ctx.fill();
    });
    trail = trail.filter((pt) => pt.life > 0);
    ctx.globalAlpha = 1;
    ctx.font = '34px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(253,230,138,1)';
    ctx.shadowBlur = 22;
    ctx.fillText('⭐', star.x, star.y);
    ctx.shadowBlur = 0;
    if (!reduced) requestAnimationFrame(draw);
  }
  requestAnimationFrame(draw);
}


// --- word order game: arrange the words into Ahmed's sentence
const WORD_SENTENCES = [
  'انتي أجمل حاجة حصلت في حياتي',
  'ضحكتك بتنور أيامي كلها يا مهرتي',
  'قلبي اختارك من أول نظرة',
  'وجودك جنبي بيخلي الدنيا أخف',
  'انتي القمر اللي منور ليلي',
  'كل يوم معاكي عيد يا مهرة',
  'ربنا يخليكي ليا طول العمر',
  'عيونك بحر وأنا غرقان فيه',
  'انتي وردة عمري وفرحة قلبي',
  'مهما الدنيا تلف هرجع لك',
  'اسمك محفور في قلبي على طول',
  'انتي سكينة قلبي وراحة بالي',
];
function initWordGame() {
  const bank = $('wordGameBank');
  if (!bank) return;
  const answer = $('wordGameAnswer');
  let sentence = [];
  let placed = [];
  function render() {
    answer.innerHTML = '';
    if (!placed.length) {
      answer.innerHTML = '<span class="muted">دوسي على الكلمات بالترتيب هنا</span>';
    }
    placed.forEach((w) => {
      const b = document.createElement('button');
      b.className = 'word-chip placed';
      b.textContent = w;
      b.onclick = () => {
        placed.splice(placed.indexOf(w), 1);
        render();
      };
      answer.appendChild(b);
    });
    bank.innerHTML = '';
    shuffled.forEach((w) => {
      const b = document.createElement('button');
      b.className = 'word-chip' + (placed.filter((x) => x === w).length >= sentence.filter((x) => x === w).length && placed.includes(w) ? ' used' : '');
      b.textContent = w;
      b.onclick = () => {
        if (placed.length >= sentence.length) return;
        placed.push(w);
        render();
        if (placed.length === sentence.length) {
          const el = $('wordGameMsg');
          if (placed.join(' ') === sentence.join(' ')) {
            el.textContent = 'برافو يا مهرتي 🎉 رتبتيها صح، والجملة دي من قلبي ليكي ♡';
          } else {
            el.textContent = 'قربتي يا قمر 🙈 دوسي على الكلمات اللي فوق عشان تشيليها وحاولي تاني.';
          }
          el.classList.remove('hidden');
        }
      };
      bank.appendChild(b);
    });
  }
  let shuffled = [];
  let lastIdx = -1;
  function newRound() {
    let idx = Math.floor(Math.random() * WORD_SENTENCES.length);
    if (idx === lastIdx) idx = (idx + 1) % WORD_SENTENCES.length;
    lastIdx = idx;
    sentence = WORD_SENTENCES[idx].split(' ');
    shuffled = [...sentence];
    do {
      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
    } while (shuffled.join(' ') === sentence.join(' '));
    placed = [];
    $('wordGameMsg').classList.add('hidden');
    render();
  }
  $('wordGameNext').onclick = newRound;
  newRound();
}


// --- app age counter: days since the app was made for her (2026-12-08)
function initAppAge() {
  const el = $('appAgeText');
  if (!el) return;
  const start = new Date('2026-12-08T00:00:00+02:00');
  const nowCairo = new Date(new Date().toLocaleString('en-US', { timeZone: 'Africa/Cairo' }));
  const days = Math.floor((nowCairo - start) / 86400000) + 1;
  el.textContent = 'التطبيق ده معمول عشانك من ' + days + ' أيام ♡ وكل يوم بيكبر بحبك';
}

// --- mood of the day (a sad mood notifies Ahmed via the sender poll)
const MOODS = [
  { v: 'love', ic: '😍', label: 'مبسوطة أوي', reply: 'يا رب دايمًا مبسوطة كده ♡' },
  { v: 'happy', ic: '🥰', label: 'حاسة بحب', reply: 'وأحمد بيحبك أكتر ♡' },
  { v: 'good', ic: '😊', label: 'كويسة', reply: 'الحمد لله، ربنا يديمها عليكي ♡' },
  { v: 'ok', ic: '😐', label: 'عادي', reply: 'بكرة أحلى بإذن الله ♡' },
  { v: 'sad', ic: '😔', label: 'زعلانة', reply: 'ربنا يطبطب على قلبك... أحمد هيطمن عليكي ♡' },
  { v: 'tired', ic: '😢', label: 'تعبانة', reply: 'ربنا يقويكي... أحمد هيطمن عليكي ♡' },
];
function initMood() {
  const row = $('moodRow');
  if (!row) return;
  const today = cairoDayKey();
  let picked = null;
  try { picked = localStorage.getItem('mahra_mood_' + today); } catch { /* ignore */ }
  MOODS.forEach((m) => {
    const b = document.createElement('button');
    b.className = 'mood-btn' + (picked === m.v ? ' picked' : '');
    b.innerHTML = `<span class="mood-ic">${m.ic}</span>${m.label}`;
    b.onclick = () => {
      row.querySelectorAll('.mood-btn').forEach((x) => x.classList.remove('picked'));
      b.classList.add('picked');
      try { localStorage.setItem('mahra_mood_' + today, m.v); } catch { /* ignore */ }
      $('moodStatus').textContent = m.reply;
      try {
        addDoc(collection(db, 'moods'), {
          day: today, mood: m.v, emoji: m.ic, label: m.label,
          who: 'mahra', at: serverTimestamp(),
        }).catch(() => {});
      } catch { /* silent */ }
    };
    row.appendChild(b);
  });
  const current = MOODS.find((m) => m.v === picked);
  if (current) $('moodStatus').textContent = current.reply;
}

// --- message bottle: a random note from Ahmed on every tap
const BOTTLE_STARTERS = [
  'افتكري دايمًا إنك أجمل حاجة حصلت في حياتي ♡',
  'لو الدنيا ضاقت بيكي، أنا هنا... دايمًا هنا.',
  'ضحكتك هي أحلى أغنية سمعتها في حياتي.',
  'ربنا يخليكي ليا يا مهرتي ♡',
  'كل يوم معاكي هو عيد صغير.',
];
let bottleMessages = [];
let lastBottleIdx = -1;
function initBottle() {
  const btn = $('bottleBtn');
  if (!btn) return;
  try {
    onSnapshot(collection(db, 'bottle_messages'), (snap) => {
      bottleMessages = [];
      snap.forEach((d) => { const t = (d.data().text || '').trim(); if (t) bottleMessages.push(t); });
    }, () => {});
  } catch { /* silent */ }
  btn.onclick = () => {
    const list = bottleMessages.length ? bottleMessages : BOTTLE_STARTERS;
    let idx = Math.floor(Math.random() * list.length);
    if (list.length > 1 && idx === lastBottleIdx) idx = (idx + 1) % list.length;
    lastBottleIdx = idx;
    const el = $('bottleMsg');
    el.textContent = list[idx];
    el.classList.remove('hidden');
  };
}

// --- star wish: one wish a night becomes a star in her sky
function renderWishSky(count) {
  const sky = $('wishSky');
  if (!sky) return;
  sky.innerHTML = '';
  const shown = Math.min(count, 120);
  for (let i = 0; i < shown; i += 1) {
    const star = document.createElement('span');
    star.className = 'wish-star';
    star.textContent = '✦';
    // deterministic pseudo-random placement so stars don't jump around
    const x = ((i * 37.7 + 13) % 96) + 1;
    const y = ((i * 53.3 + 7) % 86) + 4;
    star.style.left = x + '%';
    star.style.top = y + '%';
    star.style.fontSize = (10 + ((i * 7) % 9)) + 'px';
    star.style.animationDelay = ((i * 0.37) % 2.6) + 's';
    sky.appendChild(star);
  }
  $('wishCount').textContent = count > 0
    ? `عندك ${count} ${count === 1 ? 'نجمة' : count === 2 ? 'نجمتين' : 'نجوم'} في السماء ⭐`
    : 'لسه مفيش نجوم... اكتبي أول أمنية ⭐';
}
function initWish() {
  try {
    onSnapshot(doc(db, 'stars', 'state'), (snap) => {
      renderWishSky(snap.exists() ? (snap.data().count || 0) : 0);
    }, () => renderWishSky(0));
  } catch { renderWishSky(0); }
  const btn = $('wishBtn');
  if (!btn) return;
  const today = cairoDayKey();
  let wished = false;
  try { wished = localStorage.getItem('mahra_wish_day') === today; } catch { /* ignore */ }
  if (wished) $('wishStatus').textContent = 'أمنية النهاردة اتعلقت على نجمة خلاص ⭐ ارجعي بكرة لأمنية جديدة.';
  btn.onclick = async () => {
    const text = $('wishInput').value.trim();
    if (!text) { $('wishStatus').textContent = 'اكتبي أمنيتك الأول ♡'; return; }
    if (wished) { $('wishStatus').textContent = 'أمنية واحدة كل ليلة يا مهرتي ⭐ ارجعي بكرة.'; return; }
    wished = true;
    try { localStorage.setItem('mahra_wish_day', today); } catch { /* ignore */ }
    $('wishInput').value = '';
    $('wishStatus').textContent = 'أمنيتك اتعلقت على نجمة ⭐ ربنا يحققها ليكي ♡';
    try {
      await addDoc(collection(db, 'wishes'), { text, day: today, who: 'mahra', at: serverTimestamp() });
      await setDoc(doc(db, 'stars', 'state'), { count: increment(1) }, { merge: true });
    } catch { /* silent */ }
  };
}




// --- Mahra's star: named after her, shines brighter every day she visits
function initMahraStar() {
  const star = $('mahraStar');
  if (!star) return;
  function shine(total) {
    const level = Math.min(total || 0, 60);
    star.style.fontSize = (54 + level * 1.4) + 'px';
    star.style.filter = `drop-shadow(0 0 ${14 + level}px rgba(253,230,138,${0.45 + Math.min(level, 40) / 80}))`;
    $('mahraStarText').textContent = total
      ? `نجمة مهرة لمعت ${total} ${total === 1 ? 'مرة' : total === 2 ? 'مرتين' : 'مرات'}، وكل ما تدخلي تلمع أكتر ♡`
      : 'نجمة متسمية باسمك في سما التطبيق، وبتلمع أكتر كل ما تدخلي ♡';
  }
  shine(0);
  try {
    onSnapshot(doc(db, 'garden', 'state'), (snap) => {
      shine(snap.exists() ? (snap.data().total || 0) : 0);
    }, () => {});
  } catch { /* silent */ }
}

// --- her name written in stars: sample the letters, light them as stars
function initNameStars() {
  const canvas = $('nameStars');
  if (!canvas) return;
  const W = canvas.width;
  const H = canvas.height;
  const off = document.createElement('canvas');
  off.width = W;
  off.height = H;
  const octx = off.getContext('2d');
  octx.fillStyle = '#fff';
  octx.textAlign = 'center';
  octx.textBaseline = 'middle';
  octx.font = '700 150px system-ui, sans-serif';
  octx.fillText('مهرة', W / 2, H / 2 - 30);
  octx.font = '700 64px system-ui, sans-serif';
  octx.fillText('♡', W / 2, H / 2 + 95);
  let points = [];
  try {
    const data = octx.getImageData(0, 0, W, H).data;
    for (let y = 0; y < H; y += 5) {
      for (let x = 0; x < W; x += 5) {
        if (data[(y * W + x) * 4 + 3] > 140 && Math.random() < 0.72) {
          points.push({
            x: x + (Math.random() * 4 - 2),
            y: y + (Math.random() * 4 - 2),
            r: 1 + Math.random() * 1.9,
            phase: Math.random() * Math.PI * 2,
            speed: 0.6 + Math.random() * 1.6,
          });
        }
      }
    }
  } catch { points = []; }
  const bgStars = Array.from({ length: 90 }, () => ({
    x: Math.random() * W, y: Math.random() * H,
    r: 0.5 + Math.random() * 1.1, phase: Math.random() * Math.PI * 2,
  }));
  const ctx = canvas.getContext('2d');
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let meteor = null;
  let nextMeteor = performance.now() + 1200;
  function draw(t) {
    ctx.clearRect(0, 0, W, H);
    if (!reduced && !meteor && t > nextMeteor) {
      meteor = { x: W * (0.55 + Math.random() * 0.4), y: 20 + Math.random() * 70, start: t };
    }
    if (meteor) {
      const p = (t - meteor.start) / 1100;
      if (p >= 1) { meteor = null; nextMeteor = t + 3500 + Math.random() * 4000; }
      else {
        const hx = meteor.x - p * 340;
        const hy = meteor.y + p * 150;
        const grad = ctx.createLinearGradient(hx, hy, hx + 110, hy - 48);
        grad.addColorStop(0, 'rgba(255,255,255,0.95)');
        grad.addColorStop(1, 'rgba(253,230,138,0)');
        ctx.strokeStyle = grad;
        ctx.lineWidth = 2.4;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(hx, hy);
        ctx.lineTo(hx + 110, hy - 48);
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.fillStyle = '#ffffff';
        ctx.shadowColor = 'rgba(255,255,255,0.95)';
        ctx.shadowBlur = 12;
        ctx.beginPath();
        ctx.arc(hx, hy, 2.6, 0, Math.PI * 2);
        ctx.fill();
        ctx.shadowBlur = 0;
      }
    }
    bgStars.forEach((st) => {
      ctx.globalAlpha = 0.25 + 0.3 * (0.5 + 0.5 * Math.sin(t / 900 + st.phase));
      ctx.fillStyle = '#e9d5ff';
      ctx.beginPath();
      ctx.arc(st.x, st.y, st.r, 0, Math.PI * 2);
      ctx.fill();
    });
    points.forEach((pt) => {
      const tw = 0.55 + 0.45 * Math.sin(t / 700 * pt.speed + pt.phase);
      ctx.globalAlpha = tw;
      ctx.fillStyle = '#fde68a';
      ctx.shadowColor = 'rgba(253,230,138,0.95)';
      ctx.shadowBlur = 7;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, pt.r, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.globalAlpha = 1;
    ctx.shadowBlur = 0;
    if (!reduced) requestAnimationFrame(draw);
  }
  requestAnimationFrame(draw);
}

// --- word garden: every sweet word from Ahmed is a flower she can tap
const FLOWER_EMOJIS = ['🌸', '🌹', '🌷', '🌻', '🌺', '🌼', '💐', '🪷'];
function initWordGarden() {
  const garden = $('wordGarden');
  if (!garden) return;
  try {
    onSnapshot(collection(db, 'word_flowers'), (snap) => {
      const items = [];
      snap.forEach((d) => { const t = (d.data().text || '').trim(); if (t) items.push({ text: t, at: d.data().at }); });
      items.sort((a, b) => {
        const tOf = (d) => (d.at && d.at.toMillis ? d.at.toMillis() : 0);
        return tOf(a) - tOf(b);
      });
      garden.innerHTML = '';
      if (!items.length) {
        garden.innerHTML = '<p class="muted">الحديقة مستنية أول وردة من أحمد 🌸</p>';
      }
      items.forEach((it, i) => {
        const b = document.createElement('button');
        b.className = 'word-flower';
        b.textContent = FLOWER_EMOJIS[i % FLOWER_EMOJIS.length];
        b.style.fontSize = (30 + ((i * 13) % 22)) + 'px';
        b.setAttribute('aria-label', 'وردة');
        b.onclick = () => {
          const el = $('wordFlowerMsg');
          el.textContent = it.text;
          el.classList.remove('hidden');
        };
        garden.appendChild(b);
      });
      $('wordGardenCount').textContent = items.length
        ? `في الحديقة ${items.length} ${items.length === 1 ? 'وردة' : items.length === 2 ? 'وردتين' : 'وردات'} من أحمد 🌸`
        : '';
    }, () => {});
  } catch { /* silent */ }
}

// --- gratitude box: a happy thing every day, kept on her device + Firestore
function gratitudeArchive() {
  try { return JSON.parse(localStorage.getItem('mahra_gratitude') || '[]'); } catch { return []; }
}
function renderGratitude() {
  const list = $('gratitudeList');
  if (!list) return;
  const items = gratitudeArchive();
  list.innerHTML = '';
  items.slice(0, 30).forEach((it) => {
    const div = document.createElement('div');
    div.className = 'gratitude-item';
    const date = document.createElement('div');
    date.className = 'gratitude-date';
    date.textContent = new Date(it.day + 'T12:00:00').toLocaleDateString('ar-EG', { weekday: 'long', day: 'numeric', month: 'long' });
    const text = document.createElement('div');
    text.textContent = it.text;
    div.append(date, text);
    list.appendChild(div);
  });
}
function initGratitude() {
  renderGratitude();
  const btn = $('gratitudeBtn');
  if (!btn) return;
  btn.onclick = () => {
    const text = $('gratitudeInput').value.trim();
    if (!text) return;
    const today = cairoDayKey();
    const items = gratitudeArchive();
    items.unshift({ day: today, text });
    try { localStorage.setItem('mahra_gratitude', JSON.stringify(items.slice(0, 365))); } catch { /* ignore */ }
    $('gratitudeInput').value = '';
    renderGratitude();
    try {
      addDoc(collection(db, 'gratitude'), { text, day: today, who: 'mahra', at: serverTimestamp() }).catch(() => {});
    } catch { /* silent */ }
  };
}

// --- bouquet from Ahmed: card in the garden + a surprise overlay when new
function listenBouquet() {
  try {
    onSnapshot(doc(db, 'bouquet', 'current'), (snap) => {
      if (!snap.exists()) return;
      const d = snap.data();
      const atMs = d.at && d.at.toMillis ? d.at.toMillis() : 0;
      $('bouquetCard').classList.remove('hidden');
      $('bouquetMsg').textContent = d.message || 'من غير مناسبة... بس عشان بحبك ♡';
      $('bouquetDate').textContent = atMs
        ? new Date(atMs).toLocaleDateString('ar-EG', { weekday: 'long', day: 'numeric', month: 'long' })
        : '';
      let seen = 0;
      try { seen = Number(localStorage.getItem('mahra_bouquet_seen') || 0); } catch { /* ignore */ }
      if (atMs > seen && !isAdminDevice()) {
        $('bouquetOverlayMsg').textContent = d.message || 'من غير مناسبة... بس عشان بحبك ♡';
        const petals = $('bouquetPetals');
        petals.innerHTML = '';
        for (let i = 0; i < 26; i += 1) {
          const petal = document.createElement('span');
          petal.className = 'bouquet-petal';
          petal.textContent = i % 3 === 0 ? '🌸' : '♡';
          petal.style.left = ((i * 41) % 100) + '%';
          petal.style.fontSize = (14 + ((i * 11) % 18)) + 'px';
          petal.style.animationDuration = (5 + ((i * 7) % 6)) + 's';
          petal.style.animationDelay = ((i * 0.53) % 5) + 's';
          petals.appendChild(petal);
        }
        $('bouquetOverlay').classList.remove('hidden');
        $('bouquetCloseBtn').onclick = () => {
          try { localStorage.setItem('mahra_bouquet_seen', String(atMs)); } catch { /* ignore */ }
          $('bouquetOverlay').classList.add('hidden');
        };
      }
    }, () => {});
  } catch { /* silent */ }
}

// --- welcome photo: rotates through Mahra's Photos section every
// 12 hours (Ahmed's request 2026-12-12), fallback welcome-bg.jpg
const WELCOME_ROTATE_FROM = '2026-12-08';
function welcomeSlot() {
  const start = Date.parse(WELCOME_ROTATE_FROM + 'T00:00:00+02:00');
  return Math.floor((Date.now() - start - 43200000) / 86400000); // changes daily at 12 noon Cairo
}
function updateWelcomePhoto() {
  if (!welcomeOverlay || !photosCache.length) return;
  if (cairoDayKey() < WELCOME_ROTATE_FROM) return; // rotation active from app start
  const tOf = (p) => {
    const t = p.at || p.createdAt;
    return t && t.toMillis ? t.toMillis() : 0;
  };
  const sorted = photosCache.filter((p) => photoSrc(p)).sort((a, b) => tOf(a) - tOf(b));
  if (!sorted.length) return;
  const slot = Math.max(welcomeSlot(), 0);
  const src = photoSrc(sorted[slot % sorted.length]);
  if (!src) return;
  welcomeOverlay.style.backgroundImage =
    'radial-gradient(ellipse 90% 60% at 50% 110%, rgba(var(--glow-c), 0.20), transparent 60%),' +
    'linear-gradient(180deg, rgba(var(--scrim), 0.78) 0%, rgba(var(--scrim), 0.48) 38%, rgba(var(--scrim), 0.45) 55%, rgba(var(--scrim), 0.82) 100%),' +
    `url("${src}")`;
  welcomeOverlay.style.backgroundSize = 'auto, auto, cover';
  welcomeOverlay.style.backgroundPosition = 'center, center, center 30%';
  welcomeOverlay.style.backgroundRepeat = 'no-repeat';
}
// Rollover while the app stays open: new message at Cairo midnight,
// welcome photo every 12 hours.
let lastCairoDay = cairoDayKey();
let lastWelcomeSlot = welcomeSlot();
setInterval(() => {
  const now = cairoDayKey();
  const slot = welcomeSlot();
  if (now !== lastCairoDay) {
    lastCairoDay = now;
    renderToday();
    if (window.__puzzleRefresh) window.__puzzleRefresh();
  }
  if (slot !== lastWelcomeSlot) {
    lastWelcomeSlot = slot;
    updateWelcomePhoto();
    if (window.__puzzleRefresh) window.__puzzleRefresh(); // puzzle also changes at noon
  }
}, 60000);

// ---------- boot ----------
renderToday();
resolveReadButton(); // start the admin check for the read-receipt button
listenDailyMessages();
listenPoems();
listenPhotos();
// No visit is logged here: the welcome-screen tap IS the registration
// (see dismissWelcome() above), and the default 'messages' section visit
// is logged when the overlay is dismissed.
listenUpdates();
initGarden();
initMoon();
initNamedRose();
initHoroscope();
initMirror();
initPuzzle();
initPhotoTree();
initTouchStar();
initWordGame();
initAppAge();
initMood();
initBottle();
initWish();
initGratitude();
initWordGarden();
initNameStars();
initMahraStar();
listenBouquet();
initThemes(); // Themes section: cached theme paints instantly, Firestore syncs live
// Deep link from a notification tap: ?view=messages|poems|photos|themes
requestPushToken();
setTimeout(requestPushToken, 2500);
maybeShowUpdateBanner();
try {
  const v = new URLSearchParams(window.location.search).get('view');
  if (v && SECTION_VIEWS.includes(v)) pendingDeepLinkView = v;
} catch { /* ignore */ }

// ---------- ambient falling hearts (behind all content, never covers text) ----------
// Small pink hearts fall slowly with a slight side-to-side drift, looping forever.
// Each heart randomizes its size (8–18px), fall time (14–20s) and opacity (0.25–0.4);
// a negative animation-delay spreads them along the fall path so ~10–14 are on
// screen at once. The layer is pointer-events: none and z-index 0 (behind #app,
// the nav and the modal), and inside the welcome overlay it sits above the photo
// but below the welcome text — so hearts can never cover text or intercept taps.
function spawnHearts(containerId, count) {
  const container = document.getElementById(containerId);
  if (!container) return;
  for (let i = 0; i < count; i++) {
    const el = document.createElement('span');
    el.className = 'falling-heart';
    el.textContent = '♡';
    const duration = 14 + Math.random() * 6; // 14–20s slow fall
    el.style.left = (Math.random() * 100).toFixed(2) + '%';
    el.style.fontSize = (8 + Math.random() * 10).toFixed(0) + 'px'; // 8–18px
    el.style.setProperty('--heart-opacity', (0.25 + Math.random() * 0.15).toFixed(2));
    el.style.animationDuration = duration.toFixed(1) + 's';
    el.style.animationDelay = (-Math.random() * duration).toFixed(1) + 's';
    container.appendChild(el);
  }
}
spawnHearts('heartsRain', 12);    // main pages: behind the cards, visible in the gaps/edges
spawnHearts('welcomeHearts', 10); // welcome screen: over the photo, behind the text

// PWA service worker (best-effort, only when served over http)
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}
