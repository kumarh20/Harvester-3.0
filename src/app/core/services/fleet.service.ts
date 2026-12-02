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
  getDocs,
  deleteDoc,
  onSnapshot,
  type Unsubscribe
} from 'firebase/firestore';
import { Auth } from '@angular/fire/auth';
import { FleetGroup, FleetMember, FleetInvite, UserFleetRole } from '../models/fleet.model';
import { Record } from '../models/record.model';
import { UserService } from '../../services/user/user-service';
import { HarvesterService } from './harvester.service';

export interface CollaboratorJoinInfo {
  fleetId: string;
  ownerName: string;
  businessName: string;
  assignedHarvester?: string;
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

  // Real-time notification/modal for collaborator when joined by owner
  public newCollaboratorJoinModal = signal<CollaboratorJoinInfo | null>(null);

  private memberUnsubscribe: Unsubscribe | null = null;
  private userDocUnsubscribe: Unsubscribe | null = null;

  constructor(
    private firestore: Firestore,
    private auth: Auth,
    private userService: UserService,
    private harvesterService: HarvesterService
  ) {}

  /**
   * Extract reliable 10-digit phone number for current user from any available source
   */
  getCleanUserPhone(): string {
    const user = this.auth.currentUser;
    const profile = this.userService.userProfile();
    const uid = user?.uid || profile?.uid || '';

    // 1. Profile phone
    if (profile?.phone) {
      const p = String(profile.phone).replace(/\D/g, '').slice(-10);
      if (p.length === 10) return p;
    }

    // 2. Firebase Auth phoneNumber
    if (user?.phoneNumber) {
      const p = user.phoneNumber.replace(/\D/g, '').slice(-10);
      if (p.length === 10) return p;
    }

    // 3. Email alias: 9876543210@harvester.app
    if (user?.email && user.email.includes('@harvester.app')) {
      const p = user.email.split('@')[0].replace(/\D/g, '').slice(-10);
      if (p.length === 10) return p;
    }

    // 4. UID format: phone_9876543210
    if (uid && uid.startsWith('phone_')) {
      const p = uid.replace('phone_', '').replace(/\D/g, '').slice(-10);
      if (p.length === 10) return p;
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
        if (val) {
          const p = val.replace(/\D/g, '').slice(-10);
          if (p.length === 10) return p;
        }
      }
    }

    return '';
  }

  /**
   * Start real-time Firestore listener on user's phone index.
   * If the owner adds or updates this collaborator, the pop-up modal triggers immediately in real-time!
   */
  startRealtimeCollaboratorListener(): void {
    const cleanPhone = this.getCleanUserPhone();
    const uid = this.auth.currentUser?.uid;

    if (this.memberUnsubscribe) {
      this.memberUnsubscribe();
      this.memberUnsubscribe = null;
    }

    if (!cleanPhone) {
      return;
    }

    try {
      const phoneMapRef = doc(this.firestore, `fleet_members_by_phone/${cleanPhone}`);
      this.memberUnsubscribe = onSnapshot(phoneMapRef, async (snap) => {
        if (snap.exists()) {
          const data = snap.data();
          const fleetId = data?.['fleetId'];
          if (!fleetId) return;

          const currentRole = this.currentRole();
          const currentFleet = this.activeFleet();
          const alreadyAcked = localStorage.getItem(`fleet_join_ack_${fleetId}`) === 'true';

          // If already acknowledged and active in this fleet, just update machine if changed
          if (currentRole === 'collaborator' && currentFleet?.id === fleetId && alreadyAcked) {
            const machine = data?.['assignedHarvester'] || '';
            if (machine && machine !== this.assignedHarvester()) {
              this.assignedHarvester.set(machine);
              if (uid) localStorage.setItem(`harvester_assigned_machine_${uid}`, machine);
            }
            return;
          }

          // New collaboration or unacknowledged assignment!
          // Trigger the instant popup modal!
          this.newCollaboratorJoinModal.set({
            fleetId,
            ownerName: data?.['ownerName'] || 'हार्वेस्टर मालिक',
            businessName: data?.['businessName'] || 'हार्वेस्टर दल',
            assignedHarvester: data?.['assignedHarvester'] || ''
          });
        } else {
          // If phone mapping was removed by owner, revert collaborator back to owner
          if (this.currentRole() === 'collaborator') {
            if (uid) {
              localStorage.setItem(`harvester_role_${uid}`, 'owner');
              localStorage.removeItem(`harvester_fleet_${uid}`);
              localStorage.removeItem(`harvester_assigned_machine_${uid}`);
            }
            this.currentRole.set('owner');
            this.activeFleet.set(null);
            this.assignedHarvester.set('');
            await this.loadFleetContext();
          }
        }
      }, (error) => {
        console.debug('Phone mapping real-time listener error:', error);
      });
    } catch (e) {
      console.debug('Error setting up collaborator real-time listener:', e);
    }
  }

  /**
   * Collaborator acknowledges joining the fleet via the pop-up modal.
   * Immediately reconfigures role, harvesters, and fleet context.
   */
  async acknowledgeCollaboratorJoin(): Promise<void> {
    const modalData = this.newCollaboratorJoinModal();
    if (!modalData) return;

    const uid = this.auth.currentUser?.uid;
    const fleetId = modalData.fleetId;

    // 1. Mark as acknowledged locally
    localStorage.setItem(`fleet_join_ack_${fleetId}`, 'true');

    // 2. Fetch the fleet group details
    try {
      const fleetRef = doc(this.firestore, `fleet_groups/${fleetId}`);
      const fleetSnap = await getDoc(fleetRef);
      let fleetData: FleetGroup;
      if (fleetSnap.exists()) {
        fleetData = { id: fleetSnap.id, ...fleetSnap.data() } as FleetGroup;
      } else {
        fleetData = {
          id: fleetId,
          ownerUid: fleetId,
          ownerName: modalData.ownerName,
          ownerPhone: '',
          businessName: modalData.businessName,
          harvesters: ['Harvester 1'],
          members: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
      }

      // 3. Set collaborator role & fleet in signals & cache
      this.currentRole.set('collaborator');
      this.activeFleet.set(fleetData);
      this.assignedHarvester.set(modalData.assignedHarvester || '');

      if (uid) {
        localStorage.setItem(`harvester_role_${uid}`, 'collaborator');
        localStorage.setItem(`harvester_fleet_${uid}`, JSON.stringify(fleetData));
        if (modalData.assignedHarvester) {
          localStorage.setItem(`harvester_assigned_machine_${uid}`, modalData.assignedHarvester);
        }
      }

      // 4. Set harvesters in harvesterService to match owner's fleet
      if (fleetData.harvesters && fleetData.harvesters.length > 0) {
        await this.harvesterService.setHarvesters(
          fleetData.harvesters,
          modalData.assignedHarvester || fleetData.harvesters[0]
        );
      }

      // 5. Update user profile document in Firestore
      if (uid) {
        try {
          const userRef = doc(this.firestore, `users/${uid}`);
          await setDoc(userRef, {
            joinedFleetId: fleetId,
            fleetRole: 'collaborator'
          }, { merge: true });
        } catch {}
      }
    } catch (e) {
      console.error('Error acknowledging collaborator join:', e);
    } finally {
      this.newCollaboratorJoinModal.set(null);
    }
  }

  ngOnDestroy(): void {
    if (this.memberUnsubscribe) {
      this.memberUnsubscribe();
      this.memberUnsubscribe = null;
    }
    if (this.userDocUnsubscribe) {
      this.userDocUnsubscribe();
      this.userDocUnsubscribe = null;
    }
  }

  /**
   * Load fleet context for the current user.
   * Checks if user has joined a fleet or owns one.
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
        if (cachedAssigned) this.assignedHarvester.set(cachedAssigned);
      } catch {}
    } else {
      // Create sensible local initial fleet so UI never sits in a null/broken state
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
            joinedAt: new Date().toISOString()
          }
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      this.activeFleet.set(fallbackFleet);
      this.currentRole.set('owner');
      localStorage.setItem(`harvester_fleet_${uid}`, JSON.stringify(fallbackFleet));
      localStorage.setItem(`harvester_role_${uid}`, 'owner');
    }

    // 2. Check user's own profile document in Firestore (safely isolated)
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
      // Handled fallback: security rules or network might restrict users collection query
      console.debug('Firestore user document check fallback:', e?.message || e);
    }

    const rawUserPhone = profile?.phone || userData?.['phone'];
    const cleanUserPhone = this.getCleanUserPhone() || (rawUserPhone ? String(rawUserPhone).replace(/\D/g, '').slice(-10) : '');

    // Check phone-based fleet association if joinedFleetId is not in user document
    let phoneFleetData: any = null;
    if (!joinedFleetId && cleanUserPhone) {
      try {
        const phoneMapRef = doc(this.firestore, `fleet_members_by_phone/${cleanUserPhone}`);
        const phoneMapSnap = await getDoc(phoneMapRef);
        if (phoneMapSnap.exists()) {
          phoneFleetData = phoneMapSnap.data();
          joinedFleetId = phoneFleetData?.['fleetId'] || null;
        }
      } catch (e: any) {
        console.debug('Firestore phone map lookup fallback:', e?.message || e);
      }

      // Purge any legacy unencrypted phone mappings to eliminate data leaks
      if (typeof localStorage !== 'undefined') {
        try {
          localStorage.removeItem('harvester_phone_fleet_mappings');
          localStorage.removeItem('harvester_fleet_invites');
        } catch {}
      }
    }

    // Always start real-time listener so changes from owner sync instantly
    this.startRealtimeCollaboratorListener();

    // 3. If joined a fleet as collaborator, load that fleet
    if (joinedFleetId) {
      try {
        const fleetRef = doc(this.firestore, 'fleet_groups', joinedFleetId);
        const fleetSnap = await getDoc(fleetRef);

        if (fleetSnap.exists()) {
          const fleetData = { id: fleetSnap.id, ...fleetSnap.data() } as FleetGroup;
          this.activeFleet.set(fleetData);
          this.currentRole.set('collaborator');

          const userPhone = cleanUserPhone;
          const myMembership = fleetData.members?.find(m => m.uid === uid || (userPhone && m.phone.endsWith(userPhone)));
          const machine = myMembership?.assignedHarvester || phoneFleetData?.assignedHarvester || '';
          this.assignedHarvester.set(machine);

          localStorage.setItem(`harvester_fleet_${uid}`, JSON.stringify(fleetData));
          localStorage.setItem(`harvester_role_${uid}`, 'collaborator');
          if (machine) localStorage.setItem(`harvester_assigned_machine_${uid}`, machine);

          if (fleetData.harvesters && fleetData.harvesters.length > 0) {
            await this.harvesterService.setHarvesters(fleetData.harvesters, machine || fleetData.harvesters[0]);
          }

          // Check if collaborator has acknowledged this team join
          const alreadyAcked = localStorage.getItem(`fleet_join_ack_${joinedFleetId}`) === 'true';
          if (!alreadyAcked) {
            this.newCollaboratorJoinModal.set({
              fleetId: joinedFleetId,
              ownerName: fleetData.ownerName || phoneFleetData?.ownerName || 'हार्वेस्टर मालिक',
              businessName: fleetData.businessName || phoneFleetData?.businessName || 'हार्वेस्टर दल',
              assignedHarvester: machine
            });
          }

          return;
        }
      } catch (e: any) {
        console.debug('Firestore collaborator fleet read fallback:', e?.message || e);
      }
    }

    // 4. If not a collaborator, ensure owner status and sync owner's fleet in Firestore
    this.currentRole.set('owner');
    localStorage.setItem(`harvester_role_${uid}`, 'owner');

    const currentHarvesters = this.harvesterService.harvesters();

    try {
      const myFleetRef = doc(this.firestore, 'fleet_groups', uid);
      const myFleetSnap = await getDoc(myFleetRef);

      if (myFleetSnap.exists()) {
        const fleetData = { id: myFleetSnap.id, ...myFleetSnap.data() } as FleetGroup;
        if (currentHarvesters && currentHarvesters.length > 0 && (!fleetData.harvesters || fleetData.harvesters.length === 0)) {
          fleetData.harvesters = currentHarvesters;
          try {
            await setDoc(myFleetRef, { harvesters: currentHarvesters }, { merge: true });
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
          members: [
            {
              uid,
              name: profile?.name || 'Owner',
              phone: profile?.phone || '',
              role: 'owner',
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
    } catch (e: any) {
      // Silently handle Firestore permission/network errors and rely on local state
      console.debug('Firestore owner fleet sync fallback:', e?.message || e);
    }
  }

  /**
   * Create an OTP invite for a collaborator phone number.
   * Generates a 6-digit PIN and WhatsApp message link.
   */
  async createInvite(targetPhone: string, assignedHarvester?: string): Promise<{ code: string; whatsappUrl: string; smsUrl: string }> {
    const user = this.auth.currentUser;
    const uid = user?.uid || this.userService.userProfile()?.uid || 'owner';

    const cleanPhone = targetPhone.replace(/\D/g, '').slice(-10);
    if (cleanPhone.length !== 10 || !/^[6-9]\d{9}$/.test(cleanPhone)) {
      throw new Error('कृपया 10 अंकों का मान्य भारतीय मोबाइल नंबर दर्ज करें');
    }

    const fleet = this.activeFleet();
    const ownerName = this.userService.userProfile()?.name || fleet?.ownerName || 'Owner';
    const businessName = this.userService.userProfile()?.businessName || fleet?.businessName || 'Harvester';

    // Generate random 6-digit OTP
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = Date.now() + 24 * 60 * 60 * 1000; // 24 hours

    const inviteDoc: FleetInvite = {
      code,
      fleetId: uid,
      ownerUid: uid,
      ownerName,
      businessName,
      targetPhone: cleanPhone,
      assignedHarvester: assignedHarvester || '',
      createdAt: new Date().toISOString(),
      expiresAt,
      status: 'pending'
    };

    // 1. Try to save in Firestore fleet_invites collection
    try {
      const inviteRef = doc(this.firestore, `fleet_invites/${code}`);
      await setDoc(inviteRef, inviteDoc);
    } catch (firestoreErr: any) {
      console.debug('Firestore invite write fallback:', firestoreErr?.message || firestoreErr);
    }

    // Pre-fill WhatsApp and SMS invite text
    const message = `🚜 *${businessName}* में आपका स्वागत है!\n\n` +
      `नमस्ते! ${ownerName} ने आपको अपने हार्वेस्टर दल (Fleet) से जुड़ने का निमंत्रण भेजा है।\n` +
      (assignedHarvester ? `आपकी असाइन मशीन: *${assignedHarvester}*\n` : '') +
      `\n🔐 आपका 6-अंकों का ओटीपी / जॉइनिंग कोड है: *${code}*\n\n` +
      `कृपया अपने हार्वेस्टर ऐप की सेटिंग्स में जाकर "सहयोगी व टीम" -> "कोड से जुड़ें" में यह कोड डालें।`;

    const whatsappUrl = `https://wa.me/91${cleanPhone}?text=${encodeURIComponent(message)}`;
    const smsUrl = `sms:+91${cleanPhone}?body=${encodeURIComponent(message)}`;

    return { code, whatsappUrl, smsUrl };
  }

  /**
   * Verify an invite code and join the fleet as a Collaborator.
   */
  async joinFleetWithCode(code: string): Promise<{ success: boolean; businessName: string; ownerName: string }> {
    const user = this.auth.currentUser;
    const uid = user?.uid || this.userService.userProfile()?.uid;
    if (!uid) throw new Error('कृपया पहले लॉगिन करें');

    const cleanCode = code.trim();
    if (cleanCode.length !== 6) {
      throw new Error('कृपया मान्य 6-अंकों का कोड दर्ज करें');
    }

    let invite: FleetInvite | null = null;

    // 1. Check Firestore fleet_invites
    try {
      const inviteRef = doc(this.firestore, `fleet_invites/${cleanCode}`);
      const inviteSnap = await getDoc(inviteRef);
      if (inviteSnap.exists()) {
        invite = inviteSnap.data() as FleetInvite;
      }
    } catch (e: any) {
      console.debug('Firestore read invite fallback:', e?.message || e);
    }

    if (!invite) {
      throw new Error('अमान्य या पुराना कोड! कृपया मालिक से नया कोड मांगें।');
    }

    if (invite.expiresAt < Date.now()) {
      throw new Error('यह कोड समाप्त (expired) हो चुका है। कृपया नया कोड लें।');
    }

    let fleetData: FleetGroup | null = null;
    try {
      const fleetRef = doc(this.firestore, `fleet_groups/${invite.fleetId}`);
      const fleetSnap = await getDoc(fleetRef);
      if (fleetSnap.exists()) {
        fleetData = fleetSnap.data() as FleetGroup;
      }
    } catch (e: any) {
      console.debug('Firestore read fleet fallback:', e?.message || e);
    }

    if (!fleetData) {
      fleetData = {
        id: invite.fleetId,
        ownerUid: invite.ownerUid,
        ownerName: invite.ownerName,
        ownerPhone: '',
        businessName: invite.businessName,
        harvesters: invite.assignedHarvester ? [invite.assignedHarvester] : ['Harvester 1'],
        members: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
    }

    const profile = this.userService.userProfile();
    const newMember: FleetMember = {
      uid,
      name: profile?.name || 'Collaborator',
      phone: profile?.phone || invite.targetPhone,
      role: 'collaborator',
      assignedHarvester: invite.assignedHarvester || '',
      joinedAt: new Date().toISOString()
    };

    const updatedMembers = (fleetData.members || []).filter(m => m.uid !== uid);
    updatedMembers.push(newMember);
    fleetData.members = updatedMembers;

    // Update Firestore if permitted
    try {
      const fleetRef = doc(this.firestore, `fleet_groups/${invite.fleetId}`);
      await setDoc(fleetRef, {
        members: updatedMembers,
        updatedAt: new Date().toISOString()
      }, { merge: true });
    } catch {}

    try {
      const userRef = doc(this.firestore, `users/${uid}`);
      await setDoc(userRef, { joinedFleetId: invite.fleetId }, { merge: true });
    } catch {}

    try {
      const inviteRef = doc(this.firestore, `fleet_invites/${cleanCode}`);
      await updateDoc(inviteRef, { status: 'accepted' });
    } catch {}

    // Update local state
    localStorage.setItem(`harvester_fleet_${uid}`, JSON.stringify(fleetData));
    localStorage.setItem(`harvester_role_${uid}`, 'collaborator');
    if (invite.assignedHarvester) {
      localStorage.setItem(`harvester_assigned_machine_${uid}`, invite.assignedHarvester);
      this.assignedHarvester.set(invite.assignedHarvester);
    }
    this.currentRole.set('collaborator');
    this.activeFleet.set(fleetData);

    if (fleetData.harvesters && fleetData.harvesters.length > 0) {
      await this.harvesterService.setHarvesters(fleetData.harvesters, invite.assignedHarvester || fleetData.harvesters[0]);
    }

    return {
      success: true,
      businessName: invite.businessName,
      ownerName: invite.ownerName
    };
  }

  /**
   * Directly add a collaborator to the fleet after WhatsApp OTP verification by the owner.
   */
  async addCollaboratorDirectly(params: {
    phone: string;
    name?: string;
    assignedHarvester?: string;
  }): Promise<{ success: boolean; member: FleetMember }> {
    const user = this.auth.currentUser;
    const uid = user?.uid || this.userService.userProfile()?.uid || 'owner';
    const cleanPhone = params.phone.replace(/\D/g, '').slice(-10);

    if (cleanPhone.length !== 10 || !/^[6-9]\d{9}$/.test(cleanPhone)) {
      throw new Error('कृपया 10 अंकों का मान्य मोबाइल नंबर दर्ज करें');
    }

    const fleet = this.activeFleet();
    if (!fleet) {
      throw new Error('मुख्य दल डेटा उपलब्ध नहीं है');
    }

    const memberName = params.name?.trim() || `ऑपरेटर (${cleanPhone.slice(-4)})`;
    const newMember: FleetMember = {
      uid: `collab_${cleanPhone}`,
      name: memberName,
      phone: cleanPhone,
      role: 'collaborator',
      assignedHarvester: params.assignedHarvester || '',
      joinedAt: new Date().toISOString()
    };

    // Filter out if already in list
    const currentMembers = fleet.members || [];
    const updatedMembers = currentMembers.filter(m => m.phone !== cleanPhone);
    updatedMembers.push(newMember);
    fleet.members = updatedMembers;
    fleet.updatedAt = new Date().toISOString();

    // 1. Update owner's fleet in Firestore
    try {
      const fleetRef = doc(this.firestore, `fleet_groups/${uid}`);
      await setDoc(fleetRef, {
        members: updatedMembers,
        updatedAt: fleet.updatedAt
      }, { merge: true });
    } catch (e: any) {
      console.debug('Firestore fleet member write fallback:', e?.message || e);
    }

    // 2. Write to fleet_members_by_phone index
    try {
      const phoneMapRef = doc(this.firestore, `fleet_members_by_phone/${cleanPhone}`);
      await setDoc(phoneMapRef, {
        fleetId: uid,
        ownerUid: uid,
        ownerName: fleet.ownerName,
        businessName: fleet.businessName,
        phone: cleanPhone,
        name: memberName,
        assignedHarvester: params.assignedHarvester || '',
        addedAt: new Date().toISOString()
      }, { merge: true });
    } catch (e: any) {
      console.debug('Firestore phone map write fallback:', e?.message || e);
    }

    // 3. If collaborator already has an account, update joinedFleetId directly
    try {
      const usersRef = collection(this.firestore, 'users');
      const qUsers = query(usersRef, where('phone', '==', cleanPhone));
      const snapUsers = await getDocs(qUsers);
      for (const d of snapUsers.docs) {
        await setDoc(d.ref, {
          joinedFleetId: uid,
          fleetRole: 'collaborator',
          assignedHarvester: params.assignedHarvester || ''
        }, { merge: true });
      }

      // Also ensure direct phone-based user doc
      const directPhoneUserRef = doc(this.firestore, `users/phone_${cleanPhone}`);
      await setDoc(directPhoneUserRef, {
        joinedFleetId: uid,
        fleetRole: 'collaborator',
        assignedHarvester: params.assignedHarvester || ''
      }, { merge: true });
    } catch {}

    // 4. In-memory and active fleet update
    this.activeFleet.set({ ...fleet });
    localStorage.setItem(`harvester_fleet_${uid}`, JSON.stringify(fleet));

    return { success: true, member: newMember };
  }

  /**
   * Owner revokes access / removes a member from the fleet
   */
  async removeMember(memberUid: string): Promise<void> {
    const user = this.auth.currentUser;
    if (!user || this.currentRole() !== 'owner') {
      throw new Error('केवल मुख्य मालिक ही सदस्य को हटा सकते हैं');
    }

    const fleet = this.activeFleet();
    if (!fleet) return;

    const memberToRemove = (fleet.members || []).find(m => m.uid === memberUid);
    const memberPhone = memberToRemove?.phone;
    const cleanPhone = memberPhone ? memberPhone.replace(/\D/g, '').slice(-10) : '';

    const updatedMembers = (fleet.members || []).filter(m => m.uid !== memberUid);

    const fleetRef = doc(this.firestore, `fleet_groups/${user.uid}`);
    try {
      await setDoc(fleetRef, {
        members: updatedMembers,
        updatedAt: new Date().toISOString()
      }, { merge: true });
    } catch {}

    // Also clear member's phone mapping in Firestore
    if (cleanPhone) {
      try {
        const phoneMapRef = doc(this.firestore, `fleet_members_by_phone/${cleanPhone}`);
        await deleteDoc(phoneMapRef);
      } catch {}
    }

    // Also clear member's joinedFleetId in their user document
    try {
      const memberUserRef = doc(this.firestore, `users/${memberUid}`);
      await updateDoc(memberUserRef, { joinedFleetId: null });
    } catch {}

    // Update local state
    fleet.members = updatedMembers;
    this.activeFleet.set({ ...fleet });
    localStorage.setItem(`harvester_fleet_${user.uid}`, JSON.stringify(fleet));
  }

  /**
   * Collaborator leaves the current fleet
   */
  async leaveFleet(): Promise<void> {
    const user = this.auth.currentUser;
    if (!user) return;

    const fleet = this.activeFleet();
    if (fleet) {
      try {
        const fleetRef = doc(this.firestore, `fleet_groups/${fleet.id}`);
        const updatedMembers = (fleet.members || []).filter(m => m.uid !== user.uid);
        await updateDoc(fleetRef, { members: updatedMembers });
      } catch {}
    }

    const userRef = doc(this.firestore, `users/${user.uid}`);
    await updateDoc(userRef, { joinedFleetId: null });

    localStorage.removeItem(`harvester_fleet_${user.uid}`);
    localStorage.removeItem(`harvester_role_${user.uid}`);
    localStorage.removeItem(`harvester_assigned_machine_${user.uid}`);

    this.currentRole.set('owner');
    this.activeFleet.set(null);
    this.assignedHarvester.set('');

    await this.loadFleetContext();
  }

  /**
   * Update fleet machine list in Firestore (only if owner)
   */
  async updateFleetHarvesters(harvesters: string[]): Promise<void> {
    const user = this.auth.currentUser;
    if (!user || this.currentRole() !== 'owner') return;

    const fleetRef = doc(this.firestore, `fleet_groups/${user.uid}`);
    await setDoc(fleetRef, {
      harvesters,
      updatedAt: new Date().toISOString()
    }, { merge: true });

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
    await setDoc(fleetRef, {
      businessName,
      updatedAt: new Date().toISOString()
    }, { merge: true });

    const fleet = this.activeFleet();
    if (fleet) {
      fleet.businessName = businessName;
      this.activeFleet.set({ ...fleet });
      localStorage.setItem(`harvester_fleet_${user.uid}`, JSON.stringify(fleet));
    }
  }

  /**
   * Check if current user has permission to edit the specified record.
   * - Owners can edit any record in their fleet or account.
   * - Collaborators can ONLY edit records that they personally created.
   */
  canEditRecord(record: Record | null | undefined): boolean {
    if (!record) return false;
    if (this.isOwner()) return true;

    const currentUid = this.auth.currentUser?.uid;
    if (!currentUid) return false;

    // Check if record was created by this user
    const creatorUid = record.createdBy?.uid || (record as any).uid;
    if (creatorUid && creatorUid === currentUid) {
      return true;
    }

    // Secondary fallback: check createdBy.phone if available
    const userPhone = this.userService.userProfile()?.phone;
    if (userPhone && record.createdBy?.phone) {
      const clean1 = userPhone.replace(/\D/g, '').slice(-10);
      const clean2 = record.createdBy.phone.replace(/\D/g, '').slice(-10);
      if (clean1 && clean1 === clean2) {
        return true;
      }
    }

    return false;
  }

  /**
   * Check if current user has permission to delete or mark paid the specified record.
   */
  canDeleteRecord(record: Record | null | undefined): boolean {
    return this.canEditRecord(record);
  }
}
