"use client";

/**
 * v2.0.0 (B0.2, живой тест v1.8.1 — подвисания при переключении вкладок):
 * общее поведение вкладки, смонтированной постоянно (keep-alive в App.tsx).
 *
 *  - пока вкладка АКТИВНА (видима) — событие kaznachei-data-changed
 *    перезагружает данные как раньше;
 *  - пока вкладка СКРЫТА — перезагрузки НЕТ, лишь ставится dirtyRef = true;
 *  - при показе вкладки (active false → true) данные перечитываются,
 *    ТОЛЬКО если они реально менялись, поэтому переключение вкладок
 *    остаётся мгновенным (< 50 мс) — без лишних проходов по БД.
 */
import { useEffect, useRef } from "react";
import { DATA_CHANGED_EVENT } from "@/domain/sync/controller";

export function useTabDataReload(active: boolean, load: () => void | Promise<void>): void {
  const dirtyRef = useRef(false);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handler = () => {
      if (active) void loadRef.current();
      else dirtyRef.current = true;
    };
    window.addEventListener(DATA_CHANGED_EVENT, handler);
    return () => window.removeEventListener(DATA_CHANGED_EVENT, handler);
  }, [active]);

  useEffect(() => {
    if (active && dirtyRef.current) {
      dirtyRef.current = false;
      void loadRef.current();
    }
  }, [active]);
}
