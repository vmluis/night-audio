/**
 * Inline icon set. Hand-drawn on a 24 grid, hairline strokes, no icon font,
 * no CDN. Every icon is decorative; the interactive element carries the label.
 */

import type { ReactNode } from "react";

interface IconProps {
  size?: number;
  strokeWidth?: number;
  className?: string;
}

function Svg({
  size = 20,
  strokeWidth = 1.5,
  className,
  children,
  filled = false,
}: IconProps & { children: ReactNode; filled?: boolean }) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke={filled ? "none" : "currentColor"}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export function IconImport(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 3.5v10.5" />
      <path d="M7.25 9.75 12 14.5l4.75-4.75" />
      <path d="M4.5 19.5h15" />
    </Svg>
  );
}

export function IconPlus(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 5v14M5 12h14" />
    </Svg>
  );
}

export function IconClose(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M6 6l12 12M18 6 6 18" />
    </Svg>
  );
}

export function IconCheck(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4.5 12.5 9 17 19.5 6.5" />
    </Svg>
  );
}

export function IconLock(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="5.25" y="10.5" width="13.5" height="9" rx="1" />
      <path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" />
      <path d="M12 14v2" />
    </Svg>
  );
}

export function IconPlay({ size = 20, className }: IconProps) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M8.5 5.6v12.8L19 12z" fill="currentColor" />
    </svg>
  );
}

export function IconPause({ size = 20, className }: IconProps) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="7" y="5" width="3.5" height="14" fill="currentColor" />
      <rect x="13.5" y="5" width="3.5" height="14" fill="currentColor" />
    </svg>
  );
}

/** The mark: a crescent, the single quiet shape of the app. */
export function CrescentMark({ size = 20, className }: IconProps) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M20.8 13.35A9.1 9.1 0 1 1 10.65 3.2a7.05 7.05 0 0 0 10.15 10.15Z"
        fill="currentColor"
      />
    </svg>
  );
}

export function IconShare(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 15.5V3.5" />
      <path d="M8 7.5 12 3.5l4 4" />
      <path d="M6 11v8.5h12V11" />
    </Svg>
  );
}
