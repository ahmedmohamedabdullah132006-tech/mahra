// ---------- Themes (الثيمات) ----------
// The theme choice is SHARED: it lives in Firestore at collection
// `theme`, document `current` {themeId, updatedAt, updatedBy}. Every app
// instance subscribes with onSnapshot, so when Mahra picks a theme it
// changes on Ahmed's phone too, and vice versa. Firestore is the source
// of truth once it arrives; localStorage (`mahra_theme`) is only a
// cache for instant paint before Firestore loads.
// FAIL-SAFE: if the Firestore read or write fails (e.g. the security
// rules for `theme` are not published yet), the theme is applied locally
// only — the app never crashes, freezes, or blocks.
import { doc, setDoc, onSnapshot, serverTimestamp } from 'firebase/firestore';
import { db, auth, ADMIN_EMAIL } from './firebase.js';

export const THEME_CACHE_KEY = 'mahra_theme';
export const DEFAULT_THEME_ID = 'mahra';

// Full palette lives in styles.css as html[data-theme="id"] variable
// blocks; this object carries only what JS needs: the Arabic name, the
// colors for the card mini-preview, and the theme-color meta value.
export const THEMES = [
  { id: 'mahra', name: 'مهرة الوردي', bg1: '#1d0f1e', bg3: '#3a1a2e', ink: '#fdf6f0', accent: '#f9a8d4', accent2: '#e56b9c', meta: '#1d0f1e' },
  { id: 'night-blue', name: 'ليلة هادية', bg1: '#070a1d', bg3: '#141a45', ink: '#eef2ff', accent: '#a5b4fc', accent2: '#7dd3fc', meta: '#070a1d' },
  { id: 'royal-gold', name: 'ذهبي ملكي', bg1: '#171208', bg3: '#3a2a12', ink: '#fff8e7', accent: '#f5c86b', accent2: '#e8a33d', meta: '#171208' },
  { id: 'sky', name: 'سماء صافية', bg1: '#0a1e2e', bg3: '#1b5568', ink: '#ecfeff', accent: '#7dd3fc', accent2: '#5eead4', meta: '#0a1e2e' },
  { id: 'violet', name: 'بنفسجي حالم', bg1: '#150a2e', bg3: '#3b1d63', ink: '#f5f3ff', accent: '#c4b5fd', accent2: '#e879f9', meta: '#150a2e' },
  { id: 'mint', name: 'نعناعي هادي', bg1: '#081a16', bg3: '#14463a', ink: '#ecfdf5', accent: '#6ee7b7', accent2: '#5eead4', meta: '#081a16' },
  { id: 'peach', name: 'خوخي دافي', bg1: '#26120e', bg3: '#54281a', ink: '#fff7ed', accent: '#fdba74', accent2: '#fb923c', meta: '#26120e' },
  { id: 'crimson', name: 'وردة حمرا', bg1: '#20060e', bg3: '#4d1224', ink: '#fff1f2', accent: '#fb7185', accent2: '#f43f5e', meta: '#20060e' },
  { id: 'silver', name: 'فضي أنيق', bg1: '#121417', bg3: '#2e323a', ink: '#f9fafb', accent: '#e5e7eb', accent2: '#a5b4fc', meta: '#121417' },
  { id: 'mocha', name: 'موكا', bg1: '#170f0a', bg3: '#3b2718', ink: '#fdf6ec', accent: '#d6a679', accent2: '#e7c9a9', meta: '#170f0a' },
];

const themeById = (id) => THEMES.find((t) => t.id === id) || THEMES[0];
const isKnownTheme = (id) => THEMES.some((t) => t.id === id);

let currentThemeId = DEFAULT_THEME_ID;

// Who is picking (informational only, stored in the Firestore doc):
// 'ahmed' when this device is the admin, otherwise 'mahra'. Same
// detection as the rest of the app: the admin-device flag, or a signed-in
// admin user.
function resolveUpdatedBy() {
  try {
    if (localStorage.getItem('mahra_admin_device') === '1') return 'ahmed';
  } catch { /* ignore */ }
  try {
    const user = auth.currentUser;
    if (user && (user.email || '').toLowerCase() === ADMIN_EMAIL) return 'ahmed';
  } catch { /* ignore */ }
  return 'mahra';
}

// Apply a theme instantly: set the data-theme attribute (the CSS
// variables do the rest), update the theme-color meta tag, cache it
// locally, and mark the active card with a ✓.
export function applyTheme(themeId) {
  const theme = themeById(themeId);
  currentThemeId = theme.id;
  try {
    if (theme.id === DEFAULT_THEME_ID) {
      document.documentElement.removeAttribute('data-theme');
    } else {
      document.documentElement.setAttribute('data-theme', theme.id);
    }
  } catch { /* ignore */ }
  try {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme.meta);
  } catch { /* ignore */ }
  try { localStorage.setItem(THEME_CACHE_KEY, theme.id); } catch { /* ignore */ }
  try {
    document.querySelectorAll('.theme-card').forEach((card) => {
      const active = card.dataset.themeId === theme.id;
      card.classList.toggle('active', active);
      const check = card.querySelector('.theme-check');
      if (check) check.classList.toggle('hidden', !active);
    });
  } catch { /* ignore */ }
  return theme;
}

export function getCachedTheme() {
  try {
    const id = localStorage.getItem(THEME_CACHE_KEY);
    return isKnownTheme(id) ? id : DEFAULT_THEME_ID;
  } catch {
    return DEFAULT_THEME_ID;
  }
}

// Render the 10 theme cards into #themeGrid. Each card's preview is
// painted from the theme's own palette (inline styles), so it shows the
// theme itself, not the currently active one.
export function renderThemeGrid() {
  const grid = document.getElementById('themeGrid');
  if (!grid) return;
  grid.innerHTML = '';
  THEMES.forEach((theme) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'theme-card';
    card.dataset.themeId = theme.id;
    const preview = document.createElement('div');
    preview.className = 'theme-preview';
    preview.style.background = `linear-gradient(135deg, ${theme.bg1}, ${theme.bg3})`;
    const title = document.createElement('span');
    title.className = 'tp-title';
    title.textContent = 'مهرة ♡';
    title.style.color = theme.ink;
    const sub = document.createElement('span');
    sub.className = 'tp-sub';
    sub.textContent = 'رسالة اليوم';
    sub.style.color = theme.ink;
    const pill = document.createElement('span');
    pill.className = 'tp-pill';
    pill.style.background = `linear-gradient(135deg, ${theme.accent}, ${theme.accent2})`;
    preview.append(title, sub, pill);
    const check = document.createElement('span');
    check.className = 'theme-check hidden';
    check.textContent = '✓';
    const name = document.createElement('p');
    name.className = 'theme-name';
    name.textContent = theme.name;
    card.append(preview, check, name);
    card.addEventListener('click', () => selectTheme(theme.id));
    grid.appendChild(card);
  });
  applyTheme(currentThemeId);
}

// Tap a card: apply instantly, then save to Firestore so it changes on
// the other phone too. A failed write (rules not published yet, offline)
// is silent — the theme stays applied locally.
async function selectTheme(themeId) {
  const theme = applyTheme(themeId);
  const status = document.getElementById('themeStatus');
  try {
    await setDoc(doc(db, 'theme', 'current'), {
      themeId: theme.id,
      updatedAt: serverTimestamp(),
      updatedBy: resolveUpdatedBy(),
    }, { merge: true });
    if (status) status.textContent = `تم تطبيق ثيم «${theme.name}» ♡`;
  } catch {
    // Local-only: applied here, will sync once rules/network allow.
    if (status) status.textContent = `تم تطبيق ثيم «${theme.name}» ♡`;
  }
}

// Live sync: whenever theme/current changes (on either phone), apply it
// here. A failed subscribe (rules not published yet) is silent — the
// cached theme stays.
function listenTheme() {
  try {
    onSnapshot(doc(db, 'theme', 'current'), (snap) => {
      if (!snap.exists()) return;
      const id = snap.data() && snap.data().themeId;
      if (isKnownTheme(id) && id !== currentThemeId) applyTheme(id);
    }, () => {});
  } catch { /* silent */ }
}

// Boot: paint the cached theme immediately (the head inline script
// already set it pre-paint; this re-applies it for the meta tag and the
// card checkmarks), render the grid, then subscribe for live sync.
export function initThemes() {
  currentThemeId = getCachedTheme();
  renderThemeGrid();
  applyTheme(currentThemeId);
  listenTheme();
}
