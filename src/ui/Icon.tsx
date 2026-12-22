import type { SVGProps } from 'react';

/**
 * The one icon set. Inline SVG, no emoji, no icon library, no remote asset.
 *
 * Every mark is 16×16 in a 16×16 box, stroke 1.5, round joins/caps, and it
 * takes its colour from `currentColor` so a control colours it the same way
 * it colours its text. A mark is either named (it carries its own accessible
 * name) or decorative (it sits beside text and is hidden from accessibility
 * trees). The default is decorative, because most icons here label nothing on
 * their own.
 *
 * Names are the vocabulary the product uses: the same name appears in the
 * control, in motion.css, and in docs/icons-and-motion.md.
 */
export type IconName =
  | 'radio'
  | 'notes'
  | 'ideas'
  | 'log'
  | 'storage'
  | 'backlog'
  | 'habits'
  | 'day'
  | 'week'
  | 'month'
  | 'cadence'
  | 'play'
  | 'pause'
  | 'remove'
  | 'edit'
  | 'duplicate'
  | 'undo'
  | 'chevron'
  | 'alerts'
  | 'home'
  | 'more'
  | 'urgent'
  | 'flame'
  | 'download'
  | 'agent'
  | 'sync';

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'name'> {
  name: IconName;
  /** Pixel size. The grid is 16; 20 is for a roomier affordance. */
  size?: 16 | 20;
  /** Accessible name. When set, the icon is an image; otherwise it is hidden. */
  label?: string;
}

const base = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};

function paths(name: IconName) {
  switch (name) {
    case 'radio':
      return (
        <>
          <circle cx="8" cy="9" r="1.25" fill="currentColor" stroke="none" />
          <path d="M4.75 6.25a4.5 4.5 0 0 1 6.5 0" />
          <path d="M2.75 4.25a7.5 7.5 0 0 1 10.5 0" />
          <path d="M5 12.5h6" />
        </>
      );
    case 'notes':
      return (
        <>
          <path d="M4.5 2.75h5l2 2v8.5h-7z" />
          <path d="M9.5 2.75v2h2" />
          <path d="M6.25 8h3.5M6.25 10.5h3.5" />
        </>
      );
    case 'ideas':
      return (
        <>
          <path d="M8 2.75a3 3 0 0 0-1.75 5.45c.45.34.75.72.75 1.3v.5h2v-.5c0-.58.3-.96.75-1.3A3 3 0 0 0 8 2.75Z" />
          <path d="M7 11.5h2M7.25 13.25h1.5" />
        </>
      );
    case 'log':
      return (
        <>
          <path d="M3.25 4h9.5M3.25 8h9.5M3.25 12h5.5" />
          <circle cx="11.5" cy="12" r="1.25" />
        </>
      );
    case 'storage':
      return (
        <>
          <ellipse cx="8" cy="4.25" rx="4.75" ry="1.75" />
          <path d="M3.25 4.25v7.5c0 .97 2.13 1.75 4.75 1.75s4.75-.78 4.75-1.75v-7.5" />
          <path d="M3.25 8c0 .97 2.13 1.75 4.75 1.75s4.75-.78 4.75-1.75" />
        </>
      );
    case 'backlog':
      return (
        <>
          <path d="M3 3.25h10v9.5H3z" />
          <path d="M5.25 6h5.5M5.25 8.5h3.5" />
          <path d="M5.25 3.25v-1" />
        </>
      );
    case 'habits':
      return (
        <>
          <path d="M3 8.25 6.25 11.5 13 4.5" />
          <path d="M3.25 4.25h4" />
        </>
      );
    case 'day':
      return (
        <>
          <circle cx="8" cy="8" r="4.75" />
          <path d="M8 5.25V8l1.75 1.75" />
        </>
      );
    case 'week':
      return (
        <>
          <rect x="2.75" y="3.25" width="10.5" height="10" rx="1.25" />
          <path d="M2.75 6.25h10.5M6 8.5h1.5M8.5 8.5h1.5M6 10.75h1.5" />
        </>
      );
    case 'month':
      return (
        <>
          <rect x="2.75" y="3.25" width="10.5" height="10" rx="1.25" />
          <path d="M2.75 6.25h10.5M5.5 2v2.5M10.5 2v2.5" />
        </>
      );
    case 'cadence':
      return (
        <>
          <path d="M2.75 11.25h2.5l1.5-5 2 7 1.5-4h3" />
        </>
      );
    case 'play':
      return <path d="M5.25 3.75 11.75 8l-6.5 4.25z" fill="currentColor" stroke="none" />;
    case 'pause':
      return (
        <>
          <rect x="4.25" y="3.75" width="2" height="8.5" rx="0.4" fill="currentColor" stroke="none" />
          <rect x="9.75" y="3.75" width="2" height="8.5" rx="0.4" fill="currentColor" stroke="none" />
        </>
      );
    case 'remove':
      return (
        <>
          <path d="M4 4.5h8l-.75 8H4.75z" />
          <path d="M6.5 4.5V3.25h3V4.5M3.25 4.5h9.5" />
        </>
      );
    case 'edit':
      return (
        <>
          <path d="M9.5 3.5 12.5 6.5 6 13H3v-3z" />
          <path d="M8.25 4.75 11.25 7.75" />
        </>
      );
    case 'duplicate':
      return (
        <>
          <rect x="5.25" y="5.25" width="7.5" height="7.5" rx="1" />
          <path d="M10.75 5.25V4.25A1 1 0 0 0 9.75 3.25H4.25A1 1 0 0 0 3.25 4.25v5.5a1 1 0 0 0 1 1h.75" />
        </>
      );
    case 'undo':
      return (
        <>
          <path d="M4 6.25h5.25a2.75 2.75 0 1 1 0 5.5H5.5" />
          <path d="m6 3.75-2.5 2.5L6 8.75" />
        </>
      );
    case 'chevron':
      return <path d="m5.5 3.5 4.5 4.5-4.5 4.5" />;
    case 'alerts':
      return (
        <>
          <path d="M4.5 9.75V6.75a3.5 3.5 0 0 1 7 0v3l1.25 1.5H3.25L4.5 9.75Z" />
          <path d="M6.75 12.75a1.25 1.25 0 0 0 2.5 0" />
        </>
      );
    case 'home':
      return (
        <>
          <path d="M2.75 7.5 8 3l5.25 4.5" />
          <path d="M4.25 6.75v6h7.5v-6" />
          <path d="M6.75 12.75V9.5h2.5v3.25" />
        </>
      );
    case 'more':
      return (
        <>
          <circle cx="4" cy="8" r="1.15" fill="currentColor" stroke="none" />
          <circle cx="8" cy="8" r="1.15" fill="currentColor" stroke="none" />
          <circle cx="12" cy="8" r="1.15" fill="currentColor" stroke="none" />
        </>
      );
    case 'urgent':
      return <path d="M9 2.25 4.25 9h3.75L7 13.75 11.75 7H8l1-4.75Z" />;
    case 'flame':
      return (
        <path d="M8.5 2.25c.2 2.05-1.45 3.05-1.45 4.85 0 .92.68 1.55 1.45 1.55.88 0 1.45-.68 1.6-1.6 1.32 1.12 2.05 2.48 2.05 4.05a4.15 4.15 0 1 1-8.3 0c0-2.48 1.7-4.2 3.15-6 .58-.73 1.12-1.56 1.5-2.85Z" />
      );
    case 'download':
      return (
        <>
          <path d="M8 2.75v7.25m0 0-2.75-2.75M8 10l2.75-2.75" />
          <path d="M3.25 12.75h9.5" />
        </>
      );
    case 'agent':
      return (
        <>
          <rect x="3" y="5" width="10" height="8" rx="2" />
          <path d="M8 5V3.25" />
          <path d="M3 9H2M14 9h-1" />
          <circle cx="6.25" cy="9" r="0.75" fill="currentColor" stroke="none" />
          <circle cx="9.75" cy="9" r="0.75" fill="currentColor" stroke="none" />
        </>
      );
    case 'sync':
      return (
        <>
          <path d="M12.75 7.25A4.75 4.75 0 0 0 4.6 4.7L3.25 6" />
          <path d="M3.25 3.25V6H6" />
          <path d="M3.25 8.75a4.75 4.75 0 0 0 8.15 2.55L12.75 10" />
          <path d="M12.75 12.75V10H10" />
        </>
      );
  }
}

export function Icon({ name, size = 16, label, className, ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      aria-hidden={label ? undefined : true}
      aria-label={label}
      role={label ? 'img' : undefined}
      focusable="false"
      className={className ? `ui-icon ${className}` : 'ui-icon'}
      data-icon={name}
      {...base}
      {...props}
    >
      {paths(name)}
    </svg>
  );
}
