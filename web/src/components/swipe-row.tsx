"use client";

/**
 * Свайп-строка ленты операций (T1.6.3): свайп влево → удаление + Undo-тост,
 * свайп вправо → дублирование на сегодня. Touch-события + transform, без
 * библиотек. Порог срабатывания 72px; при < порога строка откатывается.
 */
import { ReactNode, useRef, useState } from "react";

export interface SwipeRowProps {
  children: ReactNode;
  onSwipeLeft: () => void;
  onSwipeRight: () => void;
  leftLabel?: string;
  rightLabel?: string;
}

export function SwipeRow({
  children,
  onSwipeLeft,
  onSwipeRight,
  leftLabel = "Удалить",
  rightLabel = "Дублировать",
}: SwipeRowProps): ReactNode {
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const startX = useRef<number | null>(null);
  const startY = useRef<number | null>(null);
  const horizontal = useRef<boolean | null>(null);
  const THRESHOLD = 72;

  function onTouchStart(e: React.TouchEvent): void {
    const t = e.touches[0];
    startX.current = t.clientX;
    startY.current = t.clientY;
    horizontal.current = null;
    setDragging(true);
  }

  function onTouchMove(e: React.TouchEvent): void {
    if (startX.current === null || startY.current === null) return;
    const t = e.touches[0];
    const deltaX = t.clientX - startX.current;
    const deltaY = t.clientY - startY.current;
    if (horizontal.current === null) {
      if (Math.abs(deltaX) < 8 && Math.abs(deltaY) < 8) return;
      horizontal.current = Math.abs(deltaX) > Math.abs(deltaY);
      if (!horizontal.current) {
        startX.current = null;
        setDragging(false);
        return;
      }
    }
    setDx(Math.max(-THRESHOLD - 24, Math.min(THRESHOLD + 24, deltaX)));
  }

  function onTouchEnd(): void {
    if (dx <= -THRESHOLD) {
      onSwipeLeft();
    } else if (dx >= THRESHOLD) {
      onSwipeRight();
    }
    setDx(0);
    setDragging(false);
    startX.current = null;
    startY.current = null;
    horizontal.current = null;
  }

  const showLeft = dx < -12;
  const showRight = dx > 12;

  return (
    <div className="relative overflow-hidden rounded-xl">
      {/* Подложки-подсказки под строкой. v1.5.1: выравнивание исправлено —
          свайп ВЛЕВО сдвигает строку влево и открывает ПРАВЫЙ край, поэтому
          «Удалить» стоит у правого края (justify-end); свайп ВПРАВО открывает
          левый край — «Дублировать» у левого (justify-start). Раньше метки
          были на противоположных краях: при свайпе открывался пустой фон. */}
      <div
        className={`absolute inset-0 flex items-center justify-end rounded-xl bg-red-500 px-4 transition-opacity ${
          showLeft ? "opacity-100" : "opacity-0"
        }`}
      >
        <span className="text-sm font-semibold text-white">🗑 {leftLabel}</span>
      </div>
      <div
        className={`absolute inset-0 flex items-center justify-start rounded-xl bg-emerald-600 px-4 transition-opacity ${
          showRight ? "opacity-100" : "opacity-0"
        }`}
      >
        <span className="text-sm font-semibold text-white">⧉ {rightLabel}</span>
      </div>
      <div
        className={`relative ${dragging ? "" : "transition-transform duration-150"}`}
        style={{ transform: `translateX(${dx}px)`, touchAction: "pan-y" }}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
      >
        {children}
      </div>
    </div>
  );
}
