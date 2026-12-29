// Сочетания с Ctrl в любой раскладке: в русской, украинской, греческой и других нелатинских раскладках `e.key` — это
// местная буква («л» вместо «k»), поэтому клавиша узнаётся ещё и по месту на клавиатуре (`e.code`).

type KeyLike = Pick<KeyboardEvent, "key" | "code" | "shiftKey" | "altKey">;

/** Знаки, у которых есть своё действие с Ctrl: их место в чужой раскладке не занимает другое сочетание. */
const ZOOM = new Set(["-", "_", "=", "+"]);

/**
 * Нажата ли клавиша `char` (латинская буква или знак в нижнем регистре), стоящая в английской раскладке на месте `code`.
 * В латинских раскладках (AZERTY, QWERTZ, Dvorak) буква решает сама: там клавиша подписана иначе, чем в английской.
 */
export function isHotkey(e: KeyLike, char: string, code: string): boolean {
  const key = e.key.toLowerCase();
  if (key === char) return true;
  if (e.shiftKey || e.altKey || e.code !== code) return false;
  return !/^[a-z]$/.test(key) && !ZOOM.has(key);
}
