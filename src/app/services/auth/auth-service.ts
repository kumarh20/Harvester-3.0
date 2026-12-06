import { Injectable, OnDestroy, computed, signal } from '@angular/core';
import { Auth } from '@angular/fire/auth';
import {
  browserLocalPersistence,
  createUserWithEmailAndPassword,
  indexedDBLocalPersistence,
  onIdTokenChanged,
  setPersistence,
  signInWithEmailAndPassword,
  signOut,
  type Unsubscribe,
  type User
} from 'firebase/auth';
import { FleetRuntimeStore } from '../../core/services/fleet-runtime.store';
import { waitForAuthReady } from '../../core/utils/firebase-auth.utils';

// Refresh JWT proactively when less than 5 minutes remain before expiry
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;

@Injectable({ providedIn: 'root' })
export class AuthService implements OnDestroy {
  readonly currentUser = signal<User | null>(null);
  readonly authReady = signal<boolean>(false);
  readonly isAuthenticated = computed(() => !!this.currentUser());

  private idTokenUnsubscribe: Unsubscribe | null = null;
  private visibilityListener: (() => void) | null = null;
  private tokenExpiryMs = 0;

  constructor(
    private auth: Auth,
    private runtimeStore: FleetRuntimeStore
  ) {
    this.purgeLegacyBrowserStorage();
    void this.initTokenLifecycle();
  }

  private async initTokenLifecycle(): Promise<void> {
    await waitForAuthReady(this.auth).catch(() => null);
    this.currentUser.set(this.auth.currentUser);
    this.authReady.set(true);

    this.idTokenUnsubscribe = onIdTokenChanged(this.auth, async (user) => {
      this.currentUser.set(user);
      if (user) {
        try {
          const result = await user.getIdTokenResult();
          this.tokenExpiryMs = new Date(result.expirationTime).getTime() || 0;
        } catch {
          this.tokenExpiryMs = 0;
        }
      } else {
        this.tokenExpiryMs = 0;
      }
    });

    if (typeof document !== 'undefined') {
      this.visibilityListener = () => {
        if (document.visibilityState === 'visible' && this.auth.currentUser) {
          void this.ensureFreshTokenIfNeeded();
        }
      };
      document.addEventListener('visibilitychange', this.visibilityListener);
    }
  }

  ngOnDestroy(): void {
    this.idTokenUnsubscribe?.();
    this.idTokenUnsubscribe = null;
    if (typeof document !== 'undefined' && this.visibilityListener) {
      document.removeEventListener('visibilitychange', this.visibilityListener);
      this.visibilityListener = null;
    }
  }

  // Convert phone to email for standard Firebase Email/Password auth
  private phoneToEmail(phone: string): string {
    return `${phone}@harvester.app`;
  }

  /**
   * Ensure Firebase Auth session persistence (IndexedDB + localStorage fallback)
   * is active so JWT ID tokens and Refresh tokens survive page reloads.
   */
  async ensureSessionPersistence(): Promise<void> {
    try {
      await setPersistence(this.auth, indexedDBLocalPersistence);
      return;
    } catch {}
    try {
      await setPersistence(this.auth, browserLocalPersistence);
    } catch {}
  }

  /**
   * Wait until Firebase Auth has finished hydrating the persisted session from storage.
   */
  async waitForSessionRestore(): Promise<User | null> {
    const user = await waitForAuthReady(this.auth);
    this.currentUser.set(user);
    this.authReady.set(true);
    return user;
  }

  /**
   * Returns a valid Firebase JWT ID token, automatically renewing it via Firebase's
   * Refresh Token if forced or if it is within 5 minutes of expiry.
   */
  async getValidJwtToken(forceRefresh = false): Promise<string | null> {
    const user = this.auth.currentUser || (await this.waitForSessionRestore());
    if (!user) return null;

    const shouldRefresh =
      forceRefresh ||
      !this.tokenExpiryMs ||
      Date.now() + TOKEN_REFRESH_BUFFER_MS >= this.tokenExpiryMs;

    try {
      const token = await user.getIdToken(shouldRefresh);
      const result = await user.getIdTokenResult().catch(() => null);
      if (result?.expirationTime) {
        this.tokenExpiryMs = new Date(result.expirationTime).getTime() || 0;
      }
      return token;
    } catch {
      return null;
    }
  }

  private async ensureFreshTokenIfNeeded(): Promise<void> {
    if (!this.auth.currentUser) return;
    if (!this.tokenExpiryMs || Date.now() + TOKEN_REFRESH_BUFFER_MS >= this.tokenExpiryMs) {
      await this.getValidJwtToken(true);
    }
  }

  async signup(phone: string, password: string): Promise<User> {
    await this.ensureSessionPersistence();
    const email = this.phoneToEmail(phone);
    const result = await createUserWithEmailAndPassword(
      this.auth,
      email,
      password
    );
    this.currentUser.set(result.user);
    return result.user;
  }

  async login(phone: string, password: string): Promise<User> {
    await this.ensureSessionPersistence();
    const email = this.phoneToEmail(phone);
    const result = await signInWithEmailAndPassword(
      this.auth,
      email,
      password
    );
    this.currentUser.set(result.user);
    return result.user;
  }

  private isProtectedAuthPersistenceKey(key: string): boolean {
    if (!key) return false;
    return (
      key.startsWith('firebase:authUser:AIzaSyDOeKhANqqFns6voixH0ugud6LF0ABoxOE:') ||
      key.startsWith('firebase:persistence:AIzaSyDOeKhANqqFns6voixH0ugud6LF0ABoxOE:')
    );
  }

  /**
   * Removes all accumulated browser storage keys (including stale firestore_clients_*,
   * heartbeat entries, and legacy app keys) on every load/refresh while preserving ONLY
   * the active Firebase Auth JWT / Refresh Token persistence key (if fallback persistence is active).
   */
  purgeLegacyBrowserStorage(clearAllIncludingAuth = false): void {
    const cleanStorage = (storage: Storage | undefined) => {
      if (!storage) return;
      try {
        if (clearAllIncludingAuth) {
          storage.clear();
          return;
        }
        const keysToRemove: string[] = [];
        for (let i = 0; i < storage.length; i++) {
          const k = storage.key(i);
          if (k && !this.isProtectedAuthPersistenceKey(k)) {
            keysToRemove.push(k);
          }
        }
        for (const k of keysToRemove) {
          storage.removeItem(k);
        }
      } catch {}
    };

    if (typeof window !== 'undefined') {
      cleanStorage(window.localStorage);
      cleanStorage(window.sessionStorage);
    }
  }

  clearSensitiveSessionData(clearAllIncludingAuth = false): void {
    this.runtimeStore.reset();
    this.tokenExpiryMs = 0;
    this.purgeLegacyBrowserStorage(clearAllIncludingAuth);
  }

  async logout(): Promise<void> {
    this.clearSensitiveSessionData(true);
    this.currentUser.set(null);
    return signOut(this.auth);
  }

  getCurrentUser(): User | null {
    return this.auth.currentUser;
  }
}
