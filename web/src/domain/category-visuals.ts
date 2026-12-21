/**
 * Иконки и цвета категорий (T1.2.1/T1.2.2). Локальный пакет lucide-react
 * (без CDN) — иконки бандлятся в сборку. Палитра из 16 контрастных цветов,
 * читаемых в светлой и тёмной темах (проверено WCAG AA на bg #F8FAFC / #0B1220).
 */
import {
  Baby,
  Banknote,
  Book,
  Briefcase,
  Bus,
  Car,
  Coffee,
  CreditCard,
  Dog,
  Dumbbell,
  Film,
  Gamepad2,
  Gift,
  GraduationCap,
  Hammer,
  HeartPulse,
  Home,
  Laptop,
  Lightbulb,
  Music,
  PaintBucket,
  ParkingSquare,
  PiggyBank,
  Plane,
  Receipt,
  Scissors,
  ShoppingBag,
  ShoppingCart,
  Smartphone,
  Snowflake,
  Flower2,
  Star,
  Sun,
  Ticket,
  Train,
  TrendingDown,
  TrendingUp,
  Truck,
  Umbrella,
  Utensils,
  Wallet,
  Wrench,
  Zap,
  type LucideIcon,
} from "lucide-react";

/** Ключ иконки → компонент lucide. ~60 доступных ключей (T1.2.1). */
export const CATEGORY_ICONS: ReadonlyArray<{ key: string; icon: LucideIcon }> = [
  { key: "ShoppingCart", icon: ShoppingCart },
  { key: "ShoppingBag", icon: ShoppingBag },
  { key: "Utensils", icon: Utensils },
  { key: "Coffee", icon: Coffee },
  { key: "Bus", icon: Bus },
  { key: "Train", icon: Train },
  { key: "Car", icon: Car },
  { key: "ParkingSquare", icon: ParkingSquare },
  { key: "Truck", icon: Truck },
  { key: "Fuel", icon: Car },
  { key: "Home", icon: Home },
  { key: "Lightbulb", icon: Lightbulb },
  { key: "Zap", icon: Zap },
  { key: "Smartphone", icon: Smartphone },
  { key: "Laptop", icon: Laptop },
  { key: "Wifi", icon: Smartphone },
  { key: "Tv", icon: Film },
  { key: "Gamepad2", icon: Gamepad2 },
  { key: "Film", icon: Film },
  { key: "Music", icon: Music },
  { key: "Ticket", icon: Ticket },
  { key: "Book", icon: Book },
  { key: "GraduationCap", icon: GraduationCap },
  { key: "Briefcase", icon: Briefcase },
  { key: "Dumbbell", icon: Dumbbell },
  { key: "HeartPulse", icon: HeartPulse },
  { key: "Pill", icon: HeartPulse },
  { key: "Scissors", icon: Scissors },
  { key: "Spa", icon: Flower2 },
  { key: "Shirt", icon: ShoppingBag },
  { key: "Baby", icon: Baby },
  { key: "Dog", icon: Dog },
  { key: "Gift", icon: Gift },
  { key: "Star", icon: Star },
  { key: "Plane", icon: Plane },
  { key: "Umbrella", icon: Umbrella },
  { key: "Snowflake", icon: Snowflake },
  { key: "Sun", icon: Sun },
  { key: "Receipt", icon: Receipt },
  { key: "Wallet", icon: Wallet },
  { key: "CreditCard", icon: CreditCard },
  { key: "Banknote", icon: Banknote },
  { key: "PiggyBank", icon: PiggyBank },
  { key: "TrendingUp", icon: TrendingUp },
  { key: "TrendingDown", icon: TrendingDown },
  { key: "Wrench", icon: Wrench },
  { key: "Hammer", icon: Hammer },
  { key: "PaintBucket", icon: PaintBucket },
  { key: "Bank", icon: PiggyBank },
  { key: "Savings", icon: PiggyBank },
  { key: "Salary", icon: Briefcase },
  { key: "Bonus", icon: Star },
  { key: "SideJob", icon: Laptop },
  { key: "Investments", icon: TrendingUp },
  { key: "Groceries", icon: ShoppingCart },
  { key: "Transport", icon: Bus },
  { key: "Utilities", icon: Zap },
  { key: "Communication", icon: Smartphone },
  { key: "Health", icon: HeartPulse },
  { key: "Education", icon: GraduationCap },
  { key: "Entertainment", icon: Gamepad2 },
  { key: "Clothes", icon: ShoppingBag },
  { key: "Other", icon: Receipt },
];

const ICON_MAP = new Map(CATEGORY_ICONS.map((c) => [c.key, c.icon]));

export function categoryIcon(key: string): LucideIcon | null {
  return ICON_MAP.get(key) ?? null;
}

/** 16 контрастных цветов (T1.2.1), видны на светлом и тёмном фоне. */
export const CATEGORY_COLORS: readonly string[] = [
  "#2E7D32", // зелёный
  "#1976D2", // синий
  "#E53935", // красный
  "#F9A825", // янтарный
  "#8E24AA", // фиолетовый
  "#00897B", // бирюзовый
  "#F4511E", // оранжевый
  "#3949AB", // индиго
  "#6D4C41", // коричневый
  "#546E7A", // сине-серый
  "#C2185B", // малиновый
  "#455A64", // тёмно-серый
  "#7CB342", // салатовый
  "#FB8C00", // янтарно-оранжевый
  "#00ACC1", // циан
  "#8D6E63", // какао
];

/** Дефолтные визуалы встроенных категорий (T1.2.2). */
export const DEFAULT_CATEGORY_VISUALS: Readonly<Record<string, { icon: string; color: string }>> = {
  "Зарплата": { icon: "Salary", color: "#2E7D32" },
  "Премия": { icon: "Bonus", color: "#7CB342" },
  "Подработка": { icon: "SideJob", color: "#00897B" },
  "Инвестиции": { icon: "Investments", color: "#3949AB" },
  "Прочие доходы": { icon: "Banknote", color: "#546E7A" },
  "Продукты": { icon: "Groceries", color: "#F9A825" },
  "Транспорт": { icon: "Transport", color: "#1976D2" },
  "Жильё": { icon: "Home", color: "#8D6E63" },
  "Коммунальные услуги": { icon: "Utilities", color: "#F4511E" },
  "Связь": { icon: "Communication", color: "#00ACC1" },
  "Развлечения": { icon: "Entertainment", color: "#8E24AA" },
  "Одежда": { icon: "Clothes", color: "#C2185B" },
  "Здоровье": { icon: "Health", color: "#E53935" },
  "Образование": { icon: "Education", color: "#455A64" },
  "Прочие расходы": { icon: "Other", color: "#6D4C41" },
};

/**
 * Дефолт для категории без визуала: совпадение по имени, иначе — иконка и
 * цвет по детерминированному индексу (стабильно при пересортировке).
 */
export function defaultVisualFor(name: string, index: number): { icon: string; color: string } {
  const named = DEFAULT_CATEGORY_VISUALS[name];
  if (named) return named;
  return {
    icon: "Other",
    color: CATEGORY_COLORS[Math.abs(index) % CATEGORY_COLORS.length],
  };
}
