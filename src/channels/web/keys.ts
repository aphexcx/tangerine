import { createHash, randomBytes } from "node:crypto";

export const WIDGET_KEY_PREFIX = "tg_pub_";

export type WidgetBranding = {
  title?: string;
  welcomeMessage?: string;
  color?: string;
  accentColor?: string;
  logoUrl?: string;
  position?: "bottom-right" | "bottom-left";
  launcherText?: string;
  fontSize?: "default" | "large";
  darkMode?: "auto" | "light" | "dark";
  storage?: "memory" | "session";
  legalLinks?: { privacy?: string; terms?: string };
};

export function hashWidgetSecret(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function generateWidgetKey(): { key: string; prefix: string; keyHash: string } {
  const key = `${WIDGET_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { key, prefix: key.slice(0, 12), keyHash: hashWidgetSecret(key) };
}
