"use client";

/**
 * Confirm-диалог и тосты (реплика v1.4.0: однопользовательские очереди
 * с внешним store на модульных слушателях).
 */
import { ReactNode, useEffect, useState } from "react";
import { useBackClose } from "@/domain/back-close";

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

type Listener = (state: (ConfirmOptions & { resolve: (v: boolean) => void }) | null) => void;

let pending: (ConfirmOptions & { resolve: (v: boolean) => void }) | null = null;
const listeners = new Set<Listener>();

function emit(): void {
  for (const l of listeners) l(pending);
}

export function confirmRequest(opts: ConfirmOptions): Promise<boolean> {
  if (pending) {
    const prev = pending;
    pending = null;
    emit();
    prev.resolve(false);
  }
  return new Promise((resolve) => {
    pending = { ...opts, resolve };
    emit();
  });
}

function resolveConfirm(value: boolean): void {
  const p = pending;
  pending = null;
  emit();
  p?.resolve(value);
}

export function ConfirmHost(): ReactNode {
  const [state, setState] = useState<(ConfirmOptions & { resolve: (v: boolean) => void }) | null>(null);
  useEffect(() => {
    const listener: Listener = (s) => setState(s);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  // v1.7.0 (хвост ревью v1.6.1): Android Back закрывает confirm с уровнем
  // истории — отказ (false), ничего не выполняет.
  useBackClose(state !== null, () => resolveConfirm(false));
  useEffect(() => {
    if (!state) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") resolveConfirm(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [state]);
  if (!state) return null;
  const danger = state.danger ?? false;
  const confirmLabel = state.confirmLabel ?? (danger ? "Удалить" : "Подтвердить");
  const cancelLabel = state.cancelLabel ?? "Отмена";
  return (
    <div
      className="anim-fade fixed inset-0 z-[70] flex items-center justify-center bg-black/50 px-6"
      onClick={() => resolveConfirm(false)}
    >
      <div className="anim-pop w-full max-w-xs rounded-2xl bg-surface p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <h3 className="text-base font-semibold text-main">{state.title}</h3>
        {state.message && <p className="mt-1.5 text-sm leading-snug text-muted">{state.message}</p>}
        <div className="mt-4 flex gap-2">
          <button
            onClick={() => resolveConfirm(false)}
            className="flex-1 rounded-lg bg-surface-2 py-2.5 text-sm font-medium text-main active:bg-surface-3"
          >
            {cancelLabel}
          </button>
          <button
            onClick={() => resolveConfirm(true)}
            autoFocus
            className={`flex-1 rounded-lg py-2.5 text-sm font-semibold text-white ${danger ? "bg-red-600 active:bg-red-700" : "bg-emerald-600 active:bg-emerald-700"}`}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

// ----------------------- Выбор из нескольких вариантов -----------------------

export interface ChoiceOption {
  id: string;
  label: string;
  /** primary — зелёная, danger — красная, иначе нейтральная. */
  kind?: "primary" | "danger" | "neutral";
}

type ChoiceListener = (
  state: (ConfirmOptions & { choices: ChoiceOption[]; resolve: (v: string | null) => void }) | null,
) => void;

let choicePending: (ConfirmOptions & { choices: ChoiceOption[]; resolve: (v: string | null) => void }) | null = null;
const choiceListeners = new Set<ChoiceListener>();

function emitChoice(): void {
  for (const l of choiceListeners) l(choicePending);
}

function resolveChoice(value: string | null): void {
  const p = choicePending;
  choicePending = null;
  emitChoice();
  p?.resolve(value);
}

/**
 * v1.6.1: диалог с 2–3 явными кнопками-действиями. Esc/фон/вне кнопок → null
 * (ничего не делает). В отличие от confirmRequest, «Отмена» здесь отдельная
 * кнопка, а не синоним второго действия.
 */
export function choiceRequest(opts: ConfirmOptions & { choices: ChoiceOption[] }): Promise<string | null> {
  if (choicePending) {
    const prev = choicePending;
    choicePending = null;
    emitChoice();
    prev.resolve(null);
  }
  return new Promise((resolve) => {
    choicePending = { ...opts, resolve };
    emitChoice();
  });
}

export function ChoiceHost(): ReactNode {
  const [state, setState] = useState<(ConfirmOptions & { choices: ChoiceOption[]; resolve: (v: string | null) => void }) | null>(null);
  useEffect(() => {
    const listener: ChoiceListener = (s) => setState(s);
    choiceListeners.add(listener);
    return () => {
      choiceListeners.delete(listener);
    };
  }, []);
  // v1.7.0 (хвост ревью v1.6.1): Android Back закрывает choice со своим
  // уровнем истории — null (ничего не делает).
  useBackClose(state !== null, () => resolveChoice(null));
  useEffect(() => {
    if (!state) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") resolveChoice(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [state]);
  if (!state) return null;
  const btnCls = (kind: ChoiceOption["kind"]): string => {
    if (kind === "primary") return "flex-1 rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700";
    if (kind === "danger") return "flex-1 rounded-lg bg-red-600 py-2.5 text-sm font-semibold text-white active:bg-red-700";
    return "flex-1 rounded-lg bg-surface-2 py-2.5 text-sm font-medium text-main active:bg-surface-3";
  };
  return (
    <div className="anim-fade fixed inset-0 z-[70] flex items-center justify-center bg-black/50 px-6" onClick={() => resolveChoice(null)}>
      <div className="anim-pop w-full max-w-xs rounded-2xl bg-surface p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <h3 className="text-base font-semibold text-main">{state.title}</h3>
        {state.message && <p className="mt-1.5 text-sm leading-snug text-muted">{state.message}</p>}
        <div className="mt-4 flex flex-col gap-2">
          {state.choices.map((c) => (
            <button key={c.id} onClick={() => resolveChoice(c.id)} className={btnCls(c.kind)}>
              {c.label}
            </button>
          ))}
          <button onClick={() => resolveChoice(null)} className="mt-1 rounded-lg py-1 text-sm text-muted underline">
            Отмена
          </button>
        </div>
      </div>
    </div>
  );
}

// ----------------------------- Тосты -----------------------------

export type ToastKind = "info" | "success" | "error";

export interface ToastItem {
  id: number;
  kind: ToastKind;
  text: string;
  action?: () => void;
}

let toastSeq = 0;
let toasts: ToastItem[] = [];
const toastListeners = new Set<(items: ToastItem[]) => void>();

function emitToasts(): void {
  for (const l of toastListeners) l(toasts);
}

function dismissToast(id: number): void {
  if (toasts.some((t) => t.id === id)) {
    toasts = toasts.filter((t) => t.id !== id);
    emitToasts();
  }
}

export function toast(text: string, kind: ToastKind = "info", timeout = 2600, action?: () => void): void {
  const id = ++toastSeq;
  toasts = [...toasts, { id, kind, text, action }].slice(-3);
  emitToasts();
  setTimeout(() => dismissToast(id), timeout);
}

export function ToastHost(): ReactNode {
  const [items, setItems] = useState<ToastItem[]>([]);
  useEffect(() => {
    const listener = (list: ToastItem[]) => setItems(list);
    toastListeners.add(listener);
    return () => {
      toastListeners.delete(listener);
    };
  }, []);
  if (items.length === 0) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-16 z-[80] flex flex-col items-center gap-2 px-4">
      {items.map((t) => (
        <div
          key={t.id}
          className="anim-toast pointer-events-auto flex max-w-sm items-center gap-2 rounded-xl px-4 py-2.5 text-sm shadow-lg"
          style={{ backgroundColor: "var(--main)", color: "var(--bg)" }}
          onClick={() => {
            t.action?.();
            dismissToast(t.id);
          }}
        >
          {t.kind === "success" && (
            <svg className="h-4 w-4 shrink-0 text-emerald-400" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
              <path
                fillRule="evenodd"
                d="M16.7 5.3a1 1 0 0 1 0 1.4l-7.5 7.5a1 1 0 0 1-1.4 0L3.3 9.7a1 1 0 0 1 1.4-1.4l3.8 3.8 6.8-6.8a1 1 0 0 1 1.4 0Z"
                clipRule="evenodd"
              />
            </svg>
          )}
          {t.kind === "error" && (
            <svg className="h-4 w-4 shrink-0 text-red-400" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
              <path
                fillRule="evenodd"
                d="M10 18a8 8 0 1 0 0-16 8 8 0 1 0 0 16Zm-1-11a1 1 0 1 1 2 0v4a1 1 0 1 1-2 0V7Zm1 7a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z"
                clipRule="evenodd"
              />
            </svg>
          )}
          <span className="min-w-0">{t.text}</span>
          {t.action && (
            <svg className="h-3.5 w-3.5 shrink-0 opacity-70" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
              <path
                fillRule="evenodd"
                d="M7.3 4.3a1 1 0 0 1 1.4 0l5 5a1 1 0 0 1 0 1.4l-5 5a1 1 0 0 1-1.4-1.4L11.6 10 7.3 5.7a1 1 0 0 1 0-1.4Z"
                clipRule="evenodd"
              />
            </svg>
          )}
        </div>
      ))}
    </div>
  );
}
