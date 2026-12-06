import { Component, signal, computed, effect, inject, ViewEncapsulation, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormBuilder, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatSelectModule } from '@angular/material/select';
import { MatAutocompleteModule, MatAutocompleteTrigger, MatAutocompleteSelectedEvent } from '@angular/material/autocomplete';
import { MatDialog, MatDialogModule } from '@angular/material/dialog';
import { LandMeasurementComponent } from '../land-measurement/land-measurement.component';
import { DateTimePickerDialogComponent, DateTimePickerResult } from '../../shared/components/date-time-picker-dialog/date-time-picker-dialog.component';
import { RecordsService } from '../../core/services/records.service';
import { HarvesterService } from '../../core/services/harvester.service';
import { FleetService } from '../../core/services/fleet.service';
import { RemindersService } from '../../core/services/reminders.service';
import { SeasonService } from '../../core/services/season.service';
import { ToastService } from '../../shared/services/toast.service';
import { LoaderService } from '../../shared/services/loader.service';
import { TranslationService } from '../../shared/services/translation.service';
import { DialogService } from '../../shared/services/dialog.service';
import { Auth } from '@angular/fire/auth';
import { AppNavigationService } from '../../core/services/app-navigation.service';
import { UserPreferencesService } from '../../core/services/user-preferences.service';
import { parseDate, formatDateToDDMMYYYY } from '../../core/utils/date.utils';

@Component({
  selector: 'app-add-new',
  standalone: true,
  imports: [
    CommonModule,
    ReactiveFormsModule,
    MatFormFieldModule,
    MatInputModule,
    MatButtonModule,
    MatIconModule,
    MatProgressSpinnerModule,
    MatSelectModule,
    MatAutocompleteModule,
    MatDialogModule
  ],
  templateUrl: './add-new.component.html',
  styleUrl: './add-new.component.scss',
  encapsulation: ViewEncapsulation.None
})
export class AddNewComponent implements OnInit {
  private userPreferences = inject(UserPreferencesService);
  // Reactive Form with FormControls
  recordForm!: FormGroup;

  // Calculated values
  totalPayment = signal(0);
  pendingPayment = signal(0);

  // Loading state
  isSubmitting = signal(false);

  // Edit mode state
  isEditMode = signal(false);
  editingRecordId = signal<string | null>(null);
  currentDate = new Date();

  // Temporary selected time in date & time picker
  tempSelectedTime = signal<string>(this.getCurrentTimeString());

  // Converted from reminder ID (if coming from booking conversion)
  fromReminderId = signal<string | null>(null);

  // Existing Farmer Detection & Locking state
  isExistingFarmerLocked = signal(false);
  private isCheckingFarmer = false;

  // Computed signals for form titles
  formTitle = computed(() => {
    this.translationService.t();
    return this.isEditMode() 
      ? this.translationService.get('form.editRecord')
      : this.translationService.get('form.addNewRecord');
  });
  
  formSubtitle = computed(() => {
    this.translationService.t();
    return this.isEditMode()
      ? this.translationService.get('form.editRecord')
      : this.translationService.get('form.farmerInfo');
  });
  
  submitButtonText = computed(() => {
    this.translationService.t();
    return this.isEditMode()
      ? this.translationService.get('common.update')
      : this.translationService.get('common.save');
  });

  // Computed signal for minimum payment date
  // Returns today's date when creating new record, null when editing (allows past dates)
  minPaymentDate = computed(() => 
    this.isEditMode() ? null : new Date()
  );

  // Harvester autocomplete & manual typing support
  harvesterSearchQuery = signal<string>('');
  isHarvesterLocked = computed(() => this.fleetService.hasAssignedHarvesterLock());

  filteredHarvesters = computed(() => {
    if (this.isHarvesterLocked()) {
      const assigned = this.fleetService.assignedHarvester().trim();
      return assigned ? [assigned] : [];
    }
    const list = this.harvesterService.harvesters();
    const query = this.harvesterSearchQuery().trim().toLowerCase();
    if (!query) return list;
    const matches = list.filter(h => h.toLowerCase().includes(query));
    return matches.length > 0 ? matches : list;
  });

  onHarvesterInput(event: Event): void {
    if (this.isHarvesterLocked() || this.fleetService.isCollaborator()) return;
    const target = event.target as HTMLInputElement;
    this.harvesterSearchQuery.set(target.value || '');
  }

  onHarvesterFocus(): void {
    if (this.isHarvesterLocked() || this.fleetService.isCollaborator()) return;
    this.harvesterSearchQuery.set('');
  }

  toggleHarvesterPanel(trigger: MatAutocompleteTrigger): void {
    if (this.isHarvesterLocked()) return;
    if (trigger.panelOpen) {
      trigger.closePanel();
    } else {
      this.harvesterSearchQuery.set('');
      trigger.openPanel();
    }
  }

  onHarvesterOptionSelected(event: MatAutocompleteSelectedEvent): void {
    if (this.isHarvesterLocked()) return;
    this.recordForm.patchValue({ harvester: event.option.value });
    this.harvesterSearchQuery.set('');
  }

  constructor(
    private fb: FormBuilder,
    private recordsService: RecordsService,
    private remindersService: RemindersService,
    public harvesterService: HarvesterService,
    public fleetService: FleetService,
    public seasonService: SeasonService,
    private toastService: ToastService,
    private route: ActivatedRoute,
    private router: Router,
    public translationService: TranslationService,
    private loaderService: LoaderService,
    private auth: Auth,
    private dialog: MatDialog,
    private dialogService: DialogService,
    public appNavigationService: AppNavigationService
  ) {
    this.initializeForm();

    // Keep assigned shared harvester synced whenever fleet context hydrates
    effect(() => {
      const locked = this.isHarvesterLocked();
      const assigned = this.fleetService.assignedHarvester().trim();
      const isEdit = this.isEditMode();
      if (locked && assigned && !isEdit && this.recordForm) {
        const current = (this.recordForm.get('harvester')?.value || '').toString().trim();
        if (current !== assigned) {
          this.recordForm.patchValue({ harvester: assigned }, { emitEvent: false });
        }
      }
    });

    // Keep season selection synced to owner's default season automatically
    effect(() => {
      const seasons = this.seasonService.seasons();
      const defSeason = this.seasonService.defaultSeason();
      const isEdit = this.isEditMode();
      if (!isEdit && this.recordForm && seasons.length > 0) {
        const currentId = (this.recordForm.get('seasonId')?.value || '').toString();
        const isValidInList = seasons.some(s => s.id === currentId);
        if (!currentId || !isValidInList) {
          if (defSeason?.id) {
            this.recordForm.patchValue({ seasonId: defSeason.id }, { emitEvent: false });
          }
        }
      }
    });
  }

  goBack(): void {
    this.appNavigationService.back('/records');
  }

  cuttingDateTimeDisplay = signal<string>('');
  paymentDateDisplay = signal<string>('');

  updateDateTimeDisplays(): void {
    if (!this.recordForm) return;
    const d = this.recordForm.get('date')?.value;
    const t = this.recordForm.get('cuttingTime')?.value;
    if (d) {
      const dateObj = d instanceof Date ? d : new Date(d);
      if (!isNaN(dateObj.getTime())) {
        const dd = String(dateObj.getDate()).padStart(2, '0');
        const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
        const yyyy = dateObj.getFullYear();
        
        let timeFormatted = '';
        if (t) {
          const [hStr, mStr] = t.split(':');
          let h = parseInt(hStr, 10) || 0;
          const period = h >= 12 ? 'PM' : 'AM';
          h = h % 12;
          h = h ? h : 12;
          timeFormatted = `, ${h}:${mStr || '00'} ${period}`;
        }
        this.cuttingDateTimeDisplay.set(`${dd}/${mm}/${yyyy}${timeFormatted}`);
      } else {
        this.cuttingDateTimeDisplay.set('');
      }
    } else {
      this.cuttingDateTimeDisplay.set('');
    }

    const payD = this.recordForm.get('fullPaymentDate')?.value;
    if (payD) {
      const dateObj = payD instanceof Date ? payD : new Date(payD);
      if (!isNaN(dateObj.getTime())) {
        const dd = String(dateObj.getDate()).padStart(2, '0');
        const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
        const yyyy = dateObj.getFullYear();
        this.paymentDateDisplay.set(`${dd}/${mm}/${yyyy}`);
      } else {
        this.paymentDateDisplay.set('');
      }
    } else {
      this.paymentDateDisplay.set('');
    }
  }

  openCuttingDateTimePicker(): void {
    const currentDateVal = this.recordForm.get('date')?.value || new Date();
    const currentTimeVal = this.recordForm.get('cuttingTime')?.value || this.getCurrentTimeString();

    const dialogRef = this.dialog.open(DateTimePickerDialogComponent, {
      panelClass: 'kendo-dtp-dialog-panel',
      data: {
        initialDate: currentDateVal,
        initialTime: currentTimeVal,
        maxDate: this.currentDate,
        mode: 'datetime',
        title: this.isHindi() ? 'कटाई का दिनांक व समय' : 'Harvest Date & Time'
      }
    });

    dialogRef.afterClosed().subscribe((result: DateTimePickerResult | null) => {
      if (result) {
        this.recordForm.patchValue({
          date: result.date,
          cuttingTime: result.time
        });
        this.recordForm.get('date')?.markAsDirty();
        this.recordForm.get('date')?.markAsTouched();
        this.recordForm.get('cuttingTime')?.markAsDirty();
        this.recordForm.get('cuttingTime')?.markAsTouched();
        this.updateDateTimeDisplays();
      }
    });
  }

  openPaymentDatePicker(): void {
    const currentVal = this.recordForm.get('fullPaymentDate')?.value || new Date();
    const dialogRef = this.dialog.open(DateTimePickerDialogComponent, {
      panelClass: 'kendo-dtp-dialog-panel',
      data: {
        initialDate: currentVal,
        minDate: this.minPaymentDate(),
        mode: 'date',
        title: this.translationService.get('form.paymentDate')
      }
    });

    dialogRef.afterClosed().subscribe((result: DateTimePickerResult | null) => {
      if (result) {
        this.recordForm.patchValue({
          fullPaymentDate: result.date
        });
        this.recordForm.get('fullPaymentDate')?.markAsDirty();
        this.recordForm.get('fullPaymentDate')?.markAsTouched();
        this.updateDateTimeDisplays();
      }
    });
  }

  openLandMeasurementDialog(): void {
    const dialogRef = this.dialog.open(LandMeasurementComponent, {
      width: '96vw',
      maxWidth: '780px',
      height: '88vh',
      panelClass: 'land-measure-dialog-modal',
      data: { isDialog: true, initialAcres: this.recordForm.get('landInAcres')?.value }
    });

    dialogRef.afterClosed().subscribe(result => {
      if (result && result.acres > 0) {
        this.recordForm.patchValue({ landInAcres: result.acres });
        this.toastService.success(`Applied land measurement: ${result.acres} Acres (${result.bigha || ''} Bigha)`);
      }
    });
  }

  private getDefaultRate(): number {
    const rate = this.userPreferences.preferences().defaultRatePerAcre;
    return rate && rate > 0 ? rate : 2500;
  }

  getCurrentTimeString(): string {
    const now = new Date();
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');
    return `${hours}:${minutes}`;
  }

  getInitialDateTime(): Date {
    const now = new Date();
    (now as any).hasTime = true;
    (now as any).timeString = this.getCurrentTimeString();
    return now;
  }

  isHindi(): boolean {
    return this.translationService.getCurrentLanguage() === 'hi';
  }

  /**
   * Initialize Reactive Form with FormControls and Validators
   */
  private initializeForm(): void {
    const defaultRate = this.getDefaultRate();
    this.recordForm = this.fb.group({
      farmerName: ['', [Validators.required, Validators.minLength(2)]],
      contactNumber: ['', [Validators.required, Validators.pattern(/^\d{10}$/)]],
      date: [this.getInitialDateTime(), Validators.required],
      cuttingTime: [this.getCurrentTimeString(), Validators.required],
      landInAcres: [0, [Validators.required, Validators.min(0.01)]],
      ratePerAcre: [defaultRate, [Validators.required, Validators.min(1)]],
      paidOnSight: [0, [Validators.min(0)]],
      fullPaymentDate: [''],
      harvester: [''],
      seasonId: ['']
    });

    // Subscribe to value changes for automatic calculations & date displays
    this.recordForm.valueChanges.subscribe(() => {
      this.updateCalculations();
      this.updateDateTimeDisplays();
    });

    // Listen to contactNumber changes to detect if farmer record already exists
    this.recordForm.get('contactNumber')?.valueChanges.subscribe(val => {
      if (this.isEditMode() || this.isExistingFarmerLocked() || this.isCheckingFarmer) return;
      const clean = (val || '').toString().replace(/\D/g, '').slice(-10);
      if (clean.length === 10) {
        this.checkExistingFarmer(clean);
      }
    });

    // Initial calculation & display sync
    this.updateCalculations();
    this.updateDateTimeDisplays();
  }

  private cleanPhone(phone: string): string {
    return (phone || '').toString().replace(/\D/g, '').slice(-10);
  }

  /**
   * Check if farmer record exists for the entered phone number and prompt with popup
   */
  private checkExistingFarmer(phone10: string): void {
    if (this.isCheckingFarmer || this.isExistingFarmerLocked() || this.isEditMode()) return;

    const allRecords = this.recordsService.getAllRecords();
    const matchingRecords = allRecords.filter(r => 
      this.cleanPhone(r.contactNumber) === phone10 && r.farmerName
    );

    if (matchingRecords.length === 0) return;

    this.isCheckingFarmer = true;
    const existingName = matchingRecords[0].farmerName;
    const count = matchingRecords.length;
    const isHi = this.translationService.getCurrentLanguage() === 'hi';

    const title = isHi ? 'किसान रिकॉर्ड मौजूद है' : 'Existing Farmer Record';
    const message = isHi
      ? `इस नंबर (${phone10}) पर किसान "${existingName}" का रिकॉर्ड पहले से मौजूद है (${count} कटाई रिकॉर्ड)। क्या आप इसी किसान के लिए नई कटाई जोड़ना चाहते हैं?`
      : `A record for farmer "${existingName}" already exists for this number (${count} cutting record${count > 1 ? 's' : ''}). Do you want to add a new cutting record for this farmer?`;
    const confirmText = isHi ? 'हाँ, नई कटाई जोड़ें' : 'Yes, Add Cutting';
    const cancelText = isHi ? 'रद्द करें' : 'Cancel';

    this.dialogService.confirm(message, title, confirmText, cancelText, 'info').subscribe(confirmed => {
      this.isCheckingFarmer = false;
      if (confirmed) {
        this.isExistingFarmerLocked.set(true);
        this.recordForm.patchValue({
          farmerName: existingName,
          contactNumber: phone10
        });
        this.recordForm.get('farmerName')?.enable();
        this.recordForm.get('contactNumber')?.enable();
        this.toastService.success(
          isHi 
            ? `मौजूदा किसान "${existingName}" चुना गया। नई कटाई का विवरण भरें।`
            : `Existing farmer "${existingName}" selected. Fill in new cutting details.`
        );
      } else {
        this.recordForm.patchValue({ contactNumber: '' });
      }
    });
  }

  /**
   * Unlock farmer fields if user wants to change or enter fresh details
   */
  unlockFarmerFields(): void {
    this.recordForm.get('farmerName')?.enable();
    this.recordForm.get('contactNumber')?.enable();
    this.isExistingFarmerLocked.set(false);
  }

  ngOnInit(): void {
    // 1. Synchronously process route parameters and query params without delay
    this.route.params.subscribe(params => {
      const recordId = params['id'];
      if (recordId) {
        this.loadRecordForEdit(recordId);
      }
    });

    this.route.queryParams.subscribe(queryParams => {
      if (queryParams['fromReminderId']) {
        this.fromReminderId.set(queryParams['fromReminderId']);
      }

      if (queryParams['acres']) {
        const acresVal = parseFloat(queryParams['acres']);
        if (!isNaN(acresVal) && acresVal > 0) {
          this.recordForm.patchValue({ landInAcres: acresVal });
          this.toastService.success(`Applied measured area: ${acresVal} Acres`);
        }
      }

      if (queryParams['rate']) {
        const rateVal = parseFloat(queryParams['rate']);
        if (!isNaN(rateVal) && rateVal > 0) {
          this.recordForm.patchValue({ ratePerAcre: rateVal });
        }
      }

      if (queryParams['time']) {
        this.recordForm.patchValue({ cuttingTime: queryParams['time'] });
        this.tempSelectedTime.set(queryParams['time']);
      }

      if (queryParams['harvester'] && !this.isHarvesterLocked()) {
        this.recordForm.patchValue({ harvester: queryParams['harvester'] });
      }

      // Pre-fill farmer name & phone from Kisan Record page or query parameters
      const servicePrefill = this.recordsService.prefillFarmerData();
      const phoneParam = queryParams['prefillPhone'] || servicePrefill?.phone;
      const nameParam = queryParams['prefillName'] || servicePrefill?.name;

      if (phoneParam || nameParam) {
        const phone = (phoneParam || '').toString().replace(/\D/g, '').slice(-10);
        const name = (nameParam || '').toString().trim();

        // Lock existing farmer state immediately BEFORE patching form to prevent any popup
        this.isExistingFarmerLocked.set(true);
        this.isCheckingFarmer = false;

        this.recordForm.patchValue({
          farmerName: name,
          contactNumber: phone
        });

        // Ensure controls remain enabled for full text visibility while readonly attribute locks editing
        this.recordForm.get('farmerName')?.enable();
        this.recordForm.get('contactNumber')?.enable();

        // Clear service prefill data so future direct visits are clean
        this.recordsService.prefillFarmerData.set(null);
      }
    });

    // 2. Load default rate, harvesters, and seasons
    if (!this.isEditMode()) {
      this.recordForm.patchValue({ ratePerAcre: this.getDefaultRate() });
    }

    this.harvesterService.loadHarvesters().then(() => {
      if (this.isHarvesterLocked() && !this.isEditMode()) {
        this.recordForm.patchValue({ harvester: this.fleetService.assignedHarvester() });
      } else if (!this.recordForm.get('harvester')?.value) {
        const defaultHarvester = this.harvesterService.getDefaultHarvester();
        this.recordForm.patchValue({ harvester: defaultHarvester });
      }
    });

    this.seasonService.loadSeasons().then(() => {
      if (!this.isEditMode() && !this.recordForm.get('seasonId')?.value) {
        const defaultSeason = this.seasonService.getDefaultSeason();
        if (defaultSeason?.id) {
          this.recordForm.patchValue({ seasonId: defaultSeason.id });
        }
      }
    });
  }

  /**
   * Load record for editing - Uses patchValue() for clean data patching
   */
  private loadRecordForEdit(recordId: string): void {
    const record = this.recordsService.getRecordById(recordId);

    if (record) {
      // Permission check: Collaborator can only edit records they personally created
      if (!this.fleetService.canEditRecord(record)) {
        const isHi = this.translationService.getCurrentLanguage() === 'hi';
        this.toastService.show(
          isHi ? 'आप केवल अपने द्वारा दर्ज किए गए रिकॉर्ड को ही एडिट कर सकते हैं।' : 'You can only edit records added by yourself.',
          'error'
        );
        this.router.navigate(['/records']);
        return;
      }

      console.log('📝 Loading record for edit:', record);

      // Set edit mode
      this.isEditMode.set(true);
      this.editingRecordId.set(recordId);

      // Convert dates to Date objects for Material Datepicker
      const dateObj = this.convertToDateObject(record.date);
      const cuttingTime = record.cuttingTime || this.getCurrentTimeString();
      if (dateObj instanceof Date && !isNaN(dateObj.getTime())) {
        const [hStr, mStr] = cuttingTime.split(':');
        const h = parseInt(hStr, 10) || 0;
        const m = parseInt(mStr, 10) || 0;
        dateObj.setHours(h, m, 0, 0);
        (dateObj as any).hasTime = true;
        (dateObj as any).timeString = cuttingTime;
      }
      const paymentDateObj = record.fullPaymentDate ? this.convertToDateObject(record.fullPaymentDate) : null;

      console.log('🔄 Date conversions:', {
        originalDate: record.date,
        convertedDate: dateObj,
        originalPaymentDate: record.fullPaymentDate,
        convertedPaymentDate: paymentDateObj
      });

      console.log('📊 Numeric values:', {
        landInAcres: record.landInAcres,
        ratePerAcre: record.ratePerAcre,
        paidOnSight: record.paidOnSight,
        totalPayment: record.totalPayment
      });

      // ✨ Use patchValue() to elegantly populate the form
      this.recordForm.patchValue({
        farmerName: record.farmerName,
        contactNumber: record.contactNumber,
        date: dateObj,
        cuttingTime: cuttingTime,
        landInAcres: Number(record.landInAcres) || 0,
        ratePerAcre: Number(record.ratePerAcre) || 0,
        paidOnSight: Number(record.paidOnSight) || 0,
        fullPaymentDate: paymentDateObj || '',
        harvester: record.harvester || this.harvesterService.getDefaultHarvester(),
        seasonId: record.seasonId || ''
      });

      this.updateDateTimeDisplays();

      console.log('✅ Form patched with values:', this.recordForm.value);

      this.toastService.info(this.translationService.get('form.editRecord'));
    } else {
      this.toastService.error(this.translationService.get('messages.recordNotFound'));
      this.router.navigate(['/records']);
    }
  }

  /**
   * Convert string date to Date object for Material Datepicker
   */
  private convertToDateObject(dateString: string): Date | string {
    if (!dateString || dateString.trim() === '') return '';
    return parseDate(dateString) || '';
  }

  /**
   * Format date as DD/MM/YYYY string across the entire application
   */
  formatDateToDDMMYYYY(dateInput: Date | string | null | undefined): string {
    return formatDateToDDMMYYYY(dateInput);
  }

  /**
   * Convert date to ISO format (YYYY-MM-DD) fallback
   */
  private convertDateToISO(dateInput: Date | string): string {
    return this.formatDateToDDMMYYYY(dateInput);
  }


  /**
   * Update calculations based on form values
   * Automatically triggered by form valueChanges subscription
   */
  updateCalculations(): void {
    const landInAcres = this.recordForm.get('landInAcres')?.value || 0;
    const ratePerAcre = this.recordForm.get('ratePerAcre')?.value || 0;
    const paidOnSight = this.recordForm.get('paidOnSight')?.value || 0;

    const total = landInAcres * ratePerAcre;
    const pending = total - paidOnSight;

    this.totalPayment.set(total);
    this.pendingPayment.set(pending);
  }

  /**
   * Handle form submission - Validation is handled by Reactive Forms
   */
  async onFormSubmit(event: Event): Promise<void> {
    event.preventDefault();

    // ✨ Check form validity (Reactive Forms built-in validation)
    if (this.recordForm.invalid) {
      this.toastService.error(this.translationService.get('errors.fillAllFields'));
      this.recordForm.markAllAsTouched(); // Show validation errors
      return;
    }

    // Get form values using getRawValue to include disabled controls (farmerName, contactNumber)
    const formValue = this.recordForm.getRawValue();

    // Check if cash payment exceeds total
    if (formValue.paidOnSight > this.totalPayment()) {
      this.toastService.error(this.translationService.get('errors.cashExceedsTotal'));
      return;
    }

    // Permission enforcement: Collaborator can only save edits to their own records
    if (this.isEditMode()) {
      const recordId = this.editingRecordId();
      if (recordId) {
        const existing = this.recordsService.getRecordById(recordId);
        if (existing && !this.fleetService.canEditRecord(existing)) {
          const isHi = this.translationService.getCurrentLanguage() === 'hi';
          this.toastService.show(
            isHi ? 'आप केवल अपने द्वारा दर्ज किए गए रिकॉर्ड को ही संपादित कर सकते हैं।' : 'You can only edit records added by yourself.',
            'error'
          );
          this.router.navigate(['/records']);
          return;
        }
      }
    }

    // Show loading state
    this.isSubmitting.set(true);
    this.loaderService.show();

    const uid = this.auth.currentUser?.uid;
    if (!uid) throw new Error('Not authenticated');

    try {
      // Enforce assigned shared harvester for collaborators when adding new records,
      // and prevent collaborators from entering arbitrary/unlisted harvesters
      const rawHarvester = formValue.harvester ? String(formValue.harvester).trim() : '';
      let harvesterValue = rawHarvester;
      if (this.isHarvesterLocked() && !this.isEditMode()) {
        harvesterValue = this.fleetService.assignedHarvester().trim();
      } else if (this.fleetService.isCollaborator()) {
        const allowedList = this.harvesterService.harvesters();
        if (!harvesterValue || (allowedList.length > 0 && !allowedList.includes(harvesterValue))) {
          harvesterValue = this.harvesterService.getDefaultHarvester();
        }
      }
      if (harvesterValue && this.fleetService.isOwner()) {
        // Save new manually typed harvester to settings if not already present, only if owner
        this.harvesterService.addHarvester(harvesterValue);
      }
      const formattedRecordDate = this.formatDateToDDMMYYYY(formValue.date);
      const resolvedSeasonId = formValue.seasonId || this.seasonService.getSeasonForDate(formattedRecordDate)?.id || this.seasonService.getDefaultSeason()?.id || '';

      const recordData: Record<string, unknown> = {
        uid: uid,
        farmerName: formValue.farmerName,
        contactNumber: formValue.contactNumber,
        date: formattedRecordDate,
        cuttingTime: formValue.cuttingTime || this.getCurrentTimeString(),
        landInAcres: Number(formValue.landInAcres),
        ratePerAcre: Number(formValue.ratePerAcre),
        paidOnSight: Number(formValue.paidOnSight),
        fullPaymentDate: formValue.fullPaymentDate ? this.formatDateToDDMMYYYY(formValue.fullPaymentDate) : '',
        totalPayment: this.totalPayment(),
        pendingAmount: this.pendingPayment(),
        ...(harvesterValue ? { harvester: harvesterValue } : {}),
        ...(resolvedSeasonId ? { seasonId: resolvedSeasonId } : {})
      };
      if (this.isEditMode()) {
        recordData['markedAsPaid'] = false;
      }

      if (this.isEditMode() && this.editingRecordId()) {
        // Update existing record
        console.log('📤 Updating record with data:', recordData);

        await this.recordsService.updateRecord(this.editingRecordId()!, recordData as any);
        this.toastService.success(this.translationService.get('messages.recordUpdated'));

        // Navigate back to records page
        this.router.navigate(['/records'], { queryParams: { farmer: formValue.contactNumber || formValue.farmerName } });
      } else {
        // Create new record
        console.log('📤 Saving new record with data:', recordData);

        const createdRes = await this.recordsService.addRecord(recordData as any);
        const newRecordId = (createdRes as any)?.id || '';

        // If converted from reminder booking, mark reminder completed
        const remId = this.fromReminderId();
        if (remId) {
          try {
            await this.remindersService.markAsCompleted(remId, newRecordId);
          } catch (remErr) {
            console.warn('Could not mark reminder as completed:', remErr);
          }
          this.fromReminderId.set(null);
        }

        this.toastService.success(this.translationService.get('messages.recordSaved'));

        const wasExisting = this.isExistingFarmerLocked();
        const farmerTarget = formValue.contactNumber || formValue.farmerName;
        // Reset form
        this.resetForm();

        // If this cutting was added for an existing farmer, redirect straight to their kisan detail view
        if (wasExisting) {
          this.router.navigate(['/records'], { queryParams: { farmer: farmerTarget } });
        }
      }
    } catch (error) {
      console.error('Error saving/updating record:', error);
      const errorMessage = this.isEditMode() 
        ? this.translationService.get('messages.updateError')
        : this.translationService.get('messages.saveError');
      this.toastService.error(errorMessage);
    } finally {
      this.isSubmitting.set(false);
      this.loaderService.hide();
    }
  }

  /**
   * Reset form to initial state - Uses FormGroup.reset()
   */
  resetForm(): void {
    this.recordForm.get('farmerName')?.enable();
    this.recordForm.get('contactNumber')?.enable();
    this.isExistingFarmerLocked.set(false);
    this.recordForm.reset({
      farmerName: '',
      contactNumber: '',
      date: this.getInitialDateTime(),
      cuttingTime: this.getCurrentTimeString(),
      landInAcres: 0,
      ratePerAcre: this.getDefaultRate(),
      paidOnSight: 0,
      fullPaymentDate: '',
      harvester: this.isHarvesterLocked() ? this.fleetService.assignedHarvester() : this.harvesterService.getDefaultHarvester(),
      seasonId: this.seasonService.getDefaultSeason()?.id || ''
    });
    this.isEditMode.set(false);
    this.editingRecordId.set(null);
    this.updateCalculations();
  }

  /**
   * Cancel edit mode and navigate back
   */
  cancelEdit(): void {
    this.router.navigate(['/records']);
  }
}
