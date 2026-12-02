import { Routes } from '@angular/router';
import { authGuard } from './core/guards/auth.guard';
import { guestGuard } from './core/guards/guest.guard';

/**
 * Resilient lazy-loading wrapper.
 * If a module chunk fails to load (due to deployment/build chunk hash mismatch or temporary network drop),
 * it retries once, and if still failing, safely triggers a page reload to fetch the latest application bundle.
 */
function safeLazy<T>(loader: () => Promise<T>): () => Promise<T> {
  return () =>
    loader().catch(async (error) => {
      const msg = error?.message || String(error || '');
      if (/Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk/i.test(msg)) {
        await new Promise((resolve) => setTimeout(resolve, 350));
        return loader().catch(() => {
          const key = 'chunk_reload_ts';
          const last = sessionStorage.getItem(key);
          const now = Date.now();
          if (!last || now - parseInt(last, 10) > 8000) {
            sessionStorage.setItem(key, String(now));
            window.location.reload();
          }
          throw error;
        });
      }
      throw error;
    });
}

export const routes: Routes = [

  // -----------------------------
  // AUTH (only when not logged in; redirect to dashboard if already logged in)
  // -----------------------------
  {
    path: 'auth',
    loadComponent: safeLazy(() =>
      import('./features/auth/auth-page.component')
        .then(m => m.AuthPageComponent)),
    canActivate: [guestGuard]
  },
  {
    path: 'whatsapp-login',
    loadComponent: safeLazy(() =>
      import('./features/auth/whatsapp-login.component')
        .then(m => m.WhatsappLoginComponent)),
    canActivate: [guestGuard]
  },

  // -----------------------------
  // PROTECTED ROUTES (Lazy-Loaded for Minimal Initial Bundle Size)
  // -----------------------------
  {
    path: 'dashboard',
    loadComponent: safeLazy(() =>
      import('./features/dashboard/dashboard.component')
        .then(m => m.DashboardComponent)),
    canActivate: [authGuard]
  },
  {
    path: 'records',
    loadComponent: safeLazy(() =>
      import('./features/records/records.component')
        .then(m => m.RecordsComponent)),
    canActivate: [authGuard]
  },
  {
    path: 'reminders',
    loadComponent: safeLazy(() =>
      import('./features/reminders/reminders.component')
        .then(m => m.RemindersComponent)),
    canActivate: [authGuard]
  },
  {
    path: 'add-new',
    loadComponent: safeLazy(() =>
      import('./features/add-new/add-new.component')
        .then(m => m.AddNewComponent)),
    canActivate: [authGuard]
  },
  {
    path: 'add-new/:id',
    loadComponent: safeLazy(() =>
      import('./features/add-new/add-new.component')
        .then(m => m.AddNewComponent)),
    canActivate: [authGuard]
  },
  {
    path: 'settings',
    loadComponent: safeLazy(() =>
      import('./features/settings/settings.component')
        .then(m => m.SettingsComponent)),
    canActivate: [authGuard]
  },
  {
    path: 'notifications',
    loadComponent: safeLazy(() =>
      import('./features/notifications/notifications.component')
        .then(m => m.NotificationsComponent)),
    canActivate: [authGuard]
  },
  {
    path: 'profile',
    loadComponent: safeLazy(() =>
      import('./features/profile/profile.component')
        .then(m => m.ProfileComponent)),
    canActivate: [authGuard]
  },
  {
    path: 'more',
    redirectTo: 'settings',
    pathMatch: 'full'
  },
  {
    path: 'measure',
    loadComponent: safeLazy(() =>
      import('./features/land-measurement/land-measurement.component')
        .then(m => m.LandMeasurementComponent)),
    canActivate: [authGuard]
  },
  {
    path: 'reports',
    loadComponent: safeLazy(() =>
      import('./features/reports/reports.component')
        .then(m => m.ReportsComponent)),
    canActivate: [authGuard]
  },
  {
    path: 'graph-reports',
    redirectTo: 'reports',
    pathMatch: 'full'
  },
  {
    path: 'season-reports',
    loadComponent: safeLazy(() =>
      import('./features/season-reports/season-reports.component')
        .then(m => m.SeasonReportsComponent)),
    canActivate: [authGuard]
  },

  // -----------------------------
  // DEFAULT & FALLBACK
  // -----------------------------
  {
    path: '',
    redirectTo: 'dashboard',
    pathMatch: 'full'
  },
  {
    path: '**',
    redirectTo: 'dashboard'
  }
];

