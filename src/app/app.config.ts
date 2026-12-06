import { provideFirebaseApp } from '@angular/fire/app';
import { ApplicationConfig, provideBrowserGlobalErrorListeners, provideZonelessChangeDetection } from '@angular/core';
import { provideRouter, withHashLocation, withNavigationErrorHandler } from '@angular/router';
import { provideAnimationsAsync } from '@angular/platform-browser/animations/async';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { routes } from './app.routes';
import { provideFirestore } from '@angular/fire/firestore';
import { provideAuth } from '@angular/fire/auth';
import { initializeApp, getApp } from 'firebase/app';
import {
  getFirestore,
  initializeFirestore,
  memoryLocalCache,
  persistentLocalCache,
  persistentMultipleTabManager
} from 'firebase/firestore';
import {
  browserLocalPersistence,
  getAuth,
  indexedDBLocalPersistence,
  initializeAuth
} from 'firebase/auth';
import { Capacitor } from '@capacitor/core';
import { DateAdapter, MAT_DATE_FORMATS, MAT_DATE_LOCALE } from '@angular/material/core';
import { CustomDateAdapter, CUSTOM_DATE_FORMATS } from './core/adapters/custom-date-adapter';
import { apiInterceptor } from './core/interceptors/api.interceptor';


// Your web app's Firebase configuration
const firebaseConfig = {
  apiKey: "AIzaSyDOeKhANqqFns6voixH0ugud6LF0ABoxOE",
  authDomain: "harvester-tracker-f6cab.firebaseapp.com",
  databaseURL: "https://harvester-tracker-f6cab-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "harvester-tracker-f6cab",
  storageBucket: "harvester-tracker-f6cab.firebasestorage.app",
  messagingSenderId: "342892753940",
  appId: "1:342892753940:web:57b24d103ce61ad0d1e301"
};

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideZonelessChangeDetection(),
    provideRouter(
      routes,
      withHashLocation(),
      withNavigationErrorHandler((error) => {
        const msg = error.error?.message || String(error.error || '');
        if (/Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk/i.test(msg)) {
          try {
            const state = (window.history.state && typeof window.history.state === 'object') ? window.history.state : {};
            const lastReload = Number(state.chunkReloadTs || 0);
            const now = Date.now();
            if (!lastReload || now - lastReload > 8000) {
              window.history.replaceState({ ...state, chunkReloadTs: now }, '');
              window.location.reload();
            }
          } catch {}
        }
      })
    ),
    provideAnimationsAsync(),
    provideHttpClient(withInterceptors([apiInterceptor])),
    provideFirebaseApp(() => initializeApp(firebaseConfig)),
    provideFirestore(() => {
      const app = getApp();
      try {
        if (Capacitor.isNativePlatform()) {
          return initializeFirestore(app, {
            localCache: memoryLocalCache(),
            experimentalAutoDetectLongPolling: true
          });
        }
        return initializeFirestore(app, {
          localCache: persistentLocalCache({
            tabManager: persistentMultipleTabManager()
          })
        });
      } catch {
        return getFirestore(app);
      }
    }),
    provideAuth(() => {
      const app = getApp();
      try {
        if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'ios') {
          return initializeAuth(app, {
            persistence: [browserLocalPersistence]
          });
        }
        return initializeAuth(app, {
          persistence: [indexedDBLocalPersistence, browserLocalPersistence]
        });
      } catch {
        return getAuth(app);
      }
    }),
    { provide: DateAdapter, useClass: CustomDateAdapter },
    { provide: MAT_DATE_FORMATS, useValue: CUSTOM_DATE_FORMATS },
    { provide: MAT_DATE_LOCALE, useValue: 'en-GB' }
  ]
};
