/* Inline SVG icons (no icon font, no network requests). */
import type { SVGProps } from 'react';

type P = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 16, children, ...rest }: P) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" {...rest}>
      {children}
    </svg>
  );
}

export function Mark({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <circle cx="16" cy="16" r="13" fill="none" stroke="var(--hop2)" strokeOpacity=".5" strokeWidth="1.6" />
      <circle cx="16" cy="16" r="8" fill="none" stroke="var(--hop1)" strokeOpacity=".85" strokeWidth="1.8" />
      <circle cx="16" cy="16" r="3.6" fill="var(--blast)" />
    </svg>
  );
}

export const SearchIcon = (p: P) => <Svg {...p}><circle cx="7" cy="7" r="4.5" /><path d="m10.5 10.5 3 3" /></Svg>;
export const PlusIcon = (p: P) => <Svg {...p}><path d="M8 3v10M3 8h10" /></Svg>;
export const RefreshIcon = (p: P) => <Svg {...p}><path d="M13 8a5 5 0 1 1-1.5-3.5M13 2.5v3h-3" /></Svg>;
export const TrashIcon = (p: P) => <Svg {...p}><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" /></Svg>;
export const MenuIcon = (p: P) => <Svg {...p}><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" /></Svg>;
export const FitIcon = (p: P) => <Svg {...p}><path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" /></Svg>;
export const ImageIcon = (p: P) => <Svg {...p}><rect x="2" y="3" width="12" height="10" rx="1.5" /><path d="m3 12 3.5-3.5 2.5 2.5 2-2 2 2" /><circle cx="10.5" cy="6" r="1" /></Svg>;
export const BackIcon = (p: P) => <Svg {...p}><path d="M10 3 5 8l5 5" /></Svg>;
export const CopyIcon = (p: P) => <Svg {...p}><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M10.5 3.5v-1h-8v8h1" /></Svg>;
export const DownloadIcon = (p: P) => <Svg {...p}><path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10" /></Svg>;
export const SparkIcon = (p: P) => <Svg {...p}><path d="M8 2v3M8 11v3M2 8h3M11 8h3M4 4l1.8 1.8M10.2 10.2 12 12M12 4l-1.8 1.8M5.8 10.2 4 12" /></Svg>;
export const LinkIcon = (p: P) => <Svg {...p}><path d="M6.5 9.5 9.5 6.5M7 4.5l1-1a2.8 2.8 0 0 1 4 4l-1 1M9 11.5l-1 1a2.8 2.8 0 0 1-4-4l1-1" /></Svg>;
export const ChevronIcon = (p: P) => <Svg {...p}><path d="m4.5 6 3.5 3.5L11.5 6" /></Svg>;
