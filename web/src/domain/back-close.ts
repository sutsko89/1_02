/**
 * Обработка системной кнопки «Назад» (Android) для шторок и диалогов (v1.6.1).
 *
 * WebView: pushState добавляет запись истории — нативный onBackPressed видит
 * canGoBack() и делает webView.goBack(), а popstate закрывает ВЕРХНЮЮ шторку
 * стека (не все сразу). Программное закрытие (✕/Сохранить) само съедает
 * pushState-запись; popstate от такого history.back() игнорируется.
 */
import { useEffect, useRef } from "react";

type Closer = () => void;

const stack: Closer[] = [];
let installed = false;
/** Сколько popstate ожидаем от программных history.back() — их игнорируем. */
let consuming = 0;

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
 * Пока `open` — шторка зарегистрирована в стеке «закрыть по Back».
 * Возвращает nothing; при закрытии очищает запись истории.
 */
export function useBackClose(open: boolean, onClose: () => void): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    install();
    if (!window.history.state?.kaznacheiSheet) {
      window.history.pushState({ kaznacheiSheet: true }, "");
    }
    const closer = () => onCloseRef.current();
    stack.push(closer);
    return () => {
      const i = stack.lastIndexOf(closer);
      if (i >= 0) stack.splice(i, 1);
      // Программное закрытие: съедаем свою pushState-запись (если она ещё наша).
      if (window.history.state?.kaznacheiSheet) {
        consuming += 1;
        window.history.back();
      }
    };
  }, [open]);
}
