import { Injectable, signal, computed, OnDestroy } from '@angular/core';
import { Firestore } from '@angular/fire/firestore';
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  collection,
  query,
  where,
  limit,
  getDocs,
  deleteDoc,
  onSnapshot,
  type Unsubscribe
} from 'firebase/firestore';
import { Auth } from '@angular/fire/auth';
import { HttpClient, HttpHeaders } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import {
  FleetGroup,
  FleetMember,
  FleetMemberStatus,
  UserFleetRole
} from '../models/fleet.model';
import { Record as HarvestCuttingRecord } from '../models/record.model';
import { Reminder } from '../models/reminder.model';
import { UserService } from '../../services/user/user-service';
import { HarvesterService } from './harvester.service';
import { SeasonService } from './season.service';
import { BASE_URL } from './otp.service';

export interface CollaboratorJoinInfo {
  fleetId: string;
  ownerUid: string;
  ownerName: string;
  ownerPhone?: string;
  businessName: string;
  assignedHarvester?: string;
  status: FleetMemberStatus;
  invitedAt?: string;
}

export interface AccountLookupResult {
  exists: boolean;
  uid?: string;
  name?: string;
  phone?: string;
  businessName?: string;
}

export interface TeamFilterMemberOption {
  id: string;
  uid: string;
  label: string;
  phone?: string;
  role: UserFleetRole;
}

@Injectable({
  providedIn: 'root'
})
export class FleetService implements OnDestroy {
  public currentRole = signal<UserFleetRole>('owner');
  public activeFleet = signal<FleetGroup | null>(null);
  public isCollaborator = computed(() => this.currentRole() === 'collaborator');
  public isOwner = computed(() => this.currentRole() === 'owner');

  // If user is a collaborator, the assigned harvester machine
  public assignedHarvester = signal<string>('');

  // True when user is a collaborator with an assigned shared harvester machine
  public hasAssignedHarvesterLock = computed(
    () => this.isCollaborator() && this.assignedHarvester().trim().length > 0
  );

  // True whenever user is part of a team (as collaborator or owner with collaborators)
  public hasTeamCollaboration = computed(() => {
    if (this.isCollaborator()) return true;
    const fleet = this.activeFleet();
    const members = fleet?.members || [];
    return members.some((m) => m.role === 'collaborator' && m.status !== 'declined');
  });

  // Accepted team members + owner list for filter UI
  public teamFilterMembers = computed<TeamFilterMemberOption[]>(() => {
    const fleet = this.activeFleet();
    if (!fleet) return [];

    const list: TeamFilterMemberOption[] = [];
    const seen = new Set<string>();

    const ownerPhone = this.normalizePhone(fleet.ownerPhone);
    const ownerUid = fleet.ownerUid || fleet.id;
    if (ownerUid) {
      seen.add(ownerUid);
      list.push({
        id: `uid:${ownerUid}`,
        uid: ownerUid,
        label: fleet.ownerName || 'मालिक / Owner',
        phone: ownerPhone || undefined,
        role: 'owner'
      });
    }

    for (const member of fleet.members || []) {
      if (member.role === 'owner') continue;
      if (member.status === 'declined') continue;
      const mPhone = this.normalizePhone(member.phone);
      const key = member.uid || (mPhone ? `phone_${mPhone}` : '');
      if (!key || seen.has(key)) continue;
      seen.add(key);

      list.push({
        id: member.uid && !member.uid.startsWith('collab_') ? `uid:${member.uid}` : (mPhone ? `phone:${mPhone}` : `uid:${key}`),
        uid: member.uid,
        label: member.name || (mPhone ? `सदस्य (${mPhone.slice(-4)})` : 'टीम सदस्य'),
        phone: mPhone || undefined,
        role: 'collaborator'
      });
    }

    return list;
  });

  // Real-time collaboration invitation / acceptance prompt modal
  public newCollaboratorJoinModal = signal<CollaboratorJoinInfo | null>(null);

  private memberUnsubscribe: Unsubscribe | null = null;
  private ownerFleetUnsubscribe: Unsubscribe | null = null;
  private collaboratorFleetUnsubscribe: Unsubscribe | null = null;
  private userDocUnsubscribe: Unsubscribe | null = null;

  constructor(
    private firestore: Firestore,
    private auth: Auth,
    private http: HttpClient,
    private userService: UserService,
    private harvesterService: HarvesterService,
    private seasonService: SeasonService
  ) {
    this.harvesterService.registerOwnerHarvesterSync(async (harvesters) => {
      if (this.currentRole() === 'owner') {
        await this.updateFleetHarvesters(harvesters);
      }
    });
  }

  private normalizePhone(raw: unknown): string {
    if (!raw) return '';
    const digits = String(raw).replace(/\D/g, '');
    if (digits.length < 10) return '';
    return digits.slice(-10);
  }

  /**
   * Extract reliable 10-digit phone number for current user from any available source
   */
  getCleanUserPhone(): string {
    const user = this.auth.currentUser;
    const profile = this.userService.userProfile();
    const uid = user?.uid || profile?.uid || '';

    // 1. Profile phone
    const p1 = this.normalizePhone(profile?.phone);
    if (p1.length === 10) return p1;

    // 2. Firebase Auth phoneNumber
    const p2 = this.normalizePhone(user?.phoneNumber);
    if (p2.length === 10) return p2;

    // 3. Email alias: 9876543210@harvester.app
    if (user?.email && user.email.includes('@harvester.app')) {
      const p3 = this.normalizePhone(user.email.split('@')[0]);
      if (p3.length === 10) return p3;
    }

    // 4. UID format: phone_9876543210
    if (uid && uid.startsWith('phone_')) {
      const p4 = this.normalizePhone(uid.replace('phone_', ''));
      if (p4.length === 10) return p4;
    }

    // 5. LocalStorage keys
    if (typeof localStorage !== 'undefined') {
      const keys = [
        `user_phone_${uid}`,
        'user_phone',
        'auth_last_phone',
        'harvester_user_phone'
      ];
      for (const k of keys) {
        const val = localStorage.getItem(k);
        const p5 = this.normalizePhone(val);
        if (p5.length === 10) return p5;
      }
    }

    return '';
  }

  private isPermissionDeniedError(err: any): boolean {
    const code = String(err?.code || '').toLowerCase();
    const msg = String(err?.message || '').toLowerCase();
    return (
      code.includes('permission-denied') ||
      msg.includes('missing or insufficient permissions') ||
      msg.includes('permission_denied')
    );
  }

  private async checkAccountViaBackend(cleanPhone: string): Promise<AccountLookupResult | null> {
    try {
      let headers = new HttpHeaders();
      const currentUser = this.auth.currentUser;
      if (currentUser) {
        try {
          const token = await currentUser.getIdToken();
          if (token) {
            headers = headers.set('Authorization', `Bearer ${token}`);
          }
        } catch {}
      }

      const response = await firstValueFrom(
        this.http.post<{
          success: boolean;
          exists?: boolean;
          uid?: string;
          name?: string;
          phone?: string;
          businessName?: string;
        }>(
          `${BASE_URL}/api/check-account`,
          { phoneNumber: cleanPhone },
          { headers }
        )
      );

      if (response && response.success) {
        if (response.exists) {
          return {
            exists: true,
            uid: response.uid || `phone_${cleanPhone}`,
            name: response.name || '',
            phone: cleanPhone,
            businessName: response.businessName || ''
          };
        }
        return { exists: false };
      }
    } catch (backendErr) {
      console.debug('Backend account lookup fallback unavailable:', backendErr);
    }
    return null;
  }

  /**
   * Check whether a registered account exists on the platform for the given 10-digit phone number.
   * Uses isolated Firestore lookups plus Vercel Firebase Admin fallback if client Firestore rules
   * restrict cross-user reads or if the user exists only in Firebase Auth.
   */
  async checkRegisteredAccountByPhone(targetPhone: string): Promise<AccountLookupResult> {
    const cleanPhone = this.normalizePhone(targetPhone);
    if (cleanPhone.length !== 10 || !/^[6-9]\d{9}$/.test(cleanPhone)) {
      return { exists: false };
    }

    if (!this.auth.currentUser && typeof this.auth.authStateReady === 'function') {
      await this.auth.authStateReady().catch(() => {});
    }

    const isGenuineUserDoc = (data: any): boolean => {
      if (!data || typeof data !== 'object') return false;
      return Boolean(
        data['uid'] ||
        data['createdAt'] ||
        data['lastLoginAt'] ||
        (data['name'] && data['phone'])
      );
    };

    let hadPermissionError = false;
    let hadOtherFirestoreError = false;
    let lastFirestoreError: any = null;

    // 1. Direct phone-based user doc (WhatsApp/Phone auth)
    try {
      const directRef = doc(this.firestore, `users/phone_${cleanPhone}`);
      const directSnap = await getDoc(directRef);
      if (directSnap.exists()) {
        const data = directSnap.data();
        if (isGenuineUserDoc(data)) {
          return {
            exists: true,
            uid: (data?.['uid'] as string) || directSnap.id,
            name: (data?.['name'] as string) || '',
            phone: cleanPhone,
            businessName: (data?.['businessName'] as string) || ''
          };
        }
      }
    } catch (e: any) {
      lastFirestoreError = e;
      if (this.isPermissionDeniedError(e)) {
        hadPermissionError = true;
      } else {
        hadOtherFirestoreError = true;
      }
    }

    // 2. Query users collection by various phone formats
    const usersRef = collection(this.firestore, 'users');
    const phoneVariants = [cleanPhone, `+91${cleanPhone}`, `91${cleanPhone}`];

    for (const variant of phoneVariants) {
      try {
        const q = query(usersRef, where('phone', '==', variant), limit(1));
        const snap = await getDocs(q);
        if (!snap.empty) {
          const docSnap = snap.docs[0];
          const data = docSnap.data();
          if (isGenuineUserDoc(data)) {
            return {
              exists: true,
              uid: (data?.['uid'] as string) || docSnap.id,
              name: (data?.['name'] as string) || '',
              phone: cleanPhone,
              businessName: (data?.['businessName'] as string) || ''
            };
          }
        }
      } catch (e: any) {
        lastFirestoreError = e;
        if (this.isPermissionDeniedError(e)) {
          hadPermissionError = true;
          break;
        } else {
          hadOtherFirestoreError = true;
        }
      }
    }

    // 3. Backend Admin fallback (bypasses client Firestore rules & also checks Firebase Auth)
    const backendResult = await this.checkAccountViaBackend(cleanPhone);
    if (backendResult !== null) {
      return backendResult;
    }

    // 4. Report accurate error if Firestore failed and backend fallback was unavailable
    if (hadPermissionError) {
      console.warn('Error checking user account by phone:', lastFirestoreError?.message || lastFirestoreError);
      throw new Error(
        'Firebase Firestore Rules की अनुमति नहीं है (Missing permissions)। कृपया Firebase Console में प्रोजेक्ट की firestore.rules फाइल Publish करें।'
      );
    }

    if (hadOtherFirestoreError) {
      console.warn('Error checking user account by phone:', lastFirestoreError?.message || lastFirestoreError);
      throw new Error('अकाउंट जांचने में समस्या आई। कृपया इंटरनेट कनेक्शन जांचें और पुनः प्रयास करें।');
    }

    return { exists: false };
  }

  /**
   * Start real-time Firestore listener on user's phone index.
   * - If owner sends a pending request -> shows Accept / Decline prompt modal (does NOT auto-join).
   * - If status is accepted -> activates collaborator mode & syncs assigned harvester.
   * - If status is declined or removed -> clears prompt & reverts collaborator to owner mode.
   */
  startRealtimeCollaboratorListener(phoneOverride?: string): void {
    const cleanPhone = this.normalizePhone(phoneOverride) || this.getCleanUserPhone();
    const uid = this.auth.currentUser?.uid || this.userService.userProfile()?.uid;

    if (this.memberUnsubscribe) {
      this.memberUnsubscribe();
      this.memberUnsubscribe = null;
    }

    if (!cleanPhone) {
      return;
    }

    try {
      const phoneMapRef = doc(this.firestore, `fleet_members_by_phone/${cleanPhone}`);
      this.memberUnsubscribe = onSnapshot(
        phoneMapRef,
        async (snap) => {
          if (!snap.exists()) {
            const currentModal = this.newCollaboratorJoinModal();
            if (currentModal) {
              this.newCollaboratorJoinModal.set(null);
            }
            if (this.currentRole() === 'collaborator') {
              await this.revertToOwnerState(uid);
            }
            return;
          }

          const data = snap.data();
          const fleetId = data?.['fleetId'] as string | undefined;
          if (!fleetId) return;

          // Legacy records without explicit status: accepted only if already acked locally
          const rawStatus = data?.['status'] as FleetMemberStatus | undefined;
          const alreadyAcked =
            typeof localStorage !== 'undefined' &&
            localStorage.getItem(`fleet_join_ack_${fleetId}`) === 'true';
          const effectiveStatus: FleetMemberStatus =
            rawStatus || (alreadyAcked ? 'accepted' : 'pending');

          if (effectiveStatus === 'pending') {
            // Do NOT promote to collaborator until user clicks Accept
            if (this.currentRole() === 'collaborator' && this.activeFleet()?.id === fleetId) {
              await this.revertToOwnerState(uid);
            }
            this.newCollaboratorJoinModal.set({
              fleetId,
              ownerUid: (data?.['ownerUid'] as string) || fleetId,
              ownerName: (data?.['ownerName'] as string) || 'हार्वेस्टर मालिक',
              ownerPhone: this.normalizePhone(data?.['ownerPhone']) || '',
              businessName: (data?.['businessName'] as string) || 'हार्वेस्टर दल',
              assignedHarvester: (data?.['assignedHarvester'] as string) || '',
              status: 'pending',
              invitedAt: data?.['invitedAt'] || data?.['addedAt'] || ''
            });
            return;
          }

          if (effectiveStatus === 'declined') {
            const modal = this.newCollaboratorJoinModal();
            if (modal?.fleetId === fleetId) {
              this.newCollaboratorJoinModal.set(null);
            }
            if (this.currentRole() === 'collaborator' && this.activeFleet()?.id === fleetId) {
              await this.revertToOwnerState(uid);
            }
            return;
          }

          // effectiveStatus === 'accepted'
          const modal = this.newCollaboratorJoinModal();
          if (modal?.fleetId === fleetId) {
            this.newCollaboratorJoinModal.set(null);
          }

          const machine = (data?.['assignedHarvester'] as string) || '';
          const alreadyActiveInFleet =
            this.currentRole() === 'collaborator' && this.activeFleet()?.id === fleetId;

          if (alreadyActiveInFleet) {
            if (machine !== this.assignedHarvester()) {
              this.assignedHarvester.set(machine);
              const ownerUid = this.activeFleet()?.ownerUid || fleetId;
              this.harvesterService.setCollaboratorRestrictions(true, machine, ownerUid);
              if (uid) {
                if (machine) {
                  localStorage.setItem(`harvester_assigned_machine_${uid}`, machine);
                } else {
                  localStorage.removeItem(`harvester_assigned_machine_${uid}`);
                }
              }
              const fleetHarvesters = this.activeFleet()?.harvesters || [];
              const merged = fleetHarvesters.length > 0 ? fleetHarvesters : (machine ? [machine] : []);
              if (merged.length > 0) {
                this.harvesterService.applyFleetHarvesters(merged, machine || merged[0]);
              }
            }
            return;
          }

          await this.activateCollaboratorFleet(fleetId, machine, {
            ownerName: data?.['ownerName'],
            ownerPhone: data?.['ownerPhone'],
            businessName: data?.['businessName']
          });
        },
        (error) => {
          console.debug('Phone mapping real-time listener error:', error);
        }
      );
    } catch (e) {
      console.debug('Error setting up collaborator real-time listener:', e);
    }
  }

  /**
   * Real-time listener for owner's fleet_groups document so member accept/decline updates appear immediately.
   */
  private startRealtimeOwnerFleetListener(ownerUid: string): void {
    if (this.ownerFleetUnsubscribe) {
      this.ownerFleetUnsubscribe();
      this.ownerFleetUnsubscribe = null;
    }

    if (!ownerUid || this.currentRole() !== 'owner') return;

    try {
      const fleetRef = doc(this.firestore, `fleet_groups/${ownerUid}`);
      this.ownerFleetUnsubscribe = onSnapshot(
        fleetRef,
        (snap) => {
          if (!snap.exists() || this.currentRole() !== 'owner') return;
          const fleetData = { id: snap.id, ...snap.data() } as FleetGroup;
          this.activeFleet.set(fleetData);
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(`harvester_fleet_${ownerUid}`, JSON.stringify(fleetData));
          }
        },
        (err) => {
          console.debug('Owner fleet listener error:', err);
        }
      );
    } catch {}
  }

  private startRealtimeCollaboratorFleetDocListener(fleetId: string): void {
    if (this.collaboratorFleetUnsubscribe) {
      this.collaboratorFleetUnsubscribe();
      this.collaboratorFleetUnsubscribe = null;
    }

    if (!fleetId || this.currentRole() !== 'collaborator') return;

    try {
      const fleetRef = doc(this.firestore, `fleet_groups/${fleetId}`);
      this.collaboratorFleetUnsubscribe = onSnapshot(
        fleetRef,
        (snap) => {
          if (!snap.exists() || this.currentRole() !== 'collaborator') return;
          const uid = this.auth.currentUser?.uid || this.userService.userProfile()?.uid;
          const fleetData = { id: snap.id, ...snap.data() } as FleetGroup;
          const cleanPhone = this.getCleanUserPhone();
          const myMember = (fleetData.members || []).find(
            (m) => (uid && m.uid === uid) || (cleanPhone && this.normalizePhone(m.phone) === cleanPhone)
          );
          const resolvedMachine = (myMember?.assignedHarvester ?? this.assignedHarvester()).trim();
          const ownerUid = fleetData.ownerUid || fleetData.id || fleetId;

          this.activeFleet.set(fleetData);
          this.assignedHarvester.set(resolvedMachine);

          if (uid && typeof localStorage !== 'undefined') {
            localStorage.setItem(`harvester_fleet_${uid}`, JSON.stringify(fleetData));
            if (resolvedMachine) {
              localStorage.setItem(`harvester_assigned_machine_${uid}`, resolvedMachine);
            } else {
              localStorage.removeItem(`harvester_assigned_machine_${uid}`);
            }
          }

          this.harvesterService.setCollaboratorRestrictions(true, resolvedMachine, ownerUid);
          const availableMachines =
            fleetData.harvesters && fleetData.harvesters.length > 0
              ? fleetData.harvesters
              : resolvedMachine
              ? [resolvedMachine]
              : [];
          if (availableMachines.length > 0) {
            this.harvesterService.applyFleetHarvesters(
              availableMachines,
              resolvedMachine || availableMachines[0]
            );
          }

          if (Array.isArray(fleetData.seasons) && fleetData.seasons.length > 0) {
            this.seasonService.applyFleetSeasons(
              fleetData.seasons,
              fleetData.defaultSeasonId,
              ownerUid
            );
          }
        },
        (err) => {
          console.debug('Collaborator fleet doc listener error:', err);
        }
      );
    } catch {}
  }

  private async revertToOwnerState(uid?: string): Promise<void> {
    if (this.collaboratorFleetUnsubscribe) {
      this.collaboratorFleetUnsubscribe();
      this.collaboratorFleetUnsubscribe = null;
    }
    if (uid && typeof localStorage !== 'undefined') {
      localStorage.setItem(`harvester_role_${uid}`, 'owner');
      localStorage.removeItem(`harvester_fleet_${uid}`);
      localStorage.removeItem(`harvester_assigned_machine_${uid}`);
    }
    this.harvesterService.setCollaboratorRestrictions(false, '', null);
    this.seasonService.setCollaboratorContext(false, null);
    this.currentRole.set('owner');
    this.activeFleet.set(null);
    this.assignedHarvester.set('');
    await this.loadFleetContext();
    await this.harvesterService.loadHarvesters();
    await this.seasonService.loadSeasons(uid);
  }

  private async activateCollaboratorFleet(
    fleetId: string,
    machine: string,
    fallbackMeta?: { ownerName?: string; ownerPhone?: string; businessName?: string }
  ): Promise<void> {
    const uid = this.auth.currentUser?.uid || this.userService.userProfile()?.uid;

    if (this.ownerFleetUnsubscribe) {
      this.ownerFleetUnsubscribe();
      this.ownerFleetUnsubscribe = null;
    }

    let fleetData: FleetGroup;
    try {
      const fleetRef = doc(this.firestore, `fleet_groups/${fleetId}`);
      const fleetSnap = await getDoc(fleetRef);
      if (fleetSnap.exists()) {
        fleetData = { id: fleetSnap.id, ...fleetSnap.data() } as FleetGroup;
      } else {
        fleetData = {
          id: fleetId,
          ownerUid: fleetId,
          ownerName: fallbackMeta?.ownerName || 'हार्वेस्टर मालिक',
          ownerPhone: fallbackMeta?.ownerPhone || '',
          businessName: fallbackMeta?.businessName || 'हार्वेस्टर दल',
          harvesters: machine ? [machine] : ['Harvester 1'],
          members: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
      }
    } catch {
      fleetData = {
        id: fleetId,
        ownerUid: fleetId,
        ownerName: fallbackMeta?.ownerName || 'हार्वेस्टर मालिक',
        ownerPhone: fallbackMeta?.ownerPhone || '',
        businessName: fallbackMeta?.businessName || 'हार्वेस्टर दल',
        harvesters: machine ? [machine] : ['Harvester 1'],
        members: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
    }

    const cleanPhone = this.getCleanUserPhone();
    const myMember = (fleetData.members || []).find(
      (m) => (uid && m.uid === uid) || (cleanPhone && this.normalizePhone(m.phone) === cleanPhone)
    );
    const resolvedMachine = (machine || myMember?.assignedHarvester || '').trim();
    const ownerUid = fleetData.ownerUid || fleetId;

    this.currentRole.set('collaborator');
    this.activeFleet.set(fleetData);
    this.assignedHarvester.set(resolvedMachine);

    if (uid && typeof localStorage !== 'undefined') {
      localStorage.setItem(`harvester_role_${uid}`, 'collaborator');
      localStorage.setItem(`harvester_fleet_${uid}`, JSON.stringify(fleetData));
      localStorage.setItem(`fleet_join_ack_${fleetId}`, 'true');
      if (resolvedMachine) {
        localStorage.setItem(`harvester_assigned_machine_${uid}`, resolvedMachine);
      } else {
        localStorage.removeItem(`harvester_assigned_machine_${uid}`);
      }
    }

    // Lock harvester and season contexts to inviting owner's fleet
    this.harvesterService.setCollaboratorRestrictions(true, resolvedMachine, ownerUid);
    this.seasonService.setCollaboratorContext(true, ownerUid);

    const availableMachines =
      fleetData.harvesters && fleetData.harvesters.length > 0
        ? fleetData.harvesters
        : resolvedMachine
        ? [resolvedMachine]
        : [];
    if (availableMachines.length > 0) {
      this.harvesterService.applyFleetHarvesters(
        availableMachines,
        resolvedMachine || availableMachines[0]
      );
    }

    if (Array.isArray(fleetData.seasons) && fleetData.seasons.length > 0) {
      this.seasonService.applyFleetSeasons(fleetData.seasons, fleetData.defaultSeasonId, ownerUid);
    }
    await this.seasonService.loadSeasons(ownerUid);

    this.startRealtimeCollaboratorFleetDocListener(fleetId);
  }

  /**
   * User clicks Accept on the collaboration prompt modal.
   * Updates status to 'accepted' in Firestore, switches user into collaborator role,
   * and binds their assigned harvester machine.
   */
  async acceptCollaborationInvite(): Promise<void> {
    const modalData = this.newCollaboratorJoinModal();
    if (!modalData) return;

    const profile = this.userService.userProfile();
    const uid = this.auth.currentUser?.uid || profile?.uid;
    const cleanPhone = this.getCleanUserPhone();
    const fleetId = modalData.fleetId;
    const nowIso = new Date().toISOString();

    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(`fleet_join_ack_${fleetId}`, 'true');
      }

      // 1. Update phone index status to 'accepted'
      if (cleanPhone) {
        try {
          const phoneMapRef = doc(this.firestore, `fleet_members_by_phone/${cleanPhone}`);
          await setDoc(
            phoneMapRef,
            {
              status: 'accepted',
              memberUid: uid || `phone_${cleanPhone}`,
              memberPhone: cleanPhone,
              memberName: profile?.name || `ऑपरेटर (${cleanPhone.slice(-4)})`,
              acceptedAt: nowIso,
              updatedAt: nowIso
            },
            { merge: true }
          );
        } catch {}
      }

      // 2. Update member record in fleet_groups/{fleetId}
      try {
        const fleetRef = doc(this.firestore, `fleet_groups/${fleetId}`);
        const fleetSnap = await getDoc(fleetRef);
        if (fleetSnap.exists()) {
          const fleetData = fleetSnap.data() as FleetGroup;
          const existingMembers = Array.isArray(fleetData.members) ? [...fleetData.members] : [];
          const memberPhone = cleanPhone || '';
          const resolvedName =
            profile?.name ||
            existingMembers.find((m) => this.normalizePhone(m.phone) === memberPhone)?.name ||
            `ऑपरेटर (${memberPhone.slice(-4) || 'Team'})`;

          let matched = false;
          const updatedMembers: FleetMember[] = existingMembers.map((m) => {
            const matches =
              (uid && m.uid === uid) ||
              (memberPhone && this.normalizePhone(m.phone) === memberPhone);
            if (matches) {
              matched = true;
              return {
                ...m,
                uid: uid || m.uid,
                name: profile?.name || m.name || resolvedName,
                phone: memberPhone || m.phone,
                assignedHarvester: modalData.assignedHarvester || m.assignedHarvester || '',
                status: 'accepted',
                joinedAt: nowIso
              };
            }
            return m;
          });

          if (!matched && uid) {
            updatedMembers.push({
              uid,
              name: resolvedName,
              phone: memberPhone,
              role: 'collaborator',
              assignedHarvester: modalData.assignedHarvester || '',
              status: 'accepted',
              invitedAt: modalData.invitedAt || nowIso,
              joinedAt: nowIso
            });
          }

          await setDoc(
            fleetRef,
            {
              members: updatedMembers,
              updatedAt: nowIso
            },
            { merge: true }
          );
        }
      } catch (err) {
        console.debug('Could not update fleet_groups member on accept:', err);
      }

      // 3. Persist joinedFleetId on user document
      if (uid) {
        try {
          const userRef = doc(this.firestore, `users/${uid}`);
          await setDoc(
            userRef,
            {
              joinedFleetId: fleetId,
              fleetRole: 'collaborator',
              assignedHarvester: modalData.assignedHarvester || ''
            },
            { merge: true }
          );
        } catch {}
      }

      // 4. Activate collaborator mode & sync harvesters
      await this.activateCollaboratorFleet(fleetId, modalData.assignedHarvester || '', {
        ownerName: modalData.ownerName,
        ownerPhone: modalData.ownerPhone,
        businessName: modalData.businessName
      });
    } catch (e) {
      console.error('Error accepting collaborator invite:', e);
    } finally {
      this.newCollaboratorJoinModal.set(null);
    }
  }

  /**
   * User clicks Decline on the collaboration prompt modal.
   * Marks invite as 'declined' and keeps user as independent owner.
   */
  async declineCollaborationInvite(): Promise<void> {
    const modalData = this.newCollaboratorJoinModal();
    if (!modalData) return;

    const profile = this.userService.userProfile();
    const uid = this.auth.currentUser?.uid || profile?.uid;
    const cleanPhone = this.getCleanUserPhone();
    const fleetId = modalData.fleetId;
    const nowIso = new Date().toISOString();

    this.newCollaboratorJoinModal.set(null);

    try {
      if (cleanPhone) {
        try {
          const phoneMapRef = doc(this.firestore, `fleet_members_by_phone/${cleanPhone}`);
          await setDoc(
            phoneMapRef,
            {
              status: 'declined',
              declinedAt: nowIso,
              updatedAt: nowIso
            },
            { merge: true }
          );
        } catch {}
      }

      try {
        const fleetRef = doc(this.firestore, `fleet_groups/${fleetId}`);
        const fleetSnap = await getDoc(fleetRef);
        if (fleetSnap.exists()) {
          const fleetData = fleetSnap.data() as FleetGroup;
          const updatedMembers = (fleetData.members || []).map((m) => {
            const matches =
              (uid && m.uid === uid) ||
              (cleanPhone && this.normalizePhone(m.phone) === cleanPhone);
            if (matches) {
              return {
                ...m,
                status: 'declined' as FleetMemberStatus,
                declinedAt: nowIso
              };
            }
            return m;
          });
          await setDoc(
            fleetRef,
            {
              members: updatedMembers,
              updatedAt: nowIso
            },
            { merge: true }
          );
        }
      } catch {}

      if (uid) {
        try {
          const userRef = doc(this.firestore, `users/${uid}`);
          await setDoc(
            userRef,
            {
              joinedFleetId: null,
              fleetRole: 'owner',
              assignedHarvester: ''
            },
            { merge: true }
          );
        } catch {}
        if (typeof localStorage !== 'undefined') {
          localStorage.removeItem(`fleet_join_ack_${fleetId}`);
          localStorage.setItem(`harvester_role_${uid}`, 'owner');
          localStorage.removeItem(`harvester_assigned_machine_${uid}`);
        }
      }

      if (this.currentRole() === 'collaborator') {
        await this.revertToOwnerState(uid);
      }
    } catch (e) {
      console.error('Error declining collaborator invite:', e);
    }
  }

  ngOnDestroy(): void {
    if (this.memberUnsubscribe) {
      this.memberUnsubscribe();
      this.memberUnsubscribe = null;
    }
    if (this.ownerFleetUnsubscribe) {
      this.ownerFleetUnsubscribe();
      this.ownerFleetUnsubscribe = null;
    }
    if (this.collaboratorFleetUnsubscribe) {
      this.collaboratorFleetUnsubscribe();
      this.collaboratorFleetUnsubscribe = null;
    }
    if (this.userDocUnsubscribe) {
      this.userDocUnsubscribe();
      this.userDocUnsubscribe = null;
    }
  }

  /**
   * Load fleet context for the current user.
   * Checks if user has accepted a collaboration invite or owns a fleet.
   * If a pending invite exists, keeps user as owner and opens the Accept/Decline prompt.
   */
  async loadFleetContext(): Promise<void> {
    const user = this.auth.currentUser;
    const profile = this.userService.userProfile();
    const uid = user?.uid || profile?.uid;
    if (!uid) {
      this.currentRole.set('owner');
      return;
    }

    // 1. Immediate offline / local cache hydration for zero-latency UI
    const cachedFleetStr = localStorage.getItem(`harvester_fleet_${uid}`);
    const cachedRole = localStorage.getItem(`harvester_role_${uid}`) as UserFleetRole | null;
    const cachedAssigned = localStorage.getItem(`harvester_assigned_machine_${uid}`) || '';

    if (cachedFleetStr) {
      try {
        const parsed = JSON.parse(cachedFleetStr);
        this.activeFleet.set(parsed);
        this.currentRole.set(cachedRole || 'owner');
        if (cachedRole === 'collaborator' && cachedAssigned) {
          this.assignedHarvester.set(cachedAssigned);
        } else {
          this.assignedHarvester.set('');
        }
      } catch {}
    } else {
      const currentHarvesters = this.harvesterService.harvesters();
      const fallbackFleet: FleetGroup = {
        id: uid,
        ownerUid: uid,
        ownerName: profile?.name || 'Owner',
        ownerPhone: profile?.phone || '',
        businessName: profile?.businessName || 'Harvester Fleet',
        harvesters: currentHarvesters.length > 0 ? currentHarvesters : ['Harvester 1'],
        members: [
          {
            uid,
            name: profile?.name || 'Owner',
            phone: profile?.phone || '',
            role: 'owner',
            status: 'accepted',
            joinedAt: new Date().toISOString()
          }
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      this.activeFleet.set(fallbackFleet);
      this.currentRole.set('owner');
      this.assignedHarvester.set('');
      localStorage.setItem(`harvester_fleet_${uid}`, JSON.stringify(fallbackFleet));
      localStorage.setItem(`harvester_role_${uid}`, 'owner');
    }

    // 2. Check user's own profile document in Firestore
    let joinedFleetId: string | null = null;
    let userData: any = null;

    try {
      const userRef = doc(this.firestore, 'users', uid);
      const userSnap = await getDoc(userRef);
      if (userSnap.exists()) {
        userData = userSnap.data();
        joinedFleetId = userData?.['joinedFleetId'] || null;
      }
    } catch (e: any) {
      console.debug('Firestore user document check fallback:', e?.message || e);
    }

    const rawUserPhone = profile?.phone || userData?.['phone'];
    const cleanUserPhone =
      this.getCleanUserPhone() || this.normalizePhone(rawUserPhone);

    // Always inspect phone-based fleet mapping to check pending/accepted/declined status
    let phoneFleetData: any = null;
    if (cleanUserPhone) {
      try {
        const phoneMapRef = doc(this.firestore, `fleet_members_by_phone/${cleanUserPhone}`);
        const phoneMapSnap = await getDoc(phoneMapRef);
        if (phoneMapSnap.exists()) {
          phoneFleetData = phoneMapSnap.data();
        }
      } catch (e: any) {
        console.debug('Firestore phone map lookup fallback:', e?.message || e);
      }

      if (typeof localStorage !== 'undefined') {
        try {
          localStorage.removeItem('harvester_phone_fleet_mappings');
          localStorage.removeItem('harvester_fleet_invites');
        } catch {}
      }
    }

    // Start real-time listener on phone mapping
    this.startRealtimeCollaboratorListener(cleanUserPhone);

    // Evaluate collaboration status safely
    if (phoneFleetData?.['fleetId']) {
      const mappedFleetId = phoneFleetData['fleetId'] as string;
      const rawStatus = phoneFleetData['status'] as FleetMemberStatus | undefined;
      const alreadyAcked =
        typeof localStorage !== 'undefined' &&
        localStorage.getItem(`fleet_join_ack_${mappedFleetId}`) === 'true';
      const effectiveStatus: FleetMemberStatus =
        rawStatus || (alreadyAcked ? 'accepted' : 'pending');

      if (effectiveStatus === 'accepted') {
        await this.activateCollaboratorFleet(
          mappedFleetId,
          phoneFleetData['assignedHarvester'] || '',
          {
            ownerName: phoneFleetData['ownerName'],
            ownerPhone: phoneFleetData['ownerPhone'],
            businessName: phoneFleetData['businessName']
          }
        );
        return;
      }

      if (effectiveStatus === 'pending') {
        // Show invite prompt; do NOT enter collaborator mode until accepted
        this.newCollaboratorJoinModal.set({
          fleetId: mappedFleetId,
          ownerUid: phoneFleetData['ownerUid'] || mappedFleetId,
          ownerName: phoneFleetData['ownerName'] || 'हार्वेस्टर मालिक',
          ownerPhone: this.normalizePhone(phoneFleetData['ownerPhone']) || '',
          businessName: phoneFleetData['businessName'] || 'हार्वेस्टर दल',
          assignedHarvester: phoneFleetData['assignedHarvester'] || '',
          status: 'pending',
          invitedAt: phoneFleetData['invitedAt'] || phoneFleetData['addedAt'] || ''
        });
        joinedFleetId = null;
      }

      if (effectiveStatus === 'declined') {
        if (joinedFleetId === mappedFleetId) {
          joinedFleetId = null;
        }
      }
    }

    // Fallback: user doc has joinedFleetId (e.g. if no phone mapping doc exists)
    if (joinedFleetId) {
      try {
        const fleetRef = doc(this.firestore, 'fleet_groups', joinedFleetId);
        const fleetSnap = await getDoc(fleetRef);
        if (fleetSnap.exists()) {
          const fleetData = fleetSnap.data() as FleetGroup;
          const myMembership = (fleetData.members || []).find(
            (m) =>
              m.uid === uid ||
              (cleanUserPhone && this.normalizePhone(m.phone) === cleanUserPhone)
          );
          // Only honor if still a member and not pending/declined
          if (myMembership && myMembership.status !== 'declined' && myMembership.status !== 'pending') {
            await this.activateCollaboratorFleet(
              joinedFleetId,
              myMembership.assignedHarvester || ''
            );
            return;
          }
        }
      } catch (e: any) {
        console.debug('Firestore collaborator fleet read fallback:', e?.message || e);
      }
    }

    // 4. User is Owner
    if (this.collaboratorFleetUnsubscribe) {
      this.collaboratorFleetUnsubscribe();
      this.collaboratorFleetUnsubscribe = null;
    }
    this.harvesterService.setCollaboratorRestrictions(false, '', null);
    this.seasonService.setCollaboratorContext(false, null);
    this.currentRole.set('owner');
    this.assignedHarvester.set('');
    localStorage.setItem(`harvester_role_${uid}`, 'owner');
    localStorage.removeItem(`harvester_assigned_machine_${uid}`);

    const currentHarvesters = await this.harvesterService.loadHarvesters();
    const ownerSeasons = await this.seasonService.loadSeasons(uid);
    const ownerDefaultSeasonId = this.seasonService.defaultSeason()?.id || '';

    try {
      const myFleetRef = doc(this.firestore, 'fleet_groups', uid);
      const myFleetSnap = await getDoc(myFleetRef);

      if (myFleetSnap.exists()) {
        const fleetData = { id: myFleetSnap.id, ...myFleetSnap.data() } as FleetGroup;
        const patch: any = {};
        if (
          currentHarvesters &&
          currentHarvesters.length > 0 &&
          (!fleetData.harvesters || fleetData.harvesters.length === 0)
        ) {
          fleetData.harvesters = currentHarvesters;
          patch.harvesters = currentHarvesters;
        }
        if (ownerSeasons && ownerSeasons.length > 0 && (!fleetData.seasons || fleetData.seasons.length === 0)) {
          fleetData.seasons = ownerSeasons;
          patch.seasons = ownerSeasons;
        }
        if (ownerDefaultSeasonId && !fleetData.defaultSeasonId) {
          fleetData.defaultSeasonId = ownerDefaultSeasonId;
          patch.defaultSeasonId = ownerDefaultSeasonId;
        }
        if (profile?.name && (!fleetData.ownerName || fleetData.ownerName === 'Owner')) {
          fleetData.ownerName = profile.name;
          patch.ownerName = profile.name;
        }
        if (profile?.phone && !fleetData.ownerPhone) {
          fleetData.ownerPhone = profile.phone;
          patch.ownerPhone = profile.phone;
        }
        if (
          profile?.businessName &&
          (!fleetData.businessName || fleetData.businessName === 'Harvester Fleet')
        ) {
          fleetData.businessName = profile.businessName;
          patch.businessName = profile.businessName;
        }
        if (Object.keys(patch).length > 0) {
          try {
            await setDoc(myFleetRef, patch, { merge: true });
          } catch {}
        }
        this.activeFleet.set(fleetData);
        localStorage.setItem(`harvester_fleet_${uid}`, JSON.stringify(fleetData));
      } else {
        const initialFleet: FleetGroup = {
          id: uid,
          ownerUid: uid,
          ownerName: profile?.name || 'Owner',
          ownerPhone: profile?.phone || '',
          businessName: profile?.businessName || 'Harvester Fleet',
          harvesters: currentHarvesters.length > 0 ? currentHarvesters : ['Harvester 1'],
          seasons: ownerSeasons,
          defaultSeasonId: ownerDefaultSeasonId,
          members: [
            {
              uid,
              name: profile?.name || 'Owner',
              phone: profile?.phone || '',
              role: 'owner',
              status: 'accepted',
              joinedAt: new Date().toISOString()
            }
          ],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };

        this.activeFleet.set(initialFleet);
        localStorage.setItem(`harvester_fleet_${uid}`, JSON.stringify(initialFleet));

        try {
          await setDoc(myFleetRef, initialFleet, { merge: true });
        } catch {}
      }

      this.startRealtimeOwnerFleetListener(uid);
    } catch (e: any) {
      console.debug('Firestore owner fleet sync fallback:', e?.message || e);
    }
  }

  /**
   * Send a direct collaboration request (NO OTP).
   * First verifies that the target phone number already has a registered account on the platform.
   * Writes a 'pending' invitation so the target user gets an Accept/Decline prompt in the app.
   */
  async sendCollaborationRequest(params: {
    phone: string;
    name?: string;
    assignedHarvester?: string;
  }): Promise<{ success: boolean; member: FleetMember; account: AccountLookupResult }> {
    const user = this.auth.currentUser;
    const profile = this.userService.userProfile();
    const uid = user?.uid || profile?.uid;
    if (!uid) {
      throw new Error('कृपया पहले लॉगिन करें');
    }

    const cleanPhone = this.normalizePhone(params.phone);
    if (cleanPhone.length !== 10 || !/^[6-9]\d{9}$/.test(cleanPhone)) {
      throw new Error('कृपया 10 अंकों का मान्य भारतीय मोबाइल नंबर दर्ज करें');
    }

    const myPhone = this.getCleanUserPhone();
    if (myPhone && myPhone === cleanPhone) {
      throw new Error('आप अपना खुद का नंबर टीम में सहयोगी के रूप में नहीं जोड़ सकते');
    }

    // 1. Verify platform account exists first
    const account = await this.checkRegisteredAccountByPhone(cleanPhone);
    if (!account.exists) {
      throw new Error(
        `इस नंबर (+91 ${cleanPhone}) पर प्लेटफॉर्म का कोई अकाउंट नहीं बना है। कृपया पहले उनसे ऐप में अकाउंट बनाने को कहें।`
      );
    }

    const fleet = this.activeFleet();
    if (!fleet) {
      throw new Error('मुख्य दल डेटा उपलब्ध नहीं है');
    }

    const existingActive = (fleet.members || []).find(
      (m) =>
        m.role === 'collaborator' &&
        this.normalizePhone(m.phone) === cleanPhone &&
        m.status === 'accepted'
    );
    if (existingActive) {
      throw new Error('यह सदस्य पहले से ही आपकी टीम में सक्रिय सहयोगी के रूप में जुड़ा है');
    }

    const nowIso = new Date().toISOString();
    const memberName =
      params.name?.trim() || account.name?.trim() || `ऑपरेटर (${cleanPhone.slice(-4)})`;
    const memberUid = account.uid || `phone_${cleanPhone}`;
    const ownerName = profile?.name || fleet.ownerName || 'हार्वेस्टर मालिक';
    const ownerPhone = myPhone || this.normalizePhone(fleet.ownerPhone);
    const businessName = profile?.businessName || fleet.businessName || 'हार्वेस्टर दल';

    const newMember: FleetMember = {
      uid: memberUid,
      name: memberName,
      phone: cleanPhone,
      role: 'collaborator',
      assignedHarvester: params.assignedHarvester || '',
      status: 'pending',
      invitedAt: nowIso,
      joinedAt: nowIso
    };

    const currentMembers = fleet.members || [];
    const updatedMembers = currentMembers.filter(
      (m) => this.normalizePhone(m.phone) !== cleanPhone && m.uid !== memberUid
    );
    updatedMembers.push(newMember);

    const updatedFleet: FleetGroup = {
      ...fleet,
      ownerName,
      ownerPhone,
      businessName,
      members: updatedMembers,
      updatedAt: nowIso
    };

    try {
      // 2. Update owner's fleet_groups document
      const fleetRef = doc(this.firestore, `fleet_groups/${uid}`);
      await setDoc(
        fleetRef,
        {
          ownerUid: uid,
          ownerName,
          ownerPhone,
          businessName,
          harvesters: updatedFleet.harvesters,
          members: updatedMembers,
          updatedAt: nowIso
        },
        { merge: true }
      );

      // 3. Write/overwrite pending invite on fleet_members_by_phone/{cleanPhone}
      // (Explicit set without merge ensures declined/old records cleanly reset to 'pending')
      const phoneMapRef = doc(this.firestore, `fleet_members_by_phone/${cleanPhone}`);
      await setDoc(phoneMapRef, {
        fleetId: uid,
        ownerUid: uid,
        ownerName,
        ownerPhone,
        businessName,
        phone: cleanPhone,
        memberUid,
        name: memberName,
        assignedHarvester: params.assignedHarvester || '',
        status: 'pending',
        invitedAt: nowIso,
        updatedAt: nowIso
      });
    } catch (err: any) {
      if (this.isPermissionDeniedError(err)) {
        throw new Error(
          'Firebase Firestore Rules में लिखने की अनुमति नहीं है (Missing permissions)। कृपया Firebase Console में प्रोजेक्ट की firestore.rules फाइल Publish करें।'
        );
      }
      throw err;
    }

    this.activeFleet.set(updatedFleet);
    localStorage.setItem(`harvester_fleet_${uid}`, JSON.stringify(updatedFleet));

    return { success: true, member: newMember, account };
  }

  /**
   * Owner revokes access / removes a member or cancels a pending invite
   */
  async removeMember(memberUidOrPhone: string): Promise<void> {
    const user = this.auth.currentUser;
    if (!user || this.currentRole() !== 'owner') {
      throw new Error('केवल मुख्य मालिक ही सदस्य को हटा सकते हैं');
    }

    const fleet = this.activeFleet();
    if (!fleet) return;

    const targetCleanPhone = this.normalizePhone(memberUidOrPhone);
    const memberToRemove = (fleet.members || []).find(
      (m) =>
        m.uid === memberUidOrPhone ||
        (targetCleanPhone && this.normalizePhone(m.phone) === targetCleanPhone)
    );
    const cleanPhone = this.normalizePhone(memberToRemove?.phone) || targetCleanPhone;

    const updatedMembers = (fleet.members || []).filter((m) => {
      if (m.uid === memberUidOrPhone) return false;
      if (cleanPhone && this.normalizePhone(m.phone) === cleanPhone) return false;
      return true;
    });

    const fleetRef = doc(this.firestore, `fleet_groups/${user.uid}`);
    try {
      await setDoc(
        fleetRef,
        {
          members: updatedMembers,
          updatedAt: new Date().toISOString()
        },
        { merge: true }
      );
    } catch {}

    // Clear member's phone mapping in Firestore
    if (cleanPhone) {
      try {
        const phoneMapRef = doc(this.firestore, `fleet_members_by_phone/${cleanPhone}`);
        await deleteDoc(phoneMapRef);
      } catch {}
    }

    // Clear member's joinedFleetId on user documents if present
    const candidateUserIds = new Set<string>();
    if (memberToRemove?.uid && !memberToRemove.uid.startsWith('collab_')) {
      candidateUserIds.add(memberToRemove.uid);
    }
    if (cleanPhone) {
      candidateUserIds.add(`phone_${cleanPhone}`);
    }
    for (const targetUid of candidateUserIds) {
      try {
        const memberUserRef = doc(this.firestore, `users/${targetUid}`);
        const snap = await getDoc(memberUserRef);
        if (snap.exists()) {
          await updateDoc(memberUserRef, {
            joinedFleetId: null,
            fleetRole: 'owner',
            assignedHarvester: ''
          });
        }
      } catch {}
    }

    const nextFleet: FleetGroup = {
      ...fleet,
      members: updatedMembers,
      updatedAt: new Date().toISOString()
    };
    this.activeFleet.set(nextFleet);
    localStorage.setItem(`harvester_fleet_${user.uid}`, JSON.stringify(nextFleet));
  }

  /**
   * Collaborator leaves the current fleet
   */
  async leaveFleet(): Promise<void> {
    const user = this.auth.currentUser;
    if (!user) return;

    const cleanPhone = this.getCleanUserPhone();
    const fleet = this.activeFleet();

    if (fleet) {
      try {
        const fleetRef = doc(this.firestore, `fleet_groups/${fleet.id}`);
        const updatedMembers = (fleet.members || []).filter((m) => {
          if (m.uid === user.uid) return false;
          if (cleanPhone && this.normalizePhone(m.phone) === cleanPhone) return false;
          return true;
        });
        await updateDoc(fleetRef, {
          members: updatedMembers,
          updatedAt: new Date().toISOString()
        });
      } catch {}
    }

    if (cleanPhone) {
      try {
        const phoneMapRef = doc(this.firestore, `fleet_members_by_phone/${cleanPhone}`);
        await deleteDoc(phoneMapRef);
      } catch {}
    }

    try {
      const userRef = doc(this.firestore, `users/${user.uid}`);
      await updateDoc(userRef, {
        joinedFleetId: null,
        fleetRole: 'owner',
        assignedHarvester: ''
      });
    } catch {}

    if (this.collaboratorFleetUnsubscribe) {
      this.collaboratorFleetUnsubscribe();
      this.collaboratorFleetUnsubscribe = null;
    }
    this.harvesterService.setCollaboratorRestrictions(false, '', null);
    this.seasonService.setCollaboratorContext(false, null);

    if (fleet?.id) {
      localStorage.removeItem(`fleet_join_ack_${fleet.id}`);
    }
    localStorage.removeItem(`harvester_fleet_${user.uid}`);
    localStorage.removeItem(`harvester_role_${user.uid}`);
    localStorage.removeItem(`harvester_assigned_machine_${user.uid}`);

    this.currentRole.set('owner');
    this.activeFleet.set(null);
    this.assignedHarvester.set('');

    await this.loadFleetContext();
    await this.harvesterService.loadHarvesters();
    await this.seasonService.loadSeasons(user.uid);
  }

  /**
   * Update fleet machine list in Firestore (only if owner)
   */
  async updateFleetHarvesters(harvesters: string[]): Promise<void> {
    const user = this.auth.currentUser;
    if (!user || this.currentRole() !== 'owner') return;

    const fleetRef = doc(this.firestore, `fleet_groups/${user.uid}`);
    await setDoc(
      fleetRef,
      {
        harvesters,
        updatedAt: new Date().toISOString()
      },
      { merge: true }
    );

    const fleet = this.activeFleet();
    if (fleet) {
      fleet.harvesters = harvesters;
      this.activeFleet.set({ ...fleet });
      localStorage.setItem(`harvester_fleet_${user.uid}`, JSON.stringify(fleet));
    }
  }

  /**
   * Update fleet business name in Firestore (only if owner)
   */
  async updateFleetBusinessName(businessName: string): Promise<void> {
    const user = this.auth.currentUser;
    if (!user || this.currentRole() !== 'owner') return;

    const fleetRef = doc(this.firestore, `fleet_groups/${user.uid}`);
    await setDoc(
      fleetRef,
      {
        businessName,
        updatedAt: new Date().toISOString()
      },
      { merge: true }
    );

    const fleet = this.activeFleet();
    if (fleet) {
      fleet.businessName = businessName;
      this.activeFleet.set({ ...fleet });
      localStorage.setItem(`harvester_fleet_${user.uid}`, JSON.stringify(fleet));
    }
  }

  /**
   * Determine if the specified record or reminder was created by the currently logged-in user.
   */
  isCreatedByCurrentUser(
    item:
      | {
          uid?: string;
          userPhone?: string;
          createdBy?: { uid?: string; phone?: string };
        }
      | null
      | undefined
  ): boolean {
    if (!item) return false;

    const currentUid = this.auth.currentUser?.uid || this.userService.userProfile()?.uid;
    const cleanUserPhone = this.getCleanUserPhone();
    const creatorUid = item.createdBy?.uid || item.uid;

    if (currentUid && creatorUid && creatorUid === currentUid) {
      return true;
    }

    if (cleanUserPhone) {
      if (creatorUid === `phone_${cleanUserPhone}`) {
        return true;
      }
      const itemPhone = this.normalizePhone(item.createdBy?.phone || item.userPhone);
      if (itemPhone && itemPhone === cleanUserPhone) {
        return true;
      }
    }

    return false;
  }

  /**
   * Check if current user has permission to edit the specified record.
   * - Owners can edit any record in their fleet or account.
   * - Collaborators can ONLY edit records that they personally created.
   */
  canEditRecord(record: HarvestCuttingRecord | null | undefined): boolean {
    if (!record) return false;
    if (this.isOwner()) return true;
    return this.isCreatedByCurrentUser(record);
  }

  /**
   * Check if current user has permission to delete or mark paid the specified record.
   */
  canDeleteRecord(record: HarvestCuttingRecord | null | undefined): boolean {
    return this.canEditRecord(record);
  }

  /**
   * Check if current user has permission to edit / convert / delete the specified reminder.
   * - Owners can edit/manage all team reminders.
   * - Collaborators can ONLY edit/manage reminders they personally created.
   */
  canEditReminder(reminder: Reminder | null | undefined): boolean {
    if (!reminder) return false;
    if (this.isOwner()) return true;
    return this.isCreatedByCurrentUser(reminder);
  }

  canDeleteReminder(reminder: Reminder | null | undefined): boolean {
    return this.canEditReminder(reminder);
  }

  /**
   * Filter helper for Team Scope Filter ('all' | 'mine' | 'uid:...' | 'phone:...')
   */
  matchesTeamScopeFilter(
    item:
      | {
          uid?: string;
          userPhone?: string;
          createdBy?: { uid?: string; phone?: string };
        }
      | null
      | undefined,
    teamFilter: string
  ): boolean {
    if (!teamFilter || teamFilter === 'all') return true;
    if (!item) return false;

    if (teamFilter === 'mine') {
      return this.isCreatedByCurrentUser(item);
    }

    const creatorUid = item.createdBy?.uid || item.uid || '';
    const itemPhone = this.normalizePhone(item.createdBy?.phone || item.userPhone);

    if (teamFilter.startsWith('uid:')) {
      const targetUid = teamFilter.slice(4);
      if (creatorUid && creatorUid === targetUid) return true;
      if (targetUid.startsWith('phone_') && itemPhone === this.normalizePhone(targetUid.slice(6))) {
        return true;
      }
      // Match member's phone in activeFleet if item only stored phone
      const member = (this.activeFleet()?.members || []).find((m) => m.uid === targetUid);
      const memberPhone = this.normalizePhone(member?.phone);
      if (memberPhone && itemPhone && memberPhone === itemPhone) return true;
      return false;
    }

    if (teamFilter.startsWith('phone:')) {
      const targetPhone = this.normalizePhone(teamFilter.slice(6));
      if (!targetPhone) return false;
      if (itemPhone && itemPhone === targetPhone) return true;
      if (creatorUid === `phone_${targetPhone}`) return true;
      return false;
    }

    return true;
  }
}
