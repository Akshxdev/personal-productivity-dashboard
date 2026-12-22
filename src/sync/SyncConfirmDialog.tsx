import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '@ui-sdk/react/alert-dialog';
import { AlertIcon } from './SyncIcons';

export interface SyncConfirmDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly description: string;
  readonly consequences: readonly string[];
  readonly confirmLabel: string;
  readonly busyLabel: string;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onConfirm: () => void;
}

/**
 * Reusable Cancel-first confirmation dialog for destructive or high-consequence
 * sync actions (`Remove device`, `Rotate Sync Key`).
 *
 * Initial focus lands on `Cancel` so a stray Enter never confirms a dangerous
 * action; Escape closes cleanly when idle.
 */
export function SyncConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  consequences,
  confirmLabel,
  busyLabel,
  busy,
  error,
  onConfirm,
}: SyncConfirmDialogProps) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
      dismissible={!busy}
    >
      <AlertDialogBackdrop className="sync-dialog-backdrop" />
      <AlertDialogContent
        className="sync-dialog"
        initialFocus="[data-sync-confirm-cancel]"
        aria-busy={busy || undefined}
      >
        <div className="sync-dialog-head">
          <AlertIcon className="sync-warn-icon" />
          <AlertDialogTitle className="sync-dialog-title">{title}</AlertDialogTitle>
        </div>
        <AlertDialogDescription className="sync-dialog-desc">
          {description}
        </AlertDialogDescription>
        {consequences.length > 0 ? (
          <ul className="sync-dialog-list">
            {consequences.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        ) : null}
        {error ? (
          <p className="sync-error-line" role="alert">
            {error}
          </p>
        ) : null}
        <div className="sync-actions sync-dialog-actions">
          <AlertDialogClose
            className="sync-btn motion-press"
            data-sync-confirm-cancel="true"
            aria-disabled={busy || undefined}
            onClick={(event) => {
              if (busy) event.preventDefault();
            }}
          >
            Cancel
          </AlertDialogClose>
          <button
            type="button"
            className="sync-btn sync-btn-danger motion-press"
            aria-disabled={busy || undefined}
            onClick={() => {
              if (!busy) onConfirm();
            }}
          >
            {busy ? busyLabel : confirmLabel}
          </button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
