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

const LEGACY_APP_STORAGE_PREFIXES = [
  'harvester_',
  'fleet_join_ack_',
  'user_phone_',
  'harvesters_'
];

const LEGACY_APP_STORAGE_KEYS = new Set([
  'harvesters_list',
  'defaultHarvester',
  'defaultRatePerAcre',
  'preferredUnit',
  'notificationsEnabled',
  'currencyFormat',
  'theme',
  'language',
  'user_name',
  'businessName',
  'chunk_reload_ts'
]);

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

  private isLegacyAppKey(key: string): boolean {
    if (!key) return false;
    // Never delete Firebase Auth SDK persistence keys (firebase:authUser:*, firebase:persistence:*)
    if (key.startsWith('firebase:') || key.startsWith('firebaseui:')) {
      return false;
    }
    if (LEGACY_APP_STORAGE_KEYS.has(key)) return true;
    return LEGACY_APP_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix));
  }

  /**
   * Purges ONLY legacy application keys from browser storage without ever touching
   * Firebase Auth JWT / Refresh Token persistence entries.
   */
  purgeLegacyBrowserStorage(): void {
    const cleanStorage = (storage: Storage | undefined) => {
      if (!storage) return;
      try {
        const keysToRemove: string[] = [];
        for (let i = 0; i < storage.length; i++) {
          const k = storage.key(i);
          if (k && this.isLegacyAppKey(k)) {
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

  clearSensitiveSessionData(): void {
    this.runtimeStore.reset();
    this.tokenExpiryMs = 0;
    this.purgeLegacyBrowserStorage();
  }

  async logout(): Promise<void> {
    this.clearSensitiveSessionData();
    this.currentUser.set(null);
    return signOut(this.auth);
  }

  getCurrentUser(): User | null {
    return this.auth.currentUser;
  }
}
