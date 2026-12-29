import type { TileScreen } from "../lib/tiles";
import { openSettings } from "../state/store";
import { Button, EmptyState } from "../ui/kit";

/** Все плитки экрана скрыты в настройках: пустой экран объясняет, где их вернуть. */
export function TilesHidden({ screen }: { screen: TileScreen }) {
  return <EmptyState icon="palette" title="Все плитки скрыты" action={<Button onClick={() => openSettings("appearance", screen)}>Настроить плитки</Button>}>Выберите, что показывать на этом экране.</EmptyState>;
}
