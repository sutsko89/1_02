/**
 * Обработка системной кнопки «Назад» (Android) для шторок и диалогов (v1.6.1,
 * переработано в v1.7.0 — хвост ревью v1.6.1).
 *
 * WebView: pushState добавляет запись истории — нативный onBackPressed видит
 * canGoBack() и делает webView.goBack(), а popstate закрывает ВЕРХНЮЮ шторку
 * стека (не все сразу). Программное закрытие (✕/Сохранить) само съедает
 * pushState-запись; popstate от такого history.back() игнорируется.
 *
 * v1.7.0: КАЖДАЯ открытая шторка получает СОБСТВЕННУЮ запись истории
 * (уникальный токен kaznacheiSheet:<n> в state) вместо одного общего флага:
 * раньше вложенные шторки (например, диалог поверх QuickInputSheet) делили
 * одну запись — программное закрытие внутренней съедало запись внешней, и
 * Back закрывал обе/выходил из приложения. Порядок работает для любой
 * вложенности: system Back закрывает верхнюю, программное — свою запись.
 */
import { useEffect, useRef } from "react";

type Closer = () => void;

const stack: Closer[] = [];
let installed = false;
/** Сколько popstate ожидаем от программных history.back() — их игнорируем. */
let consuming = 0;
let tokenSeq = 0;

function install(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("popstate", () => {
    if (consuming > 0) {
      consuming -= 1;
      return;
    }
    const top = stack[stack.length - 1];
    if (top) {
      stack.pop();
      top();
    }
  });
}

/**
 * Пока `open` — шторка зарегистрирована в стеке «закрыть по Back» со своей
 * записью истории. Возвращает nothing; при закрытии очищает запись истории
 * только если она ещё ПРИНАДЛЕЖИТ этой шторке (её токен в history.state).
 */
export function useBackClose(open: boolean, onClose: () => void): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    install();
    // Собственная запись истории этой шторки (вложенные шторки — свой уровень).
    const token = `kaznacheiSheet:${++tokenSeq}`;
    window.history.pushState({ kaznacheiSheet: token }, "");
    const closer = () => onCloseRef.current();
    stack.push(closer);
    return () => {
      const i = stack.lastIndexOf(closer);
      if (i >= 0) stack.splice(i, 1);
      // Программное закрытие: съедаем СВОЮ запись (если она ещё верхняя).
      // После system Back сверху токен в state принадлежит внешней шторке —
      // тогда сюда уже не идём (наша запись съедена системой).
      if ((window.history.state as { kaznacheiSheet?: string } | null)?.kaznacheiSheet === token) {
        consuming += 1;
        window.history.back();
      }
    };
  }, [open]);
}

/**
 * Этап 3 (T3.7): «съесть» верхнюю запись истории программно (без срабатывания
 * обработчиков popstate). Используется, когда пользователь КНОПКОЙ уходит
 * с вкладки, для которой App занёс свою history-запись возврата на «Обзор»
 * (T3.7.3: системный «Назад» — шторки → вкладки → «Обзор» → выход).
 */
export function consumeTopHistoryEntry(): void {
  if (typeof window === "undefined") return;
  consuming += 1;
  window.history.back();
}
