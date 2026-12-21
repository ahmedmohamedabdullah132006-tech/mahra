import './styles.css';
import { db, auth, ADMIN_EMAIL } from './firebase.js';
import { todayMessage } from './messages.js';
import { markContentUpdated } from './updates.js';
import { captionForIndex } from './captions.js';
import {
  collection, doc, setDoc, addDoc, updateDoc, deleteDoc,
  onSnapshot, serverTimestamp, getDocs, query, orderBy, limit,
} from 'firebase/firestore';
import { signInWithEmailAndPassword, signOut, onAuthStateChanged } from 'firebase/auth';

// ---------- helpers ----------
const $ = (id) => document.getElementById(id);
const isAdminUser = (user) => !!user && (user.email || '').toLowerCase() === ADMIN_EMAIL;
const fmtCairo = new Intl.DateTimeFormat('ar-EG', {
  timeZone: 'Africa/Cairo',
  weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  hour: '2-digit', minute: '2-digit',
});

let editingPoemId = null;
let poemsCache = [];
let photosCache = [];
let panelLoaded = false;

// ---------- login / session ----------
// Firebase Auth persists per origin (same WebView/browser storage), so a
// login here keeps the session when returning to the main app — and the
// main app's visit tagging sees the admin session the same way.
function showLogin() {
  $('panelView').classList.add('hidden');
  $('loginView').classList.remove('hidden');
}

function showPanel() {
  $('loginView').classList.add('hidden');
  $('panelView').classList.remove('hidden');
  $('adminEmailShown').textContent = ADMIN_EMAIL;
  if (!panelLoaded) {
    panelLoaded = true;
    loadTodayEditor();
    listenPoems();
    listenPhotos();
    loadVipVisits();
    loadMessageReads();
    loadSectionVisits();
    loadGardenAdmin();
    listenBottleAdmin();
    listenWordFlowersAdmin();
  }
}

onAuthStateChanged(auth, (user) => {
  if (isAdminUser(user)) showPanel();
  else showLogin();
});

function loginErrorMessage(e) {
  const code = e.code || '';
  if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
    return 'الإيميل أو كلمة السر غلط، أو لسه ما اتعملش حساب أدمن بالإيميل ده في Firebase. اعمل الحساب من Firebase Console ← Authentication ← Add user.';
  }
  if (code === 'auth/permission-denied-on-the-service') {
    return 'تعذّر الدخول: Firebase رفض الطلب بسبب قيود المفتاح. اتأكد إن مفتاح الويب مسموح له بعنوان الموقع في Google Cloud Console.';
  }
  if (code === 'auth/too-many-requests') {
    return 'محاولات كتير غلط — استنى شوية وحاول تاني.';
  }
  return 'تعذّر الدخول: ' + (e.message || e);
}

async function doLogin() {
  const email = $('loginEmail').value.trim();
  const password = $('loginPassword').value;
  const err = $('loginError');
  err.classList.add('hidden');
  if (email.toLowerCase() !== ADMIN_EMAIL) {
    err.textContent = 'الدخول ده للأدمن بس بالإيميل المحدد.';
    err.classList.remove('hidden');
    return;
  }
  if (!password) {
    err.textContent = 'اكتب كلمة السر.';
    err.classList.remove('hidden');
    return;
  }
  const btn = $('loginBtn');
  btn.disabled = true;
  btn.textContent = 'جاري الدخول…';
  // Safety net: Firebase should answer in seconds. If the request hangs
  // (slow/flaky network in the WebView), stop waiting after 20s and say so
  // instead of looking stuck forever on "جاري الدخول…".
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 12000));
  try {
    await Promise.race([signInWithEmailAndPassword(auth, email, password), timeout]);
    try { localStorage.setItem('mahra_admin_device', '1'); } catch { /* storage unavailable */ }
    $('loginPassword').value = '';
    // onAuthStateChanged flips to the panel.
  } catch (e) {
    err.textContent = e.message === 'timeout'
      ? 'الطلب اتأخر أوي — النت بطيء أو الطلب ماوصلش. اقفل التطبيق وافتحه تاني وحاول تاني.'
      : loginErrorMessage(e);
    err.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = 'دخول';
  }
}

$('loginBtn').addEventListener('click', doLogin);
$('loginPassword').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') doLogin();
});

$('logoutBtn').addEventListener('click', async () => {
  try { await signOut(auth); } catch { /* ignore */ }
  try { localStorage.removeItem('mahra_admin_device'); } catch { /* storage unavailable */ }
  panelLoaded = false;
  showLogin();
});

// ---------- today's message ----------
function loadTodayEditor() {
  const now = new Date();
  const { dayNumber, text } = todayMessage(now);
  $('todayDateAdmin').textContent = new Intl.DateTimeFormat('ar-EG', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  }).format(now) + ` — اليوم ${dayNumber}`;
  // Prefill with the remote override if one exists, else the bundled text.
  try {
    onSnapshot(doc(db, 'daily_messages', `day-${dayNumber}`), (snap) => {
      if (document.activeElement !== $('todayMessageInput')) {
        $('todayMessageInput').value = snap.exists() && snap.data().text ? snap.data().text : text;
      }
    }, () => {
      if (document.activeElement !== $('todayMessageInput')) $('todayMessageInput').value = text;
    });
  } catch {
    $('todayMessageInput').value = text;
  }
}

$('saveTodayMessageBtn').addEventListener('click', async () => {
  const { dayNumber } = todayMessage(new Date());
  const text = $('todayMessageInput').value.trim();
  if (!text) return;
  const btn = $('saveTodayMessageBtn');
  btn.disabled = true;
  try {
    await setDoc(doc(db, 'daily_messages', `day-${dayNumber}`), {
      day: dayNumber, text, updatedAt: serverTimestamp(), updatedBy: ADMIN_EMAIL,
    });
    markContentUpdated('message', 'أحمد حدّث رسالة اليوم');
    alert('تم حفظ رسالة اليوم، وهتوصل لكل الأجهزة فورًا.');
  } catch (e) {
    alert('تعذّر الحفظ: ' + (e.message || e));
  } finally {
    btn.disabled = false;
  }
});

// ---------- poems (full CRUD) ----------
// Writings ACCUMULATE: adding a new writing creates a NEW document
// (addDoc) and never touches the older ones; editing one writing updates
// only that doc and never changes its original createdAt. The date shown
// is the original createdAt, falling back to updatedAt when missing.
function poemDateText(p) {
  const t = p.createdAt || p.updatedAt;
  return t && t.toDate ? t.toDate().toLocaleDateString('ar-EG') : '';
}

function renderPoems() {
  const list = $('poemsList');
  const count = $('poemsCount');
  if (count) count.textContent = `عدد الكتابات: ${poemsCache.length} — كل كتابة جديدة بتتضاف هنا، والقديم بيفضل موجود بتاريخه.`;
  if (!poemsCache.length) {
    list.innerHTML = '<div class="empty">لسه مفيش كتابات…<br/>ضيف أول كتابة من الزرار اللي فوق.</div>';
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
    const row = document.createElement('div');
    row.className = 'btn-row';
    const edit = document.createElement('button');
    edit.className = 'btn small secondary';
    edit.textContent = 'تعديل';
    edit.onclick = () => startEditPoem(p);
    const del = document.createElement('button');
    del.className = 'btn small danger';
    del.textContent = 'حذف';
    del.onclick = () => deletePoem(p.id);
    row.append(edit, del);
    div.appendChild(row);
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

function startEditPoem(p) {
  editingPoemId = p.id;
  $('poemTitle').value = p.title || '';
  $('poemText').value = p.text || '';
  $('adminPoemForm').classList.remove('hidden');
  $('savePoemBtn').textContent = 'حفظ التعديل';
  $('poemText').focus();
}

async function deletePoem(id) {
  if (!confirm('تحذف الكتابة دي؟')) return;
  try {
    await deleteDoc(doc(db, 'poems', id));
    markContentUpdated('poem', 'تحديث جديد في كتابات أحمد');
  } catch (e) { alert('تعذّر الحذف: ' + (e.message || e)); }
}

$('addPoemBtn').addEventListener('click', () => {
  editingPoemId = null;
  $('poemTitle').value = '';
  $('poemText').value = '';
  $('savePoemBtn').textContent = 'حفظ الكتابة الجديدة';
  $('adminPoemForm').classList.remove('hidden');
  $('poemText').focus();
});
$('cancelPoemBtn').addEventListener('click', () => {
  editingPoemId = null;
  $('adminPoemForm').classList.add('hidden');
});
$('savePoemBtn').addEventListener('click', async () => {
  const title = $('poemTitle').value.trim();
  const text = $('poemText').value.trim();
  if (!text) { alert('اكتب النص الأول.'); return; }
  const btn = $('savePoemBtn');
  btn.disabled = true;
  const wasEditing = !!editingPoemId;
  try {
    if (editingPoemId) {
      await updateDoc(doc(db, 'poems', editingPoemId), { title, text, updatedAt: serverTimestamp() });
    } else {
      await addDoc(collection(db, 'poems'), { title, text, createdAt: serverTimestamp(), createdBy: ADMIN_EMAIL });
    }
    markContentUpdated('poem', wasEditing ? 'أحمد عدّل كتابة في كتابات أحمد' : 'أحمد أضاف كتابة جديدة في كتابات أحمد');
    editingPoemId = null;
    $('adminPoemForm').classList.add('hidden');
    $('poemTitle').value = '';
    $('poemText').value = '';
  } catch (e) {
    alert('تعذّر الحفظ: ' + (e.message || e));
  } finally {
    btn.disabled = false;
  }
});

// ---------- VIP visits (Ahmed vs Mahra) ----------
async function loadVipVisits() {
  const mahraTotal = $('vipMahraTotal');
  const ahmedTotal = $('vipAhmedTotal');
  const list = $('vipList');
  if (!list) return;
  if (mahraTotal) mahraTotal.textContent = 'جاري تحميل الزيارات…';
  if (ahmedTotal) ahmedTotal.textContent = '';
  list.innerHTML = '';
  try {
    const snap = await getDocs(query(collection(db, 'visits'), orderBy('at', 'desc'), limit(50)));
    const visits = [];
    snap.forEach((d) => {
      const v = d.data();
      if (v.at && v.at.toDate) visits.push(v);
    });
    // Visits logged before tagging have no `who` — they count as Mahra's.
    const whoOf = (v) => (v.who === 'ahmed' ? 'ahmed' : 'mahra');
    const mahraCount = visits.filter((v) => whoOf(v) === 'mahra').length;
    const ahmedCount = visits.length - mahraCount;
    if (mahraTotal) mahraTotal.textContent = `زيارات مهرة: ${mahraCount}`;
    if (ahmedTotal) ahmedTotal.textContent = `زيارات أحمد: ${ahmedCount}`;
    if (!visits.length) {
      list.innerHTML = '<p class="muted">لا توجد بيانات بعد أو لا توجد صلاحية للعرض.</p>';
      return;
    }
    visits.forEach((v) => {
      const who = whoOf(v);
      const div = document.createElement('div');
      div.className = 'vip-item';
      const tag = document.createElement('span');
      tag.className = 'vip-tag ' + (who === 'ahmed' ? 'vip-tag-ahmed' : 'vip-tag-mahra');
      tag.textContent = who === 'ahmed' ? 'أحمد' : 'مهرة';
      div.append(tag, document.createTextNode(fmtCairo.format(v.at.toDate())));
      list.appendChild(div);
    });
  } catch {
    if (mahraTotal) mahraTotal.textContent = '';
    if (ahmedTotal) ahmedTotal.textContent = '';
    list.innerHTML = '<p class="muted">لا توجد بيانات بعد أو لا توجد صلاحية للعرض.</p>';
  }
}

// ---------- message reads ----------
async function loadMessageReads() {
  const total = $('readsTotal');
  const list = $('readsList');
  if (!total || !list) return;
  total.textContent = 'جاري تحميل القراءات…';
  list.innerHTML = '';
  try {
    const snap = await getDocs(query(collection(db, 'message_reads'), orderBy('at', 'desc'), limit(50)));
    const reads = [];
    snap.forEach((d) => {
      const r = d.data();
      if (r.at && r.at.toDate) reads.push(r);
    });
    // Reads logged before tagging have no `who` — they count as Mahra's.
    const whoOf = (r) => (r.who === 'ahmed' ? 'ahmed' : 'mahra');
    const mahraCount = reads.filter((r) => whoOf(r) === 'mahra').length;
    const ahmedCount = reads.length - mahraCount;
    total.textContent = `قراءات مهرة: ${mahraCount} · قراءات أحمد: ${ahmedCount}`;
    if (!reads.length) {
      list.innerHTML = '<p class="muted">لا توجد بيانات بعد أو لا توجد صلاحية للعرض.</p>';
      return;
    }
    reads.forEach((r) => {
      const who = whoOf(r);
      const div = document.createElement('div');
      div.className = 'vip-item';
      const tag = document.createElement('span');
      tag.className = 'vip-tag ' + (who === 'ahmed' ? 'vip-tag-ahmed' : 'vip-tag-mahra');
      tag.textContent = who === 'ahmed' ? 'أحمد' : 'مهرة';
      const dayLabel = r.day ? `رسالة اليوم ${r.day}` : 'رسالة اليوم';
      div.append(tag, document.createTextNode(`${dayLabel} — ${fmtCairo.format(r.at.toDate())}`));
      list.appendChild(div);
    });
  } catch {
    total.textContent = '';
    list.innerHTML = '<p class="muted">لا توجد بيانات بعد أو لا توجد صلاحية للعرض.</p>';
  }
}

// ---------- section visits (Mahra's visits to each section) ----------
// A SEPARATE VIP box: Mahra's visits grouped by section (Daily Messages /
// كتابات أحمد / Photos), each with its date and time in Africa/Cairo,
// newest first. Live listener on `section_visits` (latest 50). Only
// Mahra's visits are ever written there; a missing `who` counts as Mahra,
// like the visits box.
const SECTION_LABELS = {
  messages: '💌 الرسائل اليومية',
  poems: '🪶 كتابات أحمد',
  garden: '🌹 حديقتنا',
  photos: '🖼️ الصور',
  themes: '🎨 الثيمات',
};
const SECTION_ORDER = ['messages', 'garden', 'photos', 'themes'];
let sectionVisitsUnsub = null;
function renderSectionVisits(visits) {
  const list = $('sectionVisitsList');
  if (!list) return;
  list.innerHTML = '';
  const bySection = { messages: [], garden: [], photos: [], themes: [] };
  visits.forEach((v) => {
    if (SECTION_ORDER.includes(v.section)) bySection[v.section].push(v);
  });
  SECTION_ORDER.forEach((section) => {
    const items = bySection[section];
    const group = document.createElement('div');
    group.className = 'section-visit-group';
    const title = document.createElement('h3');
    title.className = 'section-visit-title';
    title.textContent = SECTION_LABELS[section];
    const count = document.createElement('span');
    count.className = 'section-visit-count';
    count.textContent = ` · ${items.length} زيارة`;
    title.appendChild(count);
    group.appendChild(title);
    if (!items.length) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = 'لسه مفيش زيارات للقسم ده.';
      group.appendChild(empty);
    } else {
      items.forEach((v) => {
        const div = document.createElement('div');
        div.className = 'vip-item';
        div.textContent = fmtCairo.format(v.at.toDate());
        group.appendChild(div);
      });
    }
    list.appendChild(group);
  });
}
function loadSectionVisits() {
  const list = $('sectionVisitsList');
  if (!list) return;
  list.innerHTML = '<p class="muted">جاري تحميل الزيارات…</p>';
  if (sectionVisitsUnsub) { sectionVisitsUnsub(); sectionVisitsUnsub = null; }
  try {
    sectionVisitsUnsub = onSnapshot(
      query(collection(db, 'section_visits'), orderBy('at', 'desc'), limit(2000)),
      (snap) => {
        const visits = [];
        snap.forEach((d) => {
          const v = d.data();
          // Only Mahra's visits belong here (missing `who` counts as Mahra).
          if (v.at && v.at.toDate && v.who !== 'ahmed') visits.push(v);
        });
        renderSectionVisits(visits);
      },
      () => {
        list.innerHTML = '<p class="muted">لا توجد بيانات بعد أو لا توجد صلاحية للعرض.</p>';
      },
    );
  } catch {
    list.innerHTML = '<p class="muted">لا توجد بيانات بعد أو لا توجد صلاحية للعرض.</p>';
  }
}

$('vipRefreshBtn').addEventListener('click', loadVipVisits);
$('readsRefreshBtn').addEventListener('click', loadMessageReads);
$('sectionVisitsRefreshBtn').addEventListener('click', loadSectionVisits);

// ---------- photos (overview + admin delete) ----------
const photoSrc = (p) => p.url || p.imageData || '';

function renderAdminPhotos() {
  const grid = $('adminPhotosGrid');
  const empty = $('adminPhotosEmpty');
  grid.innerHTML = '';
  let shown = 0;
  photosCache.forEach((p, i) => {
    const src = photoSrc(p);
    if (!src) return;
    // Same dua the visitor sees: the stored `caption`, or the
    // deterministic fallback by gallery position for older photos.
    const caption = (p.caption || '').trim() || captionForIndex(i);
    const wrap = document.createElement('div');
    wrap.style.position = 'relative';
    const img = document.createElement('img');
    img.src = src;
    img.alt = 'صورة';
    img.loading = 'lazy';
    const cap = document.createElement('div');
    cap.className = 'photo-caption';
    cap.textContent = caption;
    const actions = document.createElement('div');
    actions.className = 'photo-admin-actions';
    const editCap = document.createElement('button');
    editCap.className = 'btn small secondary';
    editCap.textContent = '✏️ تعديل الدعاء';
    editCap.onclick = async () => {
      const next = prompt('الدعاء تحت الصورة:', p.caption || caption);
      if (next === null) return; // cancelled — keep the current caption
      try {
        await updateDoc(doc(db, 'photos', p.id), { caption: next.trim().slice(0, 120) });
      } catch (e) { alert('تعذّر الحفظ: ' + (e.message || e)); }
    };
    actions.append(editCap);
    const del = document.createElement('button');
    del.className = 'btn small danger';
    del.textContent = 'حذف';
    del.style.cssText = 'position:absolute;top:6px;inset-inline-start:6px;padding:4px 10px;font-size:12px';
    del.onclick = async () => {
      if (!confirm('تحذف الصورة دي؟')) return;
      try { await deleteDoc(doc(db, 'photos', p.id)); } catch (e) { alert('تعذّر الحذف: ' + (e.message || e)); }
    };
    wrap.append(img, cap, actions, del);
    grid.appendChild(wrap);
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
      renderAdminPhotos();
    }, () => renderAdminPhotos());
  } catch {
    renderAdminPhotos();
  }
}

// ---------- bouquet, bottle, garden admin ----------
async function sendBouquet() {
  const btn = $('sendBouquetBtn');
  const status = $('bouquetStatus');
  btn.disabled = true;
  try {
    const message = $('bouquetInput').value.trim();
    await setDoc(doc(db, 'bouquet', 'current'), { message, at: serverTimestamp() });
    await markContentUpdated('bouquet', 'أحمد بعتلك بوكيه ورد 💐');
    $('bouquetInput').value = '';
    status.textContent = 'البوكيه اتبعت 💐 هيوصلها إشعار وهيظهر لها في التطبيق.';
  } catch {
    status.textContent = 'حصلت مشكلة والبوكيه متبعتش، حاول تاني.';
  }
  btn.disabled = false;
}
$('sendBouquetBtn').addEventListener('click', sendBouquet);

function listenBottleAdmin() {
  try {
    onSnapshot(collection(db, 'bottle_messages'), (snap) => {
      const items = [];
      snap.forEach((d) => items.push({ id: d.id, ...d.data() }));
      items.sort((a, b) => {
        const tOf = (d) => (d.at && d.at.toMillis ? d.at.toMillis() : 0);
        return tOf(b) - tOf(a);
      });
      $('bottleCount').textContent = items.length
        ? `في الزجاجة ${items.length} رسالة.`
        : 'الزجاجة فاضية — مهرة بتشوف رسائل تجريبية لحد ما تضيف رسائلك.';
      const list = $('bottleList');
      list.innerHTML = '';
      items.forEach((it) => {
        const div = document.createElement('div');
        div.className = 'vip-item';
        const del = document.createElement('button');
        del.className = 'btn small danger';
        del.textContent = 'حذف';
        del.onclick = () => deleteDoc(doc(db, 'bottle_messages', it.id)).catch(() => {});
        div.append(document.createTextNode(it.text + ' '), del);
        list.appendChild(div);
      });
    }, () => {});
  } catch { /* silent */ }
}
$('addBottleBtn').addEventListener('click', async () => {
  const text = $('bottleInput').value.trim();
  if (!text) return;
  $('bottleInput').value = '';
  try {
    await addDoc(collection(db, 'bottle_messages'), { text, at: serverTimestamp() });
  } catch { /* silent */ }
});

async function loadGardenList(collectionName, listId, render) {
  const list = $(listId);
  if (!list) return;
  try {
    const snap = await getDocs(query(collection(db, collectionName), orderBy('at', 'desc'), limit(30)));
    const items = [];
    snap.forEach((d) => { const v = d.data(); if (v.at && v.at.toDate) items.push(v); });
    list.innerHTML = '';
    if (!items.length) {
      list.innerHTML = '<p class="muted">لسه مفيش حاجة.</p>';
      return;
    }
    items.forEach((v) => {
      const div = document.createElement('div');
      div.className = 'vip-item';
      div.textContent = render(v) + ' — ' + fmtCairo.format(v.at.toDate());
      list.appendChild(div);
    });
  } catch {
    list.innerHTML = '<p class="muted">لا توجد بيانات بعد أو لا توجد صلاحية للعرض.</p>';
  }
}
function loadGardenAdmin() {
  try {
    onSnapshot(doc(db, 'garden', 'state'), (snap) => {
      const el = $('gardenAdminStatus');
      if (!el) return;
      if (!snap.exists()) { el.textContent = 'الوردة لسه متسقتش ولا مرة.'; return; }
      const d = snap.data();
      el.textContent = `الوردة: ${d.streak || 1} يوم ورا بعض · اتسقت ${d.total || 0} يوم في المجمل · آخر مرة ${d.lastDay || '—'}`;
    }, () => {});
  } catch { /* silent */ }
  loadGardenList('moods', 'moodsList', (v) => `${v.emoji || ''} ${v.label || v.mood || ''}`);
  loadGardenList('wishes', 'wishesList', (v) => `⭐ ${v.text || ''}`);
  loadGardenList('gratitude', 'gratitudeAdminList', (v) => `🤍 ${v.text || ''}`);
}
$('gardenRefreshBtn').addEventListener('click', loadGardenAdmin);

function listenWordFlowersAdmin() {
  try {
    onSnapshot(collection(db, 'word_flowers'), (snap) => {
      const items = [];
      snap.forEach((d) => items.push({ id: d.id, ...d.data() }));
      items.sort((a, b) => {
        const tOf = (d) => (d.at && d.at.toMillis ? d.at.toMillis() : 0);
        return tOf(b) - tOf(a);
      });
      $('wordFlowerCount').textContent = items.length
        ? `مزروع ${items.length} وردة في حديقة مهرة.`
        : 'لسه مفيش ورد مزروع.';
      const list = $('wordFlowerList');
      list.innerHTML = '';
      items.forEach((it) => {
        const div = document.createElement('div');
        div.className = 'vip-item';
        const del = document.createElement('button');
        del.className = 'btn small danger';
        del.textContent = 'حذف';
        del.onclick = () => deleteDoc(doc(db, 'word_flowers', it.id)).catch(() => {});
        div.append(document.createTextNode('🌸 ' + it.text + ' '), del);
        list.appendChild(div);
      });
    }, () => {});
  } catch { /* silent */ }
}
$('addWordFlowerBtn').addEventListener('click', async () => {
  const text = $('wordFlowerInput').value.trim();
  if (!text) return;
  $('wordFlowerInput').value = '';
  try {
    await addDoc(collection(db, 'word_flowers'), { text, at: serverTimestamp() });
  } catch { /* silent */ }
});

// Warm up the Auth connection so sign-in is faster when Ahmed taps دخول.
try { fetch('https://identitytoolkit.googleapis.com/', { mode: 'no-cors' }).catch(() => {}); } catch { /* ignore */ }
