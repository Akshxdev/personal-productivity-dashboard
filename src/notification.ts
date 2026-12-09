/**
 * The browser's own Notification API, wrapped so the rest of the page never has
 * to touch a global. Nothing here decides whether an alert is worth raising;
 * that is the pure rule in `alerts.ts` (v1) and `alerts/schedule.ts` (v2). This
 * file only reads permission, asks when a person presses a button, raises the
 * notification and makes the tone.
 *
 * The permission vocabulary lives here because this is the only file that reads
 * the browser for it; both alert engines speak it.
 *
 * Local only: no push service, no registration, no remote anything.
 */

export type PermissionState = 'granted' | 'denied' | 'default' | 'unsupported';

function hasWindow(): boolean {
  return typeof window !== 'undefined';
}

/** The permission as it is now. `unsupported` covers file:// and old engines. */
export function readPermission(): PermissionState {
  if (!hasWindow() || typeof Notification === 'undefined') return 'unsupported';
  try {
    const value = Notification.permission;
    if (value === 'granted' || value === 'denied') return value;
    return 'default';
  } catch {
    return 'unsupported';
  }
}

/**
 * Ask for permission. Only ever called from a click: the page must never block
 * on the prompt, and must work exactly the same if the answer is no.
 */
export function askPermission(): Promise<PermissionState> {
  if (!hasWindow() || typeof Notification === 'undefined') {
    return Promise.resolve('unsupported');
  }
  try {
    return Notification.requestPermission()
      .then((value) => (value === 'granted' ? 'granted' : value === 'denied' ? 'denied' : 'default'))
      .catch(() => readPermission());
  } catch {
    return Promise.resolve(readPermission());
  }
}

/**
 * Raise one local notification. The tone is ours, so the system sound stays
 * off; the tagged, silent notification replaces its predecessor rather than
 * stacking a queue of banners. A throw is swallowed: the inline alert stands.
 */
export function showNotification(title: string, body: string): void {
  if (!hasWindow() || typeof Notification === 'undefined') return;
  const notification = new Notification(title, { body, tag: 'ppd-alert', silent: true });
  window.setTimeout(() => {
    try {
      notification.close();
    } catch {
      // Already closed or never shown; nothing to do.
    }
  }, 10_000);
}

interface AudioWindow extends Window {
  webkitAudioContext?: typeof AudioContext;
}

/**
 * One soft tone, made with the Web Audio API: no audio file, no dependency and
 * no binary. Off unless the person switches it on. A browser that refuses to
 * start audio simply stays silent; it never throws into the page.
 */
export function playChime(): boolean {
  if (!hasWindow()) return false;
  const scope = window as AudioWindow;
  const AudioCtor = typeof AudioContext !== 'undefined' ? AudioContext : scope.webkitAudioContext;
  if (typeof AudioCtor !== 'function') return false;

  try {
    const context = new AudioCtor();
    const now = context.currentTime;
    const oscillator = context.createOscillator();
    const gain = context.createGain();

    // A short, low sine with a soft attack and a faded tail: a bell, not a beep.
    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(528, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.07, now + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.55);

    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start(now);
    oscillator.stop(now + 0.6);
    oscillator.onended = () => {
      void context.close().catch(() => undefined);
    };

    if (context.state === 'suspended') void context.resume().catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}
