import { Injectable, signal, computed } from '@angular/core';
import { Firestore } from '@angular/fire/firestore';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { Auth } from '@angular/fire/auth';

const DEFAULT_HARVESTERS = ['Harvester 1'];

@Injectable({ providedIn: 'root' })
export class HarvesterService {
  private harvestersSignal = signal<string[]>([]);
  harvesters = computed(() => this.harvestersSignal());

  private defaultHarvesterSignal = signal<string>('');
  defaultHarvester = computed(() => this.defaultHarvesterSignal());

  private collaboratorReadOnlySignal = signal<boolean>(false);
  private assignedHarvesterLockSignal = signal<string>('');
  private fleetOwnerUidSignal = signal<string | null>(null);
  private onOwnerHarvestersChanged?: (harvesters: string[]) => Promise<void>;

  constructor(
    private firestore: Firestore,
    private auth: Auth
  ) {}

  registerOwnerHarvesterSync(cb: (harvesters: string[]) => Promise<void>): void {
    this.onOwnerHarvestersChanged = cb;
  }

  setCollaboratorRestrictions(
    isCollaborator: boolean,
    assignedHarvester?: string,
    ownerUid?: string | null
  ): void {
    this.collaboratorReadOnlySignal.set(isCollaborator);
    this.assignedHarvesterLockSignal.set(isCollaborator ? (assignedHarvester || '').trim() : '');
    this.fleetOwnerUidSignal.set(isCollaborator && ownerUid ? ownerUid : null);
  }

  private isCollaboratorMode(): boolean {
    if (this.collaboratorReadOnlySignal()) return true;
    const uid = this.auth.currentUser?.uid;
    if (uid && typeof localStorage !== 'undefined') {
      return localStorage.getItem(`harvester_role_${uid}`) === 'collaborator';
    }
    return false;
  }

  private getLockedAssignedHarvester(): string {
    const sigVal = this.assignedHarvesterLockSignal().trim();
    if (sigVal) return sigVal;
    const uid = this.auth.currentUser?.uid;
    if (uid && typeof localStorage !== 'undefined' && this.isCollaboratorMode()) {
      return (localStorage.getItem(`harvester_assigned_machine_${uid}`) || '').trim();
    }
    return '';
  }

  private getCachedOwnerUid(): string | null {
    if (this.fleetOwnerUidSignal()) return this.fleetOwnerUidSignal();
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

  private getUserDocRef() {
    const uid = this.auth.currentUser?.uid;
    if (!uid) throw new Error('User not logged in');
    return doc(this.firestore, 'users', uid);
  }

  /**
   * Apply fleet harvesters received from owner fleet context (collaborator sync only, never writes personal user doc).
   */
  applyFleetHarvesters(harvesters: string[], assignedOrDefaultName?: string): void {
    const list = harvesters.filter(s => typeof s === 'string' && s.trim().length > 0);
    const assigned = (assignedOrDefaultName || '').trim();
    if (assigned && !list.includes(assigned)) {
      list.unshift(assigned);
    }
    if (list.length === 0) list.push(DEFAULT_HARVESTERS[0]);

    const activeDefault = assigned && list.includes(assigned)
      ? assigned
      : (this.defaultHarvesterSignal() && list.includes(this.defaultHarvesterSignal())
          ? this.defaultHarvesterSignal()
          : list[0]);

    this.harvestersSignal.set([...list]);
    this.defaultHarvesterSignal.set(activeDefault);

    try {
      localStorage.setItem('harvester_list', JSON.stringify(list));
      localStorage.setItem('default_harvester', activeDefault);
    } catch {
      // Ignored
    }
  }

  /**
   * Load user's harvester list and default selection from Firestore/local cache.
   * For collaborators, loads owner's fleet harvesters and enforces assignedHarvester if set.
   */
  async loadHarvesters(): Promise<string[]> {
    let localDefault = '';
    let localList: string[] = [];
    try {
      localDefault = localStorage.getItem('default_harvester') || '';
      const cached = localStorage.getItem('harvester_list');
      if (cached) {
        localList = JSON.parse(cached);
      }
    } catch {
      // Ignored
    }

    const uid = this.auth.currentUser?.uid;
    if (!uid) {
      const list = Array.isArray(localList) && localList.length > 0
        ? [...localList]
        : [...DEFAULT_HARVESTERS];
      const activeDefault = (localDefault && list.includes(localDefault))
        ? localDefault
        : list[0];
      this.harvestersSignal.set(list);
      this.defaultHarvesterSignal.set(activeDefault);
      return list;
    }

    try {
      const userRef = doc(this.firestore, 'users', uid);
      const snap = await getDoc(userRef);
      const data = snap.data();

      const isCollabDoc = data?.['fleetRole'] === 'collaborator' && Boolean(data?.['joinedFleetId']);
      const isCollab = isCollabDoc || this.isCollaboratorMode();
      const targetOwnerUid = (isCollabDoc ? data?.['joinedFleetId'] : null) || this.getCachedOwnerUid();
      const lockedMachine = (isCollabDoc ? (data?.['assignedHarvester'] as string) : '') || this.getLockedAssignedHarvester();

      if (isCollab && targetOwnerUid && targetOwnerUid !== uid) {
        let fleetHarvesters: string[] = [];
        try {
          const fleetRef = doc(this.firestore, 'fleet_groups', targetOwnerUid);
          const fleetSnap = await getDoc(fleetRef);
          if (fleetSnap.exists()) {
            const fData = fleetSnap.data();
            if (Array.isArray(fData?.['harvesters']) && fData['harvesters'].length > 0) {
              fleetHarvesters = [...(fData['harvesters'] as string[])];
            }
          }
        } catch {}

        if (fleetHarvesters.length === 0) {
          try {
            const ownerRef = doc(this.firestore, 'users', targetOwnerUid);
            const ownerSnap = await getDoc(ownerRef);
            const ownerData = ownerSnap.data();
            if (Array.isArray(ownerData?.['harvesters']) && ownerData['harvesters'].length > 0) {
              fleetHarvesters = [...(ownerData['harvesters'] as string[])];
            }
          } catch {}
        }

        if (fleetHarvesters.length === 0) {
          fleetHarvesters = localList.length > 0 ? localList : [...DEFAULT_HARVESTERS];
        }

        const preferred = lockedMachine || (localDefault && fleetHarvesters.includes(localDefault) ? localDefault : fleetHarvesters[0]);
        this.applyFleetHarvesters(fleetHarvesters, preferred);
        return this.harvestersSignal();
      }

      const list = Array.isArray(data?.['harvesters']) && data!['harvesters'].length > 0
        ? [...(data['harvesters'] as string[])]
        : (localList.length > 0 ? localList : [...DEFAULT_HARVESTERS]);

      let activeDefault = (data?.['defaultHarvester'] as string) || localDefault || list[0];
      if (!list.includes(activeDefault)) {
        activeDefault = list[0] || DEFAULT_HARVESTERS[0];
      }

      this.harvestersSignal.set(list);
      this.defaultHarvesterSignal.set(activeDefault);

      try {
        localStorage.setItem('harvester_list', JSON.stringify(list));
        localStorage.setItem('default_harvester', activeDefault);
      } catch {
        // Ignored
      }
      return list;
    } catch (e) {
      console.warn('Could not load harvesters from Firestore, falling back to local cache', e);
      const list = localList.length > 0 ? localList : [...DEFAULT_HARVESTERS];
      const activeDefault = (localDefault && list.includes(localDefault)) ? localDefault : list[0];
      this.harvestersSignal.set(list);
      this.defaultHarvesterSignal.set(activeDefault);
      return list;
    }
  }

  /**
   * Save full harvester list and default selection to Firestore & localStorage (Owner only).
   */
  async setHarvesters(harvesters: string[], defaultHarvesterName?: string): Promise<void> {
    if (this.isCollaboratorMode()) {
      throw new Error('हार्वेस्टर केवल फ्लीट मालिक द्वारा जोड़े या बदले जा सकते हैं');
    }

    const list = harvesters.filter(s => typeof s === 'string' && s.trim().length > 0);
    if (list.length === 0) list.push(DEFAULT_HARVESTERS[0]);

    let activeDefault = defaultHarvesterName || this.defaultHarvesterSignal();
    if (!activeDefault || !list.includes(activeDefault)) {
      activeDefault = list[0];
    }

    this.harvestersSignal.set([...list]);
    this.defaultHarvesterSignal.set(activeDefault);

    try {
      localStorage.setItem('harvester_list', JSON.stringify(list));
      localStorage.setItem('default_harvester', activeDefault);
    } catch {
      // Ignored
    }

    const uid = this.auth.currentUser?.uid;
    if (uid) {
      try {
        const userRef = this.getUserDocRef();
        await setDoc(userRef, { harvesters: list, defaultHarvester: activeDefault }, { merge: true });
      } catch (err) {
        console.error('Error saving harvesters to Firestore:', err);
      }
      if (this.onOwnerHarvestersChanged) {
        try {
          await this.onOwnerHarvestersChanged(list);
        } catch {}
      }
    }
  }

  /**
   * Set a specific harvester as the default for new records.
   * Blocked if collaborator has an owner-assigned harvester lock.
   */
  async setDefaultHarvester(name: string): Promise<void> {
    if (this.isCollaboratorMode() && this.getLockedAssignedHarvester()) {
      return;
    }

    const trimmed = name.trim();
    const list = this.harvestersSignal();
    if (!trimmed || !list.includes(trimmed)) return;

    this.defaultHarvesterSignal.set(trimmed);

    try {
      localStorage.setItem('default_harvester', trimmed);
    } catch {
      // Ignored
    }

    if (this.isCollaboratorMode()) {
      return;
    }

    const uid = this.auth.currentUser?.uid;
    if (uid) {
      try {
        const userRef = this.getUserDocRef();
        await setDoc(userRef, { defaultHarvester: trimmed }, { merge: true });
      } catch (err) {
        console.error('Error updating default harvester in Firestore:', err);
      }
    }
  }

  /**
   * Add a new harvester name with optional makeDefault flag (Owner only).
   */
  async addHarvester(name: string, makeDefault: boolean = false): Promise<void> {
    if (this.isCollaboratorMode()) {
      throw new Error('सहयोगी नया हार्वेस्टर नहीं जोड़ सकते');
    }
    const trimmed = name.trim();
    if (!trimmed) return;
    const current = this.harvestersSignal().slice();
    if (!current.includes(trimmed)) {
      current.push(trimmed);
    }
    const shouldBeDefault = makeDefault || current.length === 1 || !this.defaultHarvesterSignal();
    await this.setHarvesters(current, shouldBeDefault ? trimmed : this.defaultHarvesterSignal());
  }

  /**
   * Update harvester name at index (Owner only).
   */
  async updateHarvester(index: number, newName: string, makeDefault?: boolean): Promise<void> {
    if (this.isCollaboratorMode()) {
      throw new Error('हार्वेस्टर केवल फ्लीट मालिक द्वारा बदले जा सकते हैं');
    }
    const trimmed = newName.trim();
    if (!trimmed) return;
    const current = this.harvestersSignal().slice();
    if (index < 0 || index >= current.length) return;

    const oldName = current[index];
    current[index] = trimmed;

    let nextDefault = this.defaultHarvesterSignal();
    if (makeDefault === true || oldName === nextDefault) {
      nextDefault = trimmed;
    }

    await this.setHarvesters(current, nextDefault);
  }

  /**
   * Remove harvester at index. Keeps at least one option (Owner only).
   */
  async removeHarvester(index: number): Promise<void> {
    if (this.isCollaboratorMode()) {
      throw new Error('हार्वेस्टर केवल फ्लीट मालिक द्वारा हटाए जा सकते हैं');
    }
    const current = this.harvestersSignal().slice();
    if (current.length <= 1) return;
    if (index < 0 || index >= current.length) return;

    const removed = current[index];
    current.splice(index, 1);

    let nextDefault = this.defaultHarvesterSignal();
    if (removed === nextDefault) {
      nextDefault = current[0];
    }

    await this.setHarvesters(current, nextDefault);
  }

  /**
   * Get default harvester for new records.
   */
  getDefaultHarvester(): string {
    const locked = this.getLockedAssignedHarvester();
    if (this.isCollaboratorMode() && locked) {
      return locked;
    }
    const activeDefault = this.defaultHarvesterSignal();
    const list = this.harvestersSignal();
    if (activeDefault && list.includes(activeDefault)) {
      return activeDefault;
    }
    return list.length > 0 ? list[0] : DEFAULT_HARVESTERS[0];
  }
}
