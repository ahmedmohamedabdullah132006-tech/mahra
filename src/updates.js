// Shared "what's new" marker: when the admin adds/updates content, record it
// in Firestore meta/updates so visitors see the in-app "something new"
// banner. Used by the main app (photo adds) and the admin page.
import { doc, setDoc, serverTimestamp } from 'firebase/firestore';
import { db } from './firebase.js';

export async function markContentUpdated(kind, label) {
  try {
    await setDoc(doc(db, 'meta', 'updates'), {
      updatedAt: serverTimestamp(), kind, label,
    });
  } catch { /* silent — rules may block */ }
}
