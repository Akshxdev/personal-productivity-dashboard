/**
 * The browser's own Notification API, wrapped so the rest of the page never has
 * to touch a global. Nothing here decides whether an alert is worth raising;
 * that is the pure rule in `alerts/schedule.ts`. This
 * file only reads permission, asks when a person presses a button, raises the
 * notification and makes the tone.
 *
 * The permission vocabulary lives here because this is the only file that reads
 * the browser for it.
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
export function showNotification(title: string, body: string): Notification | null {
  if (!hasWindow() || typeof Notification === 'undefined') return null;
  let notification: Notification;
  try {
    notification = new Notification(title, { body, tag: 'ppd-alert', silent: true });
  } catch {
    // Some browsers refuse construction (for example in a restricted frame);
    // the inline alert still stands.
    return null;
  }
  window.setTimeout(() => {
    try {
      notification.close();
    } catch {
      // Already closed or never shown; nothing to do.
    }
  }, 10_000);
  return notification;
}

interface AudioWindow extends Window {
  webkitAudioContext?: typeof AudioContext;
}

/**
 * One soft chime, made with the Web Audio API: no audio file, no dependency and
 * no binary. Off unless the person switches it on. Schedules the tones once the
 * AudioContext is running so suspended contexts never drop a chime silently. A
 * browser that refuses to start audio simply stays silent; it never throws.
 */
function scheduleBellNotes(context: AudioContext): void {
  const notes = [
    { freq: 528, offset: 0, length: 0.42 },
    { freq: 660, offset: 0.14, length: 0.5 },
  ];
  const base = context.currentTime;
  let lastOsc: OscillatorNode | null = null;

  for (const note of notes) {
    const start = base + note.offset;
    const osc = context.createOscillator();
    const gain = context.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(note.freq, start);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(0.16, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + note.length);
    osc.connect(gain);
    gain.connect(context.destination);
    osc.start(start);
    osc.stop(start + note.length + 0.02);
    lastOsc = osc;
  }

  if (lastOsc) {
    lastOsc.onended = () => {
      void context.close().catch(() => undefined);
    };
  }
}

export function playChime(): boolean {
  if (!hasWindow()) return false;
  const scope = window as AudioWindow;
  const AudioCtor = typeof AudioContext !== 'undefined' ? AudioContext : scope.webkitAudioContext;
  if (typeof AudioCtor !== 'function') return false;

  try {
    const context = new AudioCtor();
    if (context.state === 'suspended') {
      void context
        .resume()
        .then(() => {
          scheduleBellNotes(context);
        })
        .catch(() => {
          void context.close().catch(() => undefined);
        });
    } else {
      scheduleBellNotes(context);
    }
    return true;
  } catch {
    return false;
  }
}
