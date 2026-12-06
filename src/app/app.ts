import { Component, signal, computed, ViewEncapsulation, OnInit, NgZone } from '@angular/core';
import { Router, RouterOutlet, NavigationEnd } from '@angular/router';
import { MatIconModule } from '@angular/material/icon';
import { filter } from 'rxjs/operators';
import { ToastComponent } from './shared/components/toast/toast.component';
import { LoaderComponent } from './shared/components/loader/loader.component';
import { HeaderComponent } from './shared/components/header/header.component';
import { BottomNavigationComponent } from './shared/components/bottom-navigation/bottom-navigation.component';
import { RecordsService } from './core/services/records.service';
import { NotificationService } from './core/services/notification.service';
import { TranslationService } from './shared/services/translation.service';
import { LanguageService } from './shared/services/language.service';
import { ThemeService } from './shared/services/theme.service';
import { FleetService } from './core/services/fleet.service';
import { RemindersService } from './core/services/reminders.service';
import { UserService } from './services/user/user-service';
import { AuthService } from './services/auth/auth-service';
import { ToastService } from './shared/services/toast.service';
import { Auth } from '@angular/fire/auth';
import { observeAuthState } from './core/utils/firebase-auth.utils';

interface NavItem {
  label: string;
  icon: string;
  route: string;
}

@Component({
  selector: 'app-root',
  imports: [
    RouterOutlet,
    MatIconModule,
    ToastComponent,
    LoaderComponent,
    HeaderComponent,
    BottomNavigationComponent
  ],
  templateUrl: './app.html',
  styleUrl: './app.scss',
  encapsulation: ViewEncapsulation.None
})
export class App implements OnInit {
  protected activeRoute = signal('/dashboard');
  protected isRespondingCollabInvite = signal(false);

  // Navigation items - arranged: Home, Records, Center Add (+), Reminders, Settings
  // Display will use translations via getNavLabel()
  protected readonly navItems: NavItem[] = [
    { label: 'Dashboard', icon: 'home', route: '/dashboard' },
    { label: 'Records', icon: 'receipt_long', route: '/records' },
    { label: 'Add New', icon: 'add_circle', route: '/add-new' },
    { label: 'Reminders', icon: 'alarm', route: '/reminders' },
    { label: 'Settings', icon: 'settings', route: '/settings' }
  ];

  constructor(
    private auth: Auth,
    private router: Router,
    public recordsService: RecordsService,
    public fleetService: FleetService,
    private remindersService: RemindersService,
    private userService: UserService,
    private authService: AuthService,
    private toastService: ToastService,
    private notificationService: NotificationService,
    public translationService: TranslationService,
    private languageService: LanguageService,
    public themeService: ThemeService,
    private ngZone: NgZone
  ) {
    this.router.events
      .pipe(filter(event => event instanceof NavigationEnd))
      .subscribe((event: any) => {
        this.activeRoute.set(event.url);
        if (!event.url.includes('/records')) {
          this.recordsService.isKisanDetailPageOpen.set(false);
        }
      });
  }

  ngOnInit(): void {
    observeAuthState(this.auth).subscribe((user) => {
      // Run inside Angular zone for proper change detection on Safari/iOS
      this.ngZone.run(() => {
        if (user) {
          const fallbackPhone = user.uid?.startsWith('phone_')
            ? user.uid.replace('phone_', '')
            : (user.phoneNumber || (user.email?.includes('@harvester.app') ? user.email.split('@')[0] : undefined));

          this.userService.loadUserProfile(user.uid, fallbackPhone || undefined)
            .catch(() => null)
            .then(() => this.fleetService.loadFleetContext())
            .then(() => Promise.all([
              this.recordsService.loadRecords(),
              this.remindersService.loadReminders(true)
            ]))
            .then(() => {
              this.notificationService.checkAllDailyReminders();
            })
            .catch(() => {});

          const currentUrl = this.router.url || '';
          if (currentUrl === '' || currentUrl === '/' || currentUrl.startsWith('/auth')) {
            this.router.navigate(['/dashboard']);
          }
        } else {
          this.authService.clearSensitiveSessionData();
          this.fleetService.resetFleetState();
          this.userService.clearProfile();
          this.recordsService.clearAllRecords();
          this.remindersService.clearReminders();
          if (!this.router.url?.startsWith('/auth')) {
            this.router.navigate(['/auth']);
          }
        }
      });
    });
  }

  /** Collaborator accepts team collaboration invitation */
  async onAcceptCollaborationInvite(): Promise<void> {
    if (this.isRespondingCollabInvite()) return;
    this.isRespondingCollabInvite.set(true);
    try {
      await this.fleetService.acceptCollaborationInvite();
      await Promise.all([
        this.recordsService.loadRecords(),
        this.remindersService.loadReminders(true)
      ]);
      const msg = this.translationService.getCurrentLanguage() === 'hi'
        ? 'टीम सहयोग स्वीकार हो गया! अब आप टीम के साथ काम कर सकते हैं।'
        : 'Team collaboration accepted! You are now connected to the team.';
      this.toastService.success(msg);
    } finally {
      this.isRespondingCollabInvite.set(false);
    }
  }

  /** Collaborator declines team collaboration invitation */
  async onDeclineCollaborationInvite(): Promise<void> {
    if (this.isRespondingCollabInvite()) return;
    this.isRespondingCollabInvite.set(true);
    try {
      await this.fleetService.declineCollaborationInvite();
      const msg = this.translationService.getCurrentLanguage() === 'hi'
        ? 'टीम सहयोग अनुरोध अस्वीकार कर दिया गया।'
        : 'Team collaboration request declined.';
      this.toastService.info(msg);
    } finally {
      this.isRespondingCollabInvite.set(false);
    }
  }

  onNavChange(route: string): void {
    this.router.navigate([route]);
  }


  toggleTheme(): void {
    this.themeService.toggleTheme();
  }

  /**
   * Toggle language between Hindi and English
   */
  toggleLanguage(): void {
    const currentLang = this.languageService.getCurrentLanguage();
    const newLang = currentLang === 'hi' ? 'en' : 'hi';
    this.languageService.setLanguage(newLang);
  }

  /**
   * Get current language code
   */
  getCurrentLanguage(): string {
    return this.languageService.getCurrentLanguage();
  }

  /**
   * Get translated navigation label
   * Maps English label to translation key
   */
  getNavLabel(label: string): string {
    const labelMap: Record<string, string> = {
      'Dashboard': 'nav.home',
      'Home': 'nav.home',
      'Add New': 'nav.addNew',
      'Records': 'nav.records',
      'Reminders': 'nav.reminders',
      'Settings': 'nav.settings',
      'Profile': 'nav.profile',
      'More': 'nav.more'
    };
    const key = labelMap[label] || label;
    return this.translationService.get(key);
  }

  showNavigation = computed(() => {
    const route = this.activeRoute();
    return !route.includes('auth');
  });

  /**
   * Get nav items with translated labels (reactive to language changes)
   */
  navItemsWithTranslations = computed(() => {
    this.translationService.t();
    return this.navItems.map(item => ({
      ...item,
      label: this.getNavLabel(item.label)
    }));
  });
}
