// Заставка при запуске, как у Discord и Steam: «Проверяем обновления…». Нашлось обновление — скачивается и ставится,
// приложение откроется уже новой версией; нет — сразу открывается приложение. Работает в отдельном небольшом окне
// (`splash`), этапы присылает ядро событием `launch-update`.

import { useEffect, useState } from "react";
import appIcon from "../assets/app-icon.png";
import { api } from "../api";
import { on } from "../api/backend";
import type { LaunchStage } from "../api/types";
import { bytes } from "../lib/format";
import { resolveLanguage, setLanguage, systemLanguage } from "../lib/i18n";

export function splashText(s: LaunchStage): { title: string; hint: string | null } {
  switch (s.stage) {
    case "checking":
      return { title: "Проверяем обновления…", hint: null };
    case "downloading":
      return { title: `Скачиваем версию ${s.version}…`, hint: s.size ? `Размер: ${bytes(s.size)}` : null };
    case "installing":
      return { title: `Устанавливаем версию ${s.version}…`, hint: "Customers откроется сам" };
    case "opening":
      return { title: "Запускаем…", hint: null };
  }
}

export function Splash() {
  const [stage, setStage] = useState<LaunchStage>({ stage: "checking" });
  const [skipping, setSkipping] = useState(false);
  useEffect(() => {
    let off: (() => void) | null = null;
    let alive = true;
    void on<LaunchStage>("launch-update", setStage).then((f) => { if (alive) off = f; else f(); });
    // Окно могло открыться позже первого события: спрашиваем текущий этап.
    void api.launchState().then((s) => { if (alive && s) setStage(s); }).catch(() => {});
    void api.devicePrefs().then((d) => setLanguage(resolveLanguage(d.language, systemLanguage()))).catch(() => {});
    return () => { alive = false; off?.(); };
  }, []);
  const { title, hint } = splashText(stage);
  // Во время установки отменять уже нечего: установщик запущен.
  const canSkip = !skipping && (stage.stage === "checking" || stage.stage === "downloading");
  const skip = () => {
    setSkipping(true);
    void api.launchSkip().catch(() => setSkipping(false));
  };
  return (
    <main className="splash" data-tauri-drag-region>
      <img className="splash-logo" src={appIcon} width={88} height={88} alt="" aria-hidden="true" draggable={false} data-tauri-drag-region />
      <h1 className="splash-name" data-tauri-drag-region>Customers</h1>
      <div className="splash-status" role="status" aria-live="polite">
        <div className="splash-bar" aria-hidden="true"><span /></div>
        <p className="splash-title">{title}</p>
        <p className="splash-hint">{hint ?? " "}</p>
      </div>
      <button type="button" className="splash-skip" onClick={skip} disabled={!canSkip} style={{ visibility: stage.stage === "checking" || stage.stage === "downloading" ? "visible" : "hidden" }}>
        Запустить без обновления
      </button>
    </main>
  );
}
