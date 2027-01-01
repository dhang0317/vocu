import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  type Firestore,
} from 'firebase/firestore';

const firebaseConfig = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY || 'AIzaSyALN2XulFFEqp27bX9Awk4W4exd-Ps5was',
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || 'vocu-9b4a1.firebaseapp.com',
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || 'vocu-9b4a1',
  storageBucket:
    process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || 'vocu-9b4a1.firebasestorage.app',
  messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || '989029634348',
  appId:
    process.env.NEXT_PUBLIC_FIREBASE_APP_ID || '1:989029634348:web:47b7e34367b496232c5c89',
  measurementId: process.env.NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID || 'G-290CSNPKZH',
};

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);

// Expose the active app's project ID so server status endpoints report
// the same Firebase project that the Firestore client actually uses.
export const firebaseProjectId = app.options.projectId ?? null;

function createDb(): Firestore {
  if (typeof window === 'undefined') {
    return getFirestore(app);
  }
  try {
    return initializeFirestore(app, {
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager(),
      }),
    });
  } catch {
    return getFirestore(app);
  }
}

export const db = createDb();
