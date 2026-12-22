#!/usr/bin/env node
/**
 * Проверка сборки CSS (v1.6.1): каждый tailwind-класс, встречающийся в src/,
 * должен присутствовать в собранном CSS (out/_next/static/css/*.css).
 *
 * Запуск: node scripts/check-css-classes.mjs  (после npm run build)
 * Выход: код 1, если есть отсутствующие классы.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "src");
const OUT = join(ROOT, "out");

const VARIANTS = new Set([
  "sm", "md", "lg", "xl", "2xl", "dark", "hover", "focus", "active", "disabled",
  "placeholder", "first", "last", "even", "odd", "visited", "checked",
  "group-hover", "motion-safe", "motion-reduce", "before", "after", "selection",
]);

const PREFIXES = [
  "bg-", "text-", "border-", "ring-", "fill-", "stroke-", "from-", "via-", "to-",
  "p-", "px-", "py-", "pt-", "pb-", "pl-", "pr-", "ps-", "pe-", "m-", "mx-", "my-",
  "mt-", "mb-", "ml-", "mr-", "ms-", "me-", "w-", "h-", "min-w-", "min-h-",
  "max-w-", "max-h-", "size-", "gap-", "space-", "grid-", "col-", "row-",
  "flex-", "basis-", "grow", "shrink", "order-", "items-", "justify-", "content-",
  "self-", "place-", "rounded-", "shadow-", "opacity-", "z-", "top-", "bottom-",
  "left-", "right-", "inset-", "fixed", "absolute", "relative", "sticky",
  "static", "block", "inline-", "hidden", "overflow-", "overscroll-",
  "truncate", "whitespace-", "break-", "transition-", "duration-", "ease-",
  "delay-", "animate-", "font-", "tracking-", "leading-", "list-",
  "cursor-", "select-", "appearance-", "outline-", "divide-",
  "underline", "uppercase", "lowercase", "capitalize", "italic", "antialiased",
  "subpixel-antialiased", "tabular-nums", "lining-nums", "oldstyle-nums",
  "proportional-nums", "ordinal", "slashed-zero", "diagonal-fractions",
  "stacked-fractions", "normal-nums", "object-", "aspect-", "align-",
  "accent-", "caret-", "scroll-", "snap-", "touch-", "will-change-",
  "scale-", "rotate-", "translate-", "skew-", "origin-", "blur-", "brightness-",
  "contrast-", "grayscale", "invert", "saturate-", "sepia", "drop-shadow-",
  "backdrop-", "filter", "columns-", "resize", "sr-only", "not-sr-only",
  "isolate", "isolation-", "visible", "invisible", "collapse", "float-",
  "clear-", "decoration-", "underline-offset-", "indent-", "hyphens-",
  "text-wrap", "no-scrollbar", "safe-top", "safe-bottom", "anim-",
  "line-clamp-", "mask-", "container",
];

const NON_CLASS = new Set(["evenodd", "nonzero"]);

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) yield* walk(p);
    else yield p;
  }
}

function collectTokens() {
  const tokens = new Set();
  const quoted = /"([^"\\\n]*)"|'([^'\\\n]*)'/g;
  for (const f of walk(SRC)) {
    if (!/\.(ts|tsx)$/.test(f)) continue;
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(quoted)) {
      const lit = m[1] ?? m[2] ?? "";
      for (const tok of lit.split(/\s+/)) if (tok) tokens.add(tok);
    }
    for (const m of text.matchAll(/`([^`]*)`/g)) {
      const stripped = m[1].replace(/\$\{[^}]*\}/g, " ");
      for (const tok of stripped.split(/\s+/)) if (tok) tokens.add(tok);
    }
  }
  return tokens;
}

function isCandidate(tok) {
  const parts = tok.split(":");
  let i = 0;
  while (i < parts.length - 1 && VARIANTS.has(parts[i])) i += 1;
  const rest = parts.slice(i).join(":");
  if (!rest || (i === 0 && tok.includes(":"))) return false; // не tailwind (login:password и т.п.)
  const base = rest.split(":").pop();
  if (base.endsWith("-")) return false;
  if (!/^[a-z][a-z0-9.\-]*$/.test(base)) return false;
  if (NON_CLASS.has(base)) return false;
  return PREFIXES.some((p) => base === p || base.startsWith(p));
}

function cssText() {
  const files = [];
  (function walkCss(dir) {
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walkCss(p);
      else if (name.endsWith(".css")) files.push(p);
    }
  })(OUT);
  if (files.length === 0) {
    console.error("FAIL: в out/ нет CSS — сначала npm run build");
    process.exit(2);
  }
  return files.map((f) => readFileSync(f, "utf8")).join("\n").replace(/\\/g, "");
}

const css = cssText();
const missing = [];
let found = 0;
for (const tok of [...collectTokens()].sort()) {
  if (!isCandidate(tok)) continue;
  if (new RegExp("\\." + tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![\\w\\-])").test(css)) found += 1;
  else missing.push(tok);
}
console.log(`tailwind-классов в src/: ${found + missing.length}`);
console.log(`найдено в собранном CSS: ${found}`);
if (missing.length > 0) {
  console.error("\nОТСУТСТВУЮЩИЕ КЛАССЫ:");
  for (const c of missing) console.error("  -", c);
  process.exit(1);
}
console.log("\nOK: все классы из src/ присутствуют в собранном CSS");
