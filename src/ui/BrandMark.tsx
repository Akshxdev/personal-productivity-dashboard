/**
 * The PPBoard geometric mark: a vertical timeline spine, an active amber focus
 * block (forming the P silhouette), and a botanical sage habit dot. Token-only
 * colours so it stays locked to `src/ui/tokens.css`.
 */
export function BrandMark({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <svg
      viewBox="0 0 32 32"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      focusable="false"
      data-brand="ppboard"
      className={className ? `ppd-brand-mark ${className}` : 'ppd-brand-mark'}
    >
      <rect
        x="0.75"
        y="0.75"
        width="30.5"
        height="30.5"
        rx="7.25"
        fill="var(--ui-panel)"
        stroke="var(--ui-border-hover)"
        strokeWidth="1.5"
      />
      <rect x="7" y="7" width="4.5" height="18" rx="2" fill="var(--ui-ink)" />
      <rect x="13.5" y="7" width="11.5" height="10" rx="2.5" fill="var(--ui-accent)" />
      <circle cx="16.25" cy="22.25" r="2.75" fill="var(--ui-action)" />
    </svg>
  );
}
