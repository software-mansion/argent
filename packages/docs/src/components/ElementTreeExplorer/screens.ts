import contacts from "./screens/contacts.json";
import settings from "./screens/settings.json";

export type Frame = { x: number; y: number; width: number; height: number };

export type TreeLine = { text: string; role: string; label?: string; frame?: Frame };

export type Screen = {
  app: string;
  source: string;
  image: { src: string; width: number; height: number };
  lines: TreeLine[];
};

export const SCREENS: Screen[] = [settings, contacts];
