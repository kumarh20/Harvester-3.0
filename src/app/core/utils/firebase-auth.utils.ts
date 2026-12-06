import { Auth, onAuthStateChanged, type User } from 'firebase/auth';
import { Observable } from 'rxjs';

/**
 * Awaits Firebase Auth initial hydration of persisted JWT & Refresh Token
 * from IndexedDB / browser localStorage before returning currentUser.
 */
export async function waitForAuthReady(auth: Auth, timeoutMs = 6000): Promise<User | null> {
  try {
    if (typeof auth.authStateReady === 'function') {
      await Promise.race([
        auth.authStateReady(),
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))
      ]);
      return auth.currentUser;
    }
  } catch {
    // Fallback to onAuthStateChanged below
  }

  return new Promise<User | null>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        unsub();
        resolve(auth.currentUser);
      }
    }, timeoutMs);

    const unsub = onAuthStateChanged(
      auth,
      (user) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          unsub();
          resolve(user);
        }
      },
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          unsub();
          resolve(auth.currentUser);
        }
      }
    );
  });
}

/**
 * Observes Firebase Auth state directly via the Firebase JS SDK after ensuring
 * initial persisted session hydration has completed.
 */
export function observeAuthState(auth: Auth): Observable<User | null> {
  return new Observable<User | null>((subscriber) => {
    let active = true;
    let unsubscribe: (() => void) | null = null;

    const startListening = () => {
      if (!active) return;
      unsubscribe = onAuthStateChanged(
        auth,
        (user) => subscriber.next(user),
        (error) => subscriber.error(error),
        () => subscriber.complete()
      );
    };

    if (typeof auth.authStateReady === 'function') {
      auth.authStateReady()
        .catch(() => {})
        .finally(() => startListening());
    } else {
      startListening();
    }

    return () => {
      active = false;
      if (unsubscribe) unsubscribe();
    };
  });
}
