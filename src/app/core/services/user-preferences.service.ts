import { Injectable, signal } from '@angular/core';
import { Auth } from '@angular/fire/auth';
import { Firestore } from '@angular/fire/firestore';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { observeAuthState } from '../utils/firebase-auth.utils';
import type { DefaultRecordFilterSetting } from './ui-preferences.service';

export type LandUnitPreference = 'acre' | 'bigha' | 'hectare';

export interface CloudUserPreferences {
  theme: 'light' | 'dark';
  language: 'hi' | 'en';
  notificationsEnabled: boolean;
  showNavLabels: boolean;
  defaultRecordFilter: DefaultRecordFilterSetting;
  preferredUnit: LandUnitPreference;
  currencyFormat: string;
  defaultRatePerAcre: number;
  bighaPerAcre: number;
}

export const DEFAULT_USER_PREFERENCES: CloudUserPreferences = {
  theme: 'light',
  language: 'en',
  notificationsEnabled: true,
  showNavLabels: false,
  defaultRecordFilter: 'today',
  preferredUnit: 'acre',
  currencyFormat: 'hi-IN',
  defaultRatePerAcre: 2500,
  bighaPerAcre: 1.6
};

/**
 * Persists user preferences in Firestore (`users/{uid}.preferences`) and holds them
 * in-memory using Angular signals with zero browser localStorage/sessionStorage dependency.
 */
@Injectable({
  providedIn: 'root'
})
export class UserPreferencesService {
  private prefsSignal = signal<CloudUserPreferences>({ ...DEFAULT_USER_PREFERENCES });
  public readonly preferences = this.prefsSignal.asReadonly();

  private loadedForUid: string | null = null;
  private listeners: Array<(prefs: CloudUserPreferences) => void> = [];

  constructor(
    private firestore: Firestore,
    private auth: Auth
  ) {
    observeAuthState(this.auth).subscribe((user) => {
      if (user) {
        if (this.loadedForUid !== user.uid) {
          this.loadFromFirestore(user.uid);
        }
      } else {
        this.loadedForUid = null;
        this.resetToDefaults();
      }
    });
  }

  onPreferencesLoaded(cb: (prefs: CloudUserPreferences) => void): void {
    this.listeners.push(cb);
  }

  async loadFromFirestore(uidOverride?: string): Promise<CloudUserPreferences> {
    const uid = uidOverride || this.auth.currentUser?.uid;
    if (!uid) {
      return this.prefsSignal();
    }

    try {
      const userRef = doc(this.firestore, 'users', uid);
      const snap = await getDoc(userRef);
      if (snap.exists()) {
        const data = snap.data();
        const remote = data?.['preferences'] as Partial<CloudUserPreferences> | undefined;
        if (remote && typeof remote === 'object') {
          const merged: CloudUserPreferences = {
            theme: remote.theme === 'dark' ? 'dark' : 'light',
            language: remote.language === 'hi' ? 'hi' : 'en',
            notificationsEnabled: remote.notificationsEnabled !== false,
            showNavLabels: remote.showNavLabels === true,
            defaultRecordFilter:
              remote.defaultRecordFilter === 'today' ||
              remote.defaultRecordFilter === 'week' ||
              remote.defaultRecordFilter === 'month' ||
              remote.defaultRecordFilter === 'all'
                ? remote.defaultRecordFilter
                : 'today',
            preferredUnit:
              remote.preferredUnit === 'bigha' || remote.preferredUnit === 'hectare'
                ? remote.preferredUnit
                : 'acre',
            currencyFormat:
              typeof remote.currencyFormat === 'string' && remote.currencyFormat.trim()
                ? remote.currencyFormat
                : 'hi-IN',
            defaultRatePerAcre:
              typeof remote.defaultRatePerAcre === 'number' && remote.defaultRatePerAcre > 0
                ? remote.defaultRatePerAcre
                : 2500,
            bighaPerAcre:
              typeof remote.bighaPerAcre === 'number' && remote.bighaPerAcre > 0
                ? remote.bighaPerAcre
                : 1.6
          };
          this.loadedForUid = uid;
          this.prefsSignal.set(merged);
          this.listeners.forEach((cb) => cb(merged));
          return merged;
        }
      }
      this.loadedForUid = uid;
    } catch (err) {
      console.debug('Preferences load skipped/fallback:', err);
    }
    return this.prefsSignal();
  }

  async updatePreferences(partial: Partial<CloudUserPreferences>): Promise<void> {
    const next: CloudUserPreferences = {
      ...this.prefsSignal(),
      ...partial
    };
    this.prefsSignal.set(next);

    const uid = this.auth.currentUser?.uid;
    if (!uid) return;

    try {
      const userRef = doc(this.firestore, 'users', uid);
      await setDoc(userRef, { preferences: next }, { merge: true });
    } catch (err) {
      console.warn('Could not persist preferences to Firestore:', err);
    }
  }

  async resetAllSettingsToDefaults(): Promise<void> {
    const defaults: CloudUserPreferences = { ...DEFAULT_USER_PREFERENCES };
    this.prefsSignal.set(defaults);
    this.listeners.forEach((cb) => cb(defaults));

    const uid = this.auth.currentUser?.uid;
    if (!uid) return;

    try {
      const userRef = doc(this.firestore, 'users', uid);
      await setDoc(userRef, { preferences: defaults }, { merge: true });
    } catch (err) {
      console.warn('Could not reset preferences in Firestore:', err);
    }
  }

  private resetToDefaults(): void {
    const defaults: CloudUserPreferences = { ...DEFAULT_USER_PREFERENCES };
    this.prefsSignal.set(defaults);
    this.listeners.forEach((cb) => cb(defaults));
  }
}
