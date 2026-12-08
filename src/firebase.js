// Firebase config for the Mahra project (mahra-10957) — Mø7rtÿ app.
// The web apiKey below is a public client identifier, not a secret password.
import { initializeApp } from 'firebase/app';
import { getFirestore } from 'firebase/firestore';
import { getAuth } from 'firebase/auth';
import { getStorage } from 'firebase/storage';

const firebaseConfig = {
  "apiKey": "AIzaSyA4W4S89fuWGob6lWJbroCJ45Q0_ri-g1I",
  "authDomain": "mahra-10957.firebaseapp.com",
  "projectId": "mahra-10957",
  "storageBucket": "mahra-10957.firebasestorage.app",
  "messagingSenderId": "760225346773",
  "appId": "1:760225346773:web:9d1bbe9a26c390651dde5c"
};

export const app = initializeApp(firebaseConfig);
export const db = getFirestore(app);
export const auth = getAuth(app);
export const storage = getStorage(app);
export const ADMIN_EMAIL = 'ahmedmohamedabdullah132006@gmail.com';
export const START_DATE = '2026-12-08';
