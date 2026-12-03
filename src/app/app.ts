import { Component, signal, computed, ViewEncapsulation, OnInit, NgZone } from '@angular/core';
import { Router, RouterOutlet, NavigationEnd } from '@angular/router';
import { CommonModule } from '@angular/common';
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
import { Auth } from '@angular/fire/auth';
import { IdleService } from './core/services/idle-service';
import { observeAuthState } from './core/utils/firebase-auth.utils';

interface NavItem {
  label: string;
  icon: string;
  route: string;
}

@Component({
  selector: 'app-root',
  imports: [
    CommonModule,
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
  protected currentTab = signal('dashboard');
  protected isDarkTheme = signal(false);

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
    private notificationService: NotificationService,
    public translationService: TranslationService,
    private languageService: LanguageService,
    public themeService: ThemeService,
    private idleService: IdleService,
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

    // Always land on Dashboard
    if (this.router.url === '/' || this.router.url === '') {
      this.router.navigate(['/dashboard']);
    }
  }

  ngOnInit(): void {
    observeAuthState(this.auth).subscribe((user) => {
      // Run inside Angular zone for proper change detection on Safari/iOS
      this.ngZone.run(() => {
        if (user) {
          // ✅ Firebase ke paas valid session hai
          this.idleService.startWatching();
          // First hydrate fleet context & start real-time sync for collaborator/owner
          this.fleetService.loadFleetContext().then(() => {
            // Evaluate settlement dates and cutting reminders due today and trigger system notifications
            return this.recordsService.loadRecords();
          }).then(() => {
            this.notificationService.checkAllDailyReminders();
          }).catch(() => {});
          this.router.navigate(['/dashboard']);
        } else {
          // ❌ User login nahi hai
          this.router.navigate(['/auth']);
        }
      });
    });
  }

  /** Handle collaborator acknowledging fleet addition pop-up */
  async onAcknowledgeCollaboratorJoin(): Promise<void> {
    await this.fleetService.acknowledgeCollaboratorJoin();
    // Refresh records to load full owner cutting entries immediately
    await this.recordsService.loadRecords();
  }

  onNavChange(route: string): void {
    this.router.navigate([route]);
  }


  switchTab(tabName: string): void {
    this.currentTab.set(tabName);
    let route = '/';

    switch(tabName) {
      case 'add-new':
      case 'entry':
        route = '/add-new';
        break;
      case 'records':
        route = '/records';
        break;
      case 'reminders':
        route = '/reminders';
        break;
      case 'dashboard':
      case 'summary':
        route = '/dashboard';
        break;
      case 'settings':
        route = '/settings';
        break;
      case 'profile':
        route = '/profile';
        break;
      case 'more':
        route = '/settings';
        break;
    }

    this.router.navigate([route]);
  }

  toggleTheme(): void {
    this.themeService.toggleTheme();
  }

  /**
   * Get total balance from all records
   */
  getTotalBalance(): string {
    const records = this.recordsService.getAllRecords();
    const total = records.reduce((sum, record) => {
      return sum + (record.totalPayment || 0);
    }, 0);

    const currentLang = this.languageService.getCurrentLanguage();
    const locale = currentLang === 'hi' ? 'hi-IN' : 'en-IN';
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: 'INR',
      maximumFractionDigits: 0
    }).format(total);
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
    return !(route.includes('auth') || route.includes('whatsapp-login'));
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

  getNavItemsWithTranslations() {
    return this.navItemsWithTranslations();
  }
}
