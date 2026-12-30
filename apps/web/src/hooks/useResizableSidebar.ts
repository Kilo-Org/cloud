import { useState, useEffect, useRef, useCallback, type RefObject } from 'react';
import { safeLocalStorage } from '@/lib/localStorage';

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

export interface ResizableSidebarDragPreview {
  ref: RefObject<HTMLElement | null>;
  property: string;
  unit?: string;
}

export function useResizableSidebar(
  initialWidth = 220,
  min = 140,
  max = 500,
  storageKey?: string,
  dragPreview?: ResizableSidebarDragPreview
) {
  const [width, setWidth] = useState(initialWidth);
  const dragRef = useRef<{ startX: number; startWidth: number; width: number } | null>(null);
  const previewRef = dragPreview?.ref;
  const previewProperty = dragPreview?.property;
  const previewUnit = dragPreview?.unit ?? 'px';

  useEffect(() => {
    if (!storageKey) return;
    const stored = safeLocalStorage.getItem(storageKey);
    if (stored === null || stored.trim() === '') return;
    const parsed = Number(stored);
    if (!Number.isFinite(parsed)) return;
    setWidth(clamp(parsed, min, max));
  }, [storageKey, min, max]);

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!dragRef.current) return;
      e.preventDefault();
      const next = clamp(
        dragRef.current.startWidth + (e.clientX - dragRef.current.startX),
        min,
        max
      );
      dragRef.current.width = next;
      if (previewRef && previewProperty) {
        previewRef.current?.style.setProperty(previewProperty, `${next}${previewUnit}`);
      } else {
        setWidth(next);
      }
    };
    const handleMouseUp = () => {
      if (!dragRef.current) return;
      const draggedWidth = dragRef.current.width;
      dragRef.current = null;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      if (previewRef && previewProperty) setWidth(draggedWidth);
      if (storageKey) safeLocalStorage.setItem(storageKey, String(draggedWidth));
    };
    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
      dragRef.current = null;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [min, max, storageKey, previewRef, previewProperty, previewUnit]);

  const startDrag = useCallback(
    (e: React.MouseEvent) => {
      dragRef.current = { startX: e.clientX, startWidth: width, width };
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    },
    [width]
  );

  const resizeTo = useCallback(
    (nextWidth: number) => {
      const clamped = clamp(nextWidth, min, max);
      setWidth(clamped);
      if (storageKey) safeLocalStorage.setItem(storageKey, String(clamped));
    },
    [min, max, storageKey]
  );

  return { width, startDrag, resizeTo };
}
