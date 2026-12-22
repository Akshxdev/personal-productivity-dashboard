import type { ReactNode } from 'react';
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '@ui-sdk/react/dialog';
import './LegalDialog.css';

/**
 * Plain-English launch copy: terms, local-first privacy, copyright and
 * open-source credits, and third-party radio stream attribution. Kept as data
 * so the dashboard surfaces and the future `/legal` page can share one source
 * of truth.
 */
export interface LegalSection {
  readonly id: string;
  readonly title: string;
  readonly content: ReactNode;
}

export const LEGAL_SECTIONS: readonly LegalSection[] = [
  {
    id: 'terms',
    title: 'Terms of Use',
    content: (
      <>
        <p>
          PPBoard is a local productivity tool provided &ldquo;as is&rdquo; and
          &ldquo;as available&rdquo;, without warranty of any kind, express or
          implied. To the fullest extent permitted by law, PPBoard and its
          contributors are not liable for any lost or corrupted data, missed
          reminders, or other damages arising from your use of the tool,
          including browser profile resets, low-disk eviction, private-mode
          eviction, or corrupted backups.
        </p>
        <p>
          You remain responsible for your schedule data and for keeping your own{' '}
          <code>.zip</code> exports or backups. Clearing this browser, changing
          devices, or losing the local browser profile can remove the data stored
          here.
        </p>
        <p>
          Optional AI Agent / WebMCP tools run only inside an open dashboard tab
          and only when you turn access on. They are not a hosted service; any
          third-party AI app or agent you connect follows its own terms and
          privacy policy, and you are responsible for the instructions you give
          it.
        </p>
      </>
    ),
  },
  {
    id: 'privacy',
    title: 'Local-First Privacy Policy',
    content: (
      <>
        <p>
          Zero accounts. Zero telemetry or analytics. Zero tracking scripts. Zero
          cookies. Zero remote fonts. All events, blocks, habits, ideas, and notes
          stay locally in your browser&rsquo;s IndexedDB and in-browser SQLite
          WASM worker by default. Exports are created only when you ask for them
          and are saved only where you choose.
        </p>
        <p>
          <strong>Optional accountless E2EE Sync &amp; encrypted backup.</strong>{' '}
          Sync is off by default and makes zero network requests until you turn it
          on at <code>/sync</code>. When enabled, your browser encrypts event
          chunks client-side (AES-256-GCM with keys derived locally via HKDF) and
          stores only opaque ciphertext in an accountless mailbox on Cloudflare
          Durable Objects (or your self-hosted relay via{' '}
          <code>VITE_SYNC_RELAY_URL</code>). The relay never sees your encryption
          key or plaintext events, though like any network endpoint it still sees
          standard transient metadata such as IP address, chunk sizes, and sync
          timing.
        </p>
        <p>
          <strong>Cloudflare Pages edge delivery.</strong> The static files for
          PPBoard are served by Cloudflare Pages. Cloudflare may process standard
          transient network metadata such as your IP address and user-agent to
          deliver the files, under Cloudflare&rsquo;s privacy policy. PPBoard never
          receives, logs, or stores that data, and there is no account or
          analytics on top of it.
        </p>
        <p>
          Optional WebMCP integration activates only when you opt in and connects
          solely to a local relay on your device (<code>127.0.0.1</code>) while a
          dashboard tab is open. It does not send data to a remote service.
        </p>
        <p>
          Built-in Focus Synth soundscapes are generated on-device with the Web
          Audio API and make zero network requests. Choosing Nightride FM and
          pressing Play requests that public stream directly from Nightride FM (
          <code>preload=&quot;none&quot;</code>). Unless you turn on Sync, your
          events, blocks, habits, notes and ideas are never sent anywhere.
        </p>
      </>
    ),
  },
  {
    id: 'copyright',
    title: 'Copyright & Open-Source Attribution',
    content: (
      <>
        <p>
          &copy; 2026 PPBoard. Released under the MIT License; see the{' '}
          <code>LICENSE</code> file.
        </p>
        <ul>
          <li>
            <code>React</code> — MIT License
          </li>
          <li>
            <code>@ui-sdk/core</code> &amp; <code>@ui-sdk/react</code> —
            Apache-2.0 License
          </li>
          <li>
            <code>sql.js</code> — MIT License
          </li>
          <li>
            <code>animejs</code> — MIT License
          </li>
          <li>
            <code>@gsap/react</code> — MIT License
          </li>
          <li>
            <code>GSAP</code> — Standard No-Charge License by Webflow (static
            site use with no competing visual animation builder)
          </li>
          <li>
            <code>@w3c/webmcp-polyfill</code> — Apache-2.0 License
          </li>
          <li>
            <code>@mcp-b/webmcp-local-relay</code> — MIT License
          </li>
          <li>
            <code>Vite</code> — MIT License
          </li>
        </ul>
        <p>
          These open-source components remain the property of their respective
          authors and are used under their published licenses.
        </p>
      </>
    ),
  },
  {
    id: 'streams',
    title: 'Third-Party Radio Stream Notice',
    content: (
      <>
        <p>
          Built-in Focus Soundscapes are synthesized procedurally on-device via
          the Web Audio API. They use no audio files, make zero external
          requests, and carry no copyright restrictions.
        </p>
        <p>
          Optional live radio streams come from{' '}
          <a
            href="https://nightride.fm/"
            target="_blank"
            rel="noopener noreferrer"
          >
            Nightride FM
          </a>{' '}
          (contact{' '}
          <a href="mailto:info@nightride.fm">info@nightride.fm</a>). Nightride FM
          streams never load until you switch to Nightride FM and press Play (
          <code>preload=&quot;none&quot;</code>). Individual music tracks belong
          to their respective artists and platform operators and are intended
          for personal, non-commercial listening unless otherwise licensed.
        </p>
      </>
    ),
  },
];

export interface LegalDialogProps {
  /** Visible trigger text. Defaults to the footer label used by both surfaces. */
  readonly triggerLabel?: string;
  /** Extra class for the trigger button, e.g. a quieter footer treatment. */
  readonly triggerClassName?: string;
  /** Render the dialog open on first paint. Useful for static tests. */
  readonly defaultOpen?: boolean;
}

export function LegalDialog({
  triggerLabel = 'Terms, Privacy & Attribution',
  triggerClassName,
  defaultOpen = false,
}: LegalDialogProps = {}) {
  const triggerClasses = triggerClassName
    ? `legal-trigger ${triggerClassName}`
    : 'legal-trigger';
  return (
    <Dialog defaultOpen={defaultOpen}>
      <DialogTrigger className={triggerClasses}>{triggerLabel}</DialogTrigger>
      <DialogBackdrop className="legal-dialog-backdrop" />
      <DialogContent className="legal-dialog">
        <div className="legal-dialog-head">
          <DialogTitle className="legal-dialog-title">
            Terms, Privacy &amp; Attribution
          </DialogTitle>
          <DialogClose className="legal-dialog-close" aria-label="Close">
            &times;
          </DialogClose>
        </div>
        <DialogDescription className="legal-dialog-desc">
          The plain-language terms, local-first privacy promise, open-source
          credits, and radio stream notice for PPBoard.
        </DialogDescription>
        <div className="legal-dialog-body">
          {LEGAL_SECTIONS.map((section) => (
            <section
              key={section.id}
              className="legal-section"
              aria-labelledby={`legal-section-${section.id}`}
            >
              <h3
                className="legal-section-title"
                id={`legal-section-${section.id}`}
              >
                {section.title}
              </h3>
              {section.content}
            </section>
          ))}
        </div>
        <div className="legal-dialog-actions">
          <DialogClose className="legal-dialog-done">Close</DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}
