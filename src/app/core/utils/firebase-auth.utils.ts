import { Auth, onAuthStateChanged, type User } from 'firebase/auth';
import { Observable } from 'rxjs';

/**
 * Observes Firebase Auth state directly via the Firebase JS SDK without
 * AngularFire's zone-wrapping proxy, preventing injection-context warnings
 * in zoneless Angular applications and avoiding WKWebView stalls.
 */
export function observeAuthState(auth: Auth): Observable<User | null> {
  return new Observable<User | null>((subscriber) => {
    const unsubscribe = onAuthStateChanged(
      auth,
      (user) => subscriber.next(user),
      (error) => subscriber.error(error),
      () => subscriber.complete()
    );
    return () => unsubscribe();
  });
}
