'use client';

/**
 * Client-only card UI components
 */

import * as React from 'react';
import Link, { type LinkProps } from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

export type CardLinkFooterProps = LinkProps &
  Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, keyof LinkProps> & {
    className?: string;
    children: React.ReactNode;
  };

type RipplePointer = { x: number; y: number };

function computeRippleOrigin(rect: DOMRect, clientX: number, clientY: number): RipplePointer {
  return {
    x: Math.min(100, Math.max(0, ((clientX - rect.left) / rect.width) * 100)),
    y: Math.min(100, Math.max(0, ((clientY - rect.top) / rect.height) * 100)),
  };
}

function readMeasuredRect(element: HTMLElement): DOMRect | null {
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return null;
  return rect;
}

/**
 * CardLinkFooter component with liquid ripple effect on hover.
 * Use this component for card footers that are also primary CTA's
 */
export const CardLinkFooter = React.forwardRef<HTMLAnchorElement, CardLinkFooterProps>(
  ({ className, children, onMouseEnter, onMouseLeave, onMouseMove, ...props }, ref) => {
    const [isHovering, setIsHovering] = useState(false);
    const anchorRef = useRef<HTMLAnchorElement | null>(null);
    const rippleRef = useRef<HTMLDivElement>(null);
    const rectRef = useRef<DOMRect | null>(null);
    const pointerRef = useRef<RipplePointer | null>(null);
    const rafRef = useRef<number | null>(null);

    const setAnchorRef = React.useCallback(
      (node: HTMLAnchorElement | null) => {
        anchorRef.current = node;
        if (typeof ref === 'function') {
          const cleanup = (ref as React.RefCallback<HTMLAnchorElement>)(node);
          if (typeof cleanup === 'function') {
            return () => {
              anchorRef.current = null;
              cleanup();
            };
          }
          return cleanup;
        }
        if (ref) ref.current = node;
      },
      [ref]
    );

    const applyRippleOrigin = (pointer: RipplePointer) => {
      const ripple = rippleRef.current;
      if (!ripple) return;
      ripple.style.setProperty('--ripple-x', `${pointer.x}%`);
      ripple.style.setProperty('--ripple-y', `${pointer.y}%`);
    };

    const cancelPendingFrame = () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };

    useEffect(() => {
      return () => {
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        rectRef.current = null;
        pointerRef.current = null;
      };
    }, []);

    useEffect(() => {
      if (!isHovering) return;
      const handleViewportChange = () => {
        const anchor = anchorRef.current;
        const pointer = pointerRef.current;
        if (!anchor || !pointer) return;
        const rect = readMeasuredRect(anchor);
        rectRef.current = rect;
        if (!rect) return;
        applyRippleOrigin(computeRippleOrigin(rect, pointer.x, pointer.y));
      };
      window.addEventListener('scroll', handleViewportChange, true);
      window.addEventListener('resize', handleViewportChange);
      return () => {
        window.removeEventListener('scroll', handleViewportChange, true);
        window.removeEventListener('resize', handleViewportChange);
      };
    }, [isHovering]);

    const updateRippleFromCachedRect = (clientX: number, clientY: number) => {
      const rect = rectRef.current;
      if (!rect) return;
      applyRippleOrigin(computeRippleOrigin(rect, clientX, clientY));
    };

    const scheduleRippleFlush = () => {
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const pointer = pointerRef.current;
        if (!pointer) return;
        updateRippleFromCachedRect(pointer.x, pointer.y);
      });
    };

    const handleMouseEnter = (event: React.MouseEvent<HTMLAnchorElement>) => {
      onMouseEnter?.(event);
      const rect = readMeasuredRect(event.currentTarget);
      if (!rect) {
        rectRef.current = null;
        setIsHovering(true);
        return;
      }
      rectRef.current = rect;
      pointerRef.current = { x: event.clientX, y: event.clientY };
      updateRippleFromCachedRect(event.clientX, event.clientY);
      setIsHovering(true);
    };

    const handleMouseMove = (event: React.MouseEvent<HTMLAnchorElement>) => {
      onMouseMove?.(event);
      if (!rectRef.current) return;
      pointerRef.current = { x: event.clientX, y: event.clientY };
      scheduleRippleFlush();
    };

    const handleMouseLeave = (event: React.MouseEvent<HTMLAnchorElement>) => {
      onMouseLeave?.(event);
      cancelPendingFrame();
      rectRef.current = null;
      pointerRef.current = null;
      setIsHovering(false);
    };

    return (
      <Link
        ref={setAnchorRef}
        onMouseEnter={handleMouseEnter}
        onMouseMove={handleMouseMove}
        onMouseLeave={handleMouseLeave}
        className={cn(
          'text-muted-foreground relative mt-6 -mr-6 -mb-6 -ml-6 overflow-hidden rounded-br-2xl rounded-bl-2xl border-t border-t-[#2c2c2c] px-4 py-3 text-sm transition-colors hover:bg-gray-900',
          className
        )}
        {...props}
      >
        <div
          ref={rippleRef}
          aria-hidden="true"
          className={cn(
            'card-link-footer-ripple pointer-events-none absolute inset-0 rounded-br-2xl rounded-bl-2xl',
            isHovering && 'card-link-footer-ripple-active'
          )}
          style={{
            background:
              'radial-gradient(circle at var(--ripple-x, 50%) var(--ripple-y, 50%), rgba(59, 130, 246, 0.15) 0%, rgba(59, 130, 246, 0.05) 50%, transparent 70%)',
            visibility: isHovering ? 'visible' : 'hidden',
          }}
        />
        {children}
      </Link>
    );
  }
);
CardLinkFooter.displayName = 'CardLinkFooter';
