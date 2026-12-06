import { Injectable, signal, computed } from '@angular/core';
import { Firestore } from '@angular/fire/firestore';
import {
  collection,
  doc,
  setDoc,
  getDoc,
  deleteDoc,
  getDocs,
  query,
  where
} from 'firebase/firestore';
import { Auth } from '@angular/fire/auth';
import { Season, getSeasonDisplayLabel } from '../models/season.model';
import { observeAuthState } from '../utils/firebase-auth.utils';

const SEASONS_CACHE_KEY = 'harvester_seasons_cache';

export const DEFAULT_INITIAL_SEASONS: Season[] = [
  {
    id: 'season_wheat_2026',
    name: 'गेहूं सीज़न (Rabi)',
    startMonth: 2,
    endMonth: 5,
    year: 2026,
    isDefault: true
  },
  {
    id: 'season_paddy_2026',
    name: 'धान सीज़न (Kharif)',
    startMonth: 9,
    endMonth: 12,
    year: 2026,
    isDefault: false
  }
];

@Injectable({
  providedIn: 'root'
})
export class SeasonService {
  private seasonsSignal = signal<Season[]>([]);
  public seasons = computed(() => this.seasonsSignal());

  public defaultSeason = computed(() => {
    const list = this.seasonsSignal();
    return list.find(s => s.isDefault) || (list.length > 0 ? list[0] : null);
  });

  public isLoading = signal<boolean>(false);
  private collaboratorReadOnlySignal = signal<boolean>(false);
  private activeFleetOwnerUidSignal = signal<string | null>(null);

  constructor(
    private firestore: Firestore,
    private auth: Auth
  ) {
    this.loadCachedSeasons();

    // Automatically load user's seasons as soon as auth state is confirmed
    observeAuthState(this.auth).subscribe((user) => {
      if (user) {
        this.loadSeasons();
      }
    });
  }

  setCollaboratorContext(isCollaborator: boolean, ownerUid?: string | null): void {
    this.collaboratorReadOnlySignal.set(isCollaborator);
    this.activeFleetOwnerUidSignal.set(isCollaborator && ownerUid ? ownerUid : null);
  }

  private isCollaboratorRole(): boolean {
    if (this.collaboratorReadOnlySignal()) return true;
    const uid = this.auth.currentUser?.uid;
    if (uid && typeof localStorage !== 'undefined') {
      const cachedRole = localStorage.getItem(`harvester_role_${uid}`);
      if (cachedRole === 'collaborator') return true;
    }
    return false;
  }

  private getCachedFleetOwnerUid(): string | null {
    if (this.collaboratorReadOnlySignal() && this.activeFleetOwnerUidSignal()) {
      return this.activeFleetOwnerUidSignal();
    }
    const uid = this.auth.currentUser?.uid;
    if (!uid || typeof localStorage === 'undefined') return null;
    try {
      if (localStorage.getItem(`harvester_role_${uid}`) === 'collaborator') {
        const raw = localStorage.getItem(`harvester_fleet_${uid}`);
        if (raw) {
          const parsed = JSON.parse(raw);
          return parsed?.ownerUid || parsed?.id || null;
        }
      }
    } catch {}
    return null;
  }

  private getCacheKey(targetUid?: string | null): string {
    return targetUid ? `${SEASONS_CACHE_KEY}_${targetUid}` : SEASONS_CACHE_KEY;
  }

  private loadCachedSeasons(): void {
    try {
      const cached = localStorage.getItem(SEASONS_CACHE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed) && parsed.length > 0) {
          this.seasonsSignal.set(parsed);
          return;
        }
      }
    } catch {
      // Ignore JSON parse error
    }
    // Default fallback so seasons are always immediately accessible
    this.seasonsSignal.set(DEFAULT_INITIAL_SEASONS);
  }

  private saveCache(seasons: Season[], targetUid?: string | null): void {
    try {
      const serialized = JSON.stringify(seasons);
      localStorage.setItem(SEASONS_CACHE_KEY, serialized);
      if (targetUid) {
        localStorage.setItem(this.getCacheKey(targetUid), serialized);
      }
    } catch {
      // Ignore cache storage error
    }
  }

  /**
   * Apply seasons received directly from an active fleet snapshot (collaborator live sync).
   */
  applyFleetSeasons(seasons: Season[], defaultSeasonId?: string, ownerUid?: string): void {
    if (!Array.isArray(seasons) || seasons.length === 0) return;

    const normalized = seasons
      .filter((s) => s && s.id)
      .map((s) => ({
        ...s,
        isDefault: defaultSeasonId ? s.id === defaultSeasonId : Boolean(s.isDefault)
      }));

    if (normalized.length === 0) return;

    normalized.sort((a, b) => {
      const yearDiff = (b.year || 0) - (a.year || 0);
      if (yearDiff !== 0) return yearDiff;
      return (b.startMonth || 0) - (a.startMonth || 0);
    });

    if (!normalized.some((s) => s.isDefault)) {
      normalized[0] = { ...normalized[0], isDefault: true };
    }

    this.seasonsSignal.set(normalized);
    this.saveCache(normalized, ownerUid);
  }

  /**
   * Load seasons from Firestore.
   * For collaborators, automatically inherits and applies the inviting owner's seasons & default season.
   * For owners, reads users/{uid} with fallback to root 'seasons' collection.
   */
  async loadSeasons(ownerUidOverride?: string): Promise<Season[]> {
    const uid = this.auth.currentUser?.uid;
    const seasonsMap = new Map<string, Season>();

    this.isLoading.set(true);
    try {
      let targetOwnerUid: string | null = ownerUidOverride || null;
      let isCollaborator = Boolean(ownerUidOverride && uid && ownerUidOverride !== uid);

      // Check cached collaborator state or user's own profile doc to detect joinedFleetId
      if (!targetOwnerUid && uid) {
        const cachedOwner = this.getCachedFleetOwnerUid();
        if (cachedOwner && cachedOwner !== uid) {
          targetOwnerUid = cachedOwner;
          isCollaborator = true;
        }
      }

      if (uid && !ownerUidOverride) {
        try {
          const selfRef = doc(this.firestore, 'users', uid);
          const selfSnap = await getDoc(selfRef);
          if (selfSnap.exists()) {
            const selfData = selfSnap.data();
            if (selfData?.['fleetRole'] === 'collaborator' && selfData?.['joinedFleetId']) {
              targetOwnerUid = selfData['joinedFleetId'] as string;
              isCollaborator = targetOwnerUid !== uid;
            }
          }
        } catch (selfErr) {
          console.warn('Could not inspect collaborator fleet status:', selfErr);
        }
      }

      const effectiveUid = isCollaborator && targetOwnerUid ? targetOwnerUid : uid;

      // Seed from target-scoped cache first (never mix collaborator's old cache into owner's seasons)
      try {
        const scopedCache = effectiveUid ? localStorage.getItem(this.getCacheKey(effectiveUid)) : null;
        const fallbackCache = !isCollaborator ? localStorage.getItem(SEASONS_CACHE_KEY) : null;
        const rawCache = scopedCache || fallbackCache;
        if (rawCache) {
          const parsed = JSON.parse(rawCache);
          if (Array.isArray(parsed)) {
            parsed.forEach((s: Season) => {
              if (s && s.id) seasonsMap.set(s.id, s);
            });
          }
        }
      } catch {}

      if (effectiveUid) {
        // 1. Primary Source: target owner's users/{effectiveUid} document
        try {
          const userRef = doc(this.firestore, 'users', effectiveUid);
          const userSnap = await getDoc(userRef);
          if (userSnap.exists()) {
            const userData = userSnap.data();
            const storedSeasons = userData?.['seasons'];
            const defaultSeasonId = userData?.['defaultSeasonId'];

            if (Array.isArray(storedSeasons) && storedSeasons.length > 0) {
              // Authoritative cloud list replaces stale cache
              seasonsMap.clear();
              storedSeasons.forEach((s: any) => {
                if (s && s.id) {
                  seasonsMap.set(s.id, {
                    ...s,
                    isDefault: defaultSeasonId ? s.id === defaultSeasonId : Boolean(s.isDefault)
                  });
                }
              });
            }
          }
        } catch (userDocErr) {
          console.warn('Could not read seasons from user document:', userDocErr);
        }

        // 2. Fleet Group Source (especially useful if owner synced seasons to fleet_groups)
        try {
          const fleetRef = doc(this.firestore, 'fleet_groups', effectiveUid);
          const fleetSnap = await getDoc(fleetRef);
          if (fleetSnap.exists()) {
            const fleetData = fleetSnap.data();
            const fleetSeasons = fleetData?.['seasons'];
            const fleetDefaultId = fleetData?.['defaultSeasonId'];
            if (Array.isArray(fleetSeasons) && fleetSeasons.length > 0) {
              // If user doc had none or fleet doc has explicit seasons, merge/apply default
              if (seasonsMap.size === 0) {
                fleetSeasons.forEach((s: any) => {
                  if (s && s.id) {
                    seasonsMap.set(s.id, {
                      ...s,
                      isDefault: fleetDefaultId ? s.id === fleetDefaultId : Boolean(s.isDefault)
                    });
                  }
                });
              } else if (fleetDefaultId) {
                seasonsMap.forEach((val, key) => {
                  seasonsMap.set(key, { ...val, isDefault: key === fleetDefaultId });
                });
              }
            }
          }
        } catch {
          // Safe fallback if fleet doc does not exist yet
        }

        // 3. Secondary Source: 'seasons' collection (owner's seasons)
        try {
          const ref = collection(this.firestore, 'seasons');
          const q = query(ref, where('uid', '==', effectiveUid));
          const snap = await getDocs(q);
          snap.docs.forEach((d) => {
            if (!seasonsMap.has(d.id)) {
              seasonsMap.set(d.id, { id: d.id, ...d.data() } as Season);
            }
          });
        } catch {
          // Expected if rules restrict root collection
        }
      }

      const list = Array.from(seasonsMap.values());

      // If no seasons configured yet, provide initial defaults (only persist if user is the owner)
      if (list.length === 0) {
        list.push(...DEFAULT_INITIAL_SEASONS);
        if (uid && !isCollaborator) {
          try {
            const userRef = doc(this.firestore, 'users', uid);
            setDoc(
              userRef,
              {
                seasons: list,
                defaultSeasonId: list[0].id
              },
              { merge: true }
            );
          } catch {
            // Ignore background save error
          }
        }
      }

      // Sort: highest year first, then highest startMonth first
      list.sort((a, b) => {
        const yearDiff = (b.year || 0) - (a.year || 0);
        if (yearDiff !== 0) return yearDiff;
        return (b.startMonth || 0) - (a.startMonth || 0);
      });

      // Ensure at least one default if seasons exist
      if (list.length > 0 && !list.some((s) => s.isDefault)) {
        list[0] = { ...list[0], isDefault: true };
      }

      this.seasonsSignal.set(list);
      this.saveCache(list, effectiveUid);
      return list;
    } catch (err) {
      console.warn('Error in loadSeasons, keeping local cache:', err);
      return this.seasonsSignal();
    } finally {
      this.isLoading.set(false);
    }
  }

  private async syncOwnerSeasonsToFleet(uid: string, seasons: Season[], defaultSeasonId: string): Promise<void> {
    if (!uid) return;
    try {
      const fleetRef = doc(this.firestore, `fleet_groups/${uid}`);
      await setDoc(
        fleetRef,
        {
          seasons,
          defaultSeasonId,
          updatedAt: new Date().toISOString()
        },
        { merge: true }
      );
    } catch {
      // Safe fallback if owner fleet group hasn't been created yet
    }
  }

  /**
   * Add a new season (Owner only — blocked for collaborators).
   * Persists safely into users/{uid} and fleet_groups/{uid} documents.
   */
  async addSeason(data: {
    name: string;
    startMonth: number;
    endMonth: number;
    year: number;
    isDefault?: boolean;
  }): Promise<string> {
    if (this.isCollaboratorRole()) {
      throw new Error('सीज़न केवल फ्लीट मालिक द्वारा जोड़े जा सकते हैं');
    }

    const uid = this.auth.currentUser?.uid || '';
    const currentList = this.seasonsSignal().slice();
    const shouldBeDefault = data.isDefault ?? (currentList.length === 0);

    const newId = 'season_' + Date.now() + '_' + Math.random().toString(36).substring(2, 8);

    const newSeason: Season = {
      id: newId,
      name: data.name.trim(),
      startMonth: Number(data.startMonth),
      endMonth: Number(data.endMonth),
      year: Number(data.year),
      isDefault: shouldBeDefault,
      uid,
      createdAt: new Date().toISOString()
    };

    // If default, unset previous default from other seasons
    const updatedList = currentList.map(s => shouldBeDefault ? { ...s, isDefault: false } : s);
    updatedList.unshift(newSeason);

    const activeDefaultId = updatedList.find(s => s.isDefault)?.id || '';

    // Update local state and cache immediately (optimistic UI)
    this.seasonsSignal.set(updatedList);
    this.saveCache(updatedList, uid);

    // 1. Primary Cloud Persistence: Save into users/{uid} and fleet_groups/{uid} documents
    if (uid) {
      try {
        const userRef = doc(this.firestore, 'users', uid);
        await setDoc(userRef, {
          seasons: updatedList,
          ...(activeDefaultId ? { defaultSeasonId: activeDefaultId } : {})
        }, { merge: true });
      } catch (userErr) {
        console.warn('Could not save seasons array to user doc:', userErr);
      }

      await this.syncOwnerSeasonsToFleet(uid, updatedList, activeDefaultId);

      // 2. Secondary Cloud Persistence: Attempt root 'seasons' collection without crashing on rules error
      try {
        const seasonDocRef = doc(this.firestore, `seasons/${newId}`);
        await setDoc(seasonDocRef, newSeason);
      } catch (colErr) {
        console.warn('Could not write to root seasons collection (rules restrict root collection), safely saved in user profile document:', colErr);
      }
    }

    return newId;
  }

  /**
   * Update an existing season (Owner only — blocked for collaborators).
   */
  async updateSeason(id: string, data: Partial<Season>): Promise<void> {
    if (this.isCollaboratorRole()) {
      throw new Error('सीज़न केवल फ्लीट मालिक द्वारा बदले जा सकते हैं');
    }

    const uid = this.auth.currentUser?.uid || '';
    const currentList = this.seasonsSignal().slice();
    const isTargetDefault = data.isDefault === true;

    const updatedList = currentList.map(s => {
      if (s.id === id) {
        return {
          ...s,
          ...(data.name !== undefined ? { name: data.name.trim() } : {}),
          ...(data.startMonth !== undefined ? { startMonth: Number(data.startMonth) } : {}),
          ...(data.endMonth !== undefined ? { endMonth: Number(data.endMonth) } : {}),
          ...(data.year !== undefined ? { year: Number(data.year) } : {}),
          ...(data.isDefault !== undefined ? { isDefault: Boolean(data.isDefault) } : {})
        };
      }
      if (isTargetDefault) {
        return { ...s, isDefault: false };
      }
      return s;
    });

    const activeDefaultId = updatedList.find(s => s.isDefault)?.id || '';

    this.seasonsSignal.set(updatedList);
    this.saveCache(updatedList, uid);

    // 1. Primary Cloud Persistence: users/{uid} + fleet_groups/{uid}
    if (uid) {
      try {
        const userRef = doc(this.firestore, 'users', uid);
        await setDoc(userRef, {
          seasons: updatedList,
          defaultSeasonId: activeDefaultId
        }, { merge: true });
      } catch (userErr) {
        console.warn('Could not update seasons in user doc:', userErr);
      }

      await this.syncOwnerSeasonsToFleet(uid, updatedList, activeDefaultId);

      // 2. Secondary Cloud Persistence: root 'seasons' collection
      try {
        const seasonDocRef = doc(this.firestore, `seasons/${id}`);
        const target = updatedList.find(s => s.id === id);
        if (target) {
          await setDoc(seasonDocRef, target, { merge: true });
        }
      } catch (colErr) {
        console.warn('Could not update season in root /seasons collection:', colErr);
      }
    }
  }

  /**
   * Set a season as default (Owner only — blocked for collaborators).
   */
  async setDefaultSeason(seasonId: string): Promise<void> {
    if (this.isCollaboratorRole()) {
      throw new Error('डिफ़ॉल्ट सीज़न केवल फ्लीट मालिक द्वारा तय किया जा सकता है');
    }

    const uid = this.auth.currentUser?.uid || '';
    const currentList = this.seasonsSignal().slice();

    const updatedList = currentList.map(s => ({
      ...s,
      isDefault: s.id === seasonId
    }));

    this.seasonsSignal.set(updatedList);
    this.saveCache(updatedList, uid);

    // 1. Primary Cloud Persistence: users/{uid} + fleet_groups/{uid}
    if (uid) {
      try {
        const userRef = doc(this.firestore, 'users', uid);
        await setDoc(userRef, {
          seasons: updatedList,
          defaultSeasonId: seasonId
        }, { merge: true });
      } catch (userErr) {
        console.warn('Could not set default season in user doc:', userErr);
      }

      await this.syncOwnerSeasonsToFleet(uid, updatedList, seasonId);

      // 2. Secondary: try updating root collection
      try {
        const seasonDocRef = doc(this.firestore, `seasons/${seasonId}`);
        await setDoc(seasonDocRef, { isDefault: true }, { merge: true });
      } catch {
        // Safely caught
      }
    }
  }

  /**
   * Delete a season with clean synchronization (Owner only — blocked for collaborators).
   */
  async deleteSeason(seasonId: string): Promise<void> {
    if (this.isCollaboratorRole()) {
      throw new Error('सीज़न केवल फ्लीट मालिक द्वारा हटाए जा सकते हैं');
    }

    const uid = this.auth.currentUser?.uid || '';
    const currentList = this.seasonsSignal().slice();

    const filtered = currentList.filter(s => s.id !== seasonId);

    // If deleted season was default and others remain, make the first one default
    if (filtered.length > 0 && !filtered.some(s => s.isDefault)) {
      filtered[0] = { ...filtered[0], isDefault: true };
    }

    const activeDefaultId = filtered.find(s => s.isDefault)?.id || '';

    this.seasonsSignal.set(filtered);
    this.saveCache(filtered, uid);

    // 1. Primary Cloud Persistence: users/{uid} + fleet_groups/{uid}
    if (uid) {
      try {
        const userRef = doc(this.firestore, 'users', uid);
        await setDoc(userRef, {
          seasons: filtered,
          defaultSeasonId: activeDefaultId
        }, { merge: true });
      } catch (userErr) {
        console.warn('Could not delete season in user doc:', userErr);
      }

      await this.syncOwnerSeasonsToFleet(uid, filtered, activeDefaultId);

      // 2. Secondary: try deleting from root collection
      try {
        const docRef = doc(this.firestore, `seasons/${seasonId}`);
        await deleteDoc(docRef);
      } catch {
        // Safely caught
      }
    }
  }

  /**
   * Get default season if configured, or the first season in list
   */
  getDefaultSeason(): Season | undefined {
    return this.seasonsSignal().find(s => s.isDefault) || this.seasonsSignal()[0];
  }

  /**
   * Find a season by its ID or name
   */
  getSeasonById(seasonId?: string): Season | undefined {
    if (!seasonId) return undefined;
    return this.seasonsSignal().find(s => s.id === seasonId || s.name === seasonId);
  }

  /**
   * Helper to format computed display label for a season object
   */
  formatLabel(season: Partial<Season> | null | undefined): string {
    return getSeasonDisplayLabel(season);
  }

  /**
   * Helper to get computed display label by season document ID
   */
  getLabelById(seasonId?: string): string {
    if (!seasonId) return 'बिना सीज़न / पुराना डेटा';
    const found = this.getSeasonById(seasonId);
    if (!found) return 'बिना सीज़न / पुराना डेटा';
    return getSeasonDisplayLabel(found);
  }

  /**
   * Parse day, month (1-12), and year from common date string formats
   * Supports: "DD-MM-YYYY", "YYYY-MM-DD", "DD/MM/YYYY", "YYYY/MM/DD"
   */
  parseDateParts(dateStr?: string | null): { day: number; month: number; year: number } | null {
    if (!dateStr || typeof dateStr !== 'string') return null;
    const clean = dateStr.trim().replace(/\//g, '-');
    const parts = clean.split('-');
    if (parts.length !== 3) return null;

    let day = 1;
    let month = 1;
    let year = new Date().getFullYear();

    if (parts[0].length === 4) {
      // YYYY-MM-DD
      year = parseInt(parts[0], 10);
      month = parseInt(parts[1], 10);
      day = parseInt(parts[2], 10);
    } else {
      // DD-MM-YYYY
      day = parseInt(parts[0], 10);
      month = parseInt(parts[1], 10);
      year = parseInt(parts[2], 10);
    }

    if (isNaN(month) || month < 1 || month > 12) return null;
    if (isNaN(year) || year < 2000) year = new Date().getFullYear();

    return { day, month, year };
  }

  /**
   * Resolve season by a specific date string
   */
  getSeasonForDate(dateStr?: string | null): Season | undefined {
    const seasons = this.seasonsSignal();
    if (seasons.length === 0) return undefined;

    const parts = this.parseDateParts(dateStr);
    if (!parts) {
      return this.defaultSeason() || seasons[0];
    }

    const { month, year } = parts;

    // 1. Match both year and month range
    const yearAndMonthMatch = seasons.find(s => {
      const sYear = Number(s.year) || year;
      const sStart = Number(s.startMonth) || 1;
      const sEnd = Number(s.endMonth) || 12;

      const isYearMatch = sYear === year;
      let isMonthMatch = false;
      if (sStart <= sEnd) {
        isMonthMatch = month >= sStart && month <= sEnd;
      } else {
        // Spans year boundary (e.g. Oct 10 to Mar 3)
        isMonthMatch = month >= sStart || month <= sEnd;
      }

      return isYearMatch && isMonthMatch;
    });

    if (yearAndMonthMatch) return yearAndMonthMatch;

    // 2. Match month range only (if year differed)
    const monthOnlyMatch = seasons.find(s => {
      const sStart = Number(s.startMonth) || 1;
      const sEnd = Number(s.endMonth) || 12;
      if (sStart <= sEnd) {
        return month >= sStart && month <= sEnd;
      } else {
        return month >= sStart || month <= sEnd;
      }
    });

    if (monthOnlyMatch) return monthOnlyMatch;

    // 3. Fallback to default season or first season
    return this.defaultSeason() || seasons[0];
  }

  /**
   * Resolve season for any record (first by seasonId, then inferred by record.date)
   */
  getSeasonForRecord(record?: { seasonId?: string; date?: string } | null): Season | undefined {
    if (!record) return this.defaultSeason() || undefined;

    if (record.seasonId) {
      const byId = this.getSeasonById(record.seasonId);
      if (byId) return byId;
      const byName = this.seasonsSignal().find(s => s.name.toLowerCase() === record.seasonId?.toLowerCase());
      if (byName) return byName;
    }

    return this.getSeasonForDate(record.date);
  }

  /**
   * Return a concise badge label for display inside cards and pills
   * e.g. "गेहूं सीज़न 2026" or "धान सीज़न 2026"
   */
  getSeasonBadgeLabel(season?: Season | null): string {
    if (!season) return '';
    const name = season.name?.trim() || '';
    const year = season.year ? String(season.year) : '';
    if (year && !name.includes(year)) {
      return `${name} ${year}`;
    }
    return name;
  }
}
