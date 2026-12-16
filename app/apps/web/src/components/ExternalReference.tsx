import type { MouseEvent, ReactNode } from "react";

type DesktopReferenceWindow = Window & {
  __tesseractOpenReference?: (event: globalThis.MouseEvent) => boolean;
};

/** A web reference, never a shell command, special protocol, or credential URL. */
export function webReference(href: string): string | null {
  if (href.length > 8192 || !/^https?:\/\/[^/\\]/i.test(href) || /[\x00-\x1f\x7f\\]/.test(href)) return null;
  try {
    const url = new URL(href);
    return url.hostname && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/** Browsers get a normal link; Tesseract Desktop hands trusted activation to its native shell. */
export function ExternalReference({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  const url = webReference(href);
  if (!url) return <span className={className}>{children}</span>;

  const openInDesktop = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!event.defaultPrevented && (window as DesktopReferenceWindow).__tesseractOpenReference?.(event.nativeEvent)) {
      event.preventDefault();
    }
  };
  return (
    <a href={url} className={className} target="_blank" rel="noopener noreferrer" data-tesseract-reference=""
       onClick={openInDesktop} onAuxClick={openInDesktop}>
      {children}
    </a>
  );
}
