/**
 * Настройки отображения устройства (T3.7): тактильный отклик и «Скрыть суммы».
 * Значения хранятся в LocalDeviceSettings (IndexedDB), здесь — рантайм-зеркало,
 * которое обновляется при старте приложения и при смене настроек.
 *
 *  - haptic(): navigator.vibrate(10) при сохранении/удалении/открытии FAB,
 *    если LocalDeviceSettings.hapticsEnabled === true;
 *  - fmtMoney(): маскирует ВСЕ цифры приложения («•••») при hideAmounts —
 *    счета, операции, графики, виджет «Свободно до зарплаты».
 */
import { formatMoney } from "./money";

let hapticsEnabled = false;
let hideAmounts = false;

export function setHapticsEnabled(value: boolean): void {
  hapticsEnabled = value;
}

export function isHapticsEnabled(): boolean {
  return hapticsEnabled;
}

export function setHideAmounts(value: boolean): void {
  hideAmounts = value;
}

export function isHideAmounts(): boolean {
  return hideAmounts;
}

/** Тактильный отклик 10 мс (T3.7.2). Безопасно в средах без navigator.vibrate. */
export function haptic(): void {
  if (!hapticsEnabled || typeof navigator === "undefined") return;
  try {
    navigator.vibrate?.(10);
  } catch {
    // вибрация некритична
  }
}

/**
 * Форматирование суммы с учётом «Скрыть суммы» (T3.1.1): при hideAmounts
 * возвращает маску «•••» — во ВСЕХ цифрах приложения.
 */
export function fmtMoney(minor: number, currency: string, locale = "ru-RU"): string {
  if (hideAmounts) return "•••";
  return formatMoney(minor, currency, locale);
}
