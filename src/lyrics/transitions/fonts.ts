import "@fontsource/jost/500.css";
import "@fontsource/jost/700.css";
import "@fontsource/jost/800.css";
import "@fontsource/nunito/800.css";
import "@fontsource/nunito/900.css";
import "@fontsource/rubik/900.css";
import "@fontsource/rubik/900-italic.css";
import { clearMetrics } from "./measure";

const FACES = ["500 100px Jost", "700 100px Jost", "800 100px Jost", "800 100px Nunito", "900 100px Nunito", "900 100px Rubik", "italic 900 100px Rubik"];

let ready: Promise<void> | null = null;
let version = 0;
const listeners = new Set<() => void>();

/** Bumped whenever a font finishes loading, so text is measured again. */
export const fontsVersion = () => version;

/** Loads the lettering of the motion styles; text measured before this resolves is measured again after. */
export function ensureFonts(): Promise<void> {
  if (ready || typeof document === "undefined" || !document.fonts) return ready ?? Promise.resolve();
  const bump = () => {
    version++;
    clearMetrics();
    listeners.forEach((l) => l());
  };
  document.fonts.addEventListener("loadingdone", bump);
  ready = Promise.all(FACES.map((f) => document.fonts.load(f).catch(() => [])))
    .then(bump)
    .catch(() => {});
  return ready;
}

export function onFontsChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
