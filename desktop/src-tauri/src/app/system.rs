//! Сведения о системе: питание (для облегчённого режима), время простоя (установка обновлений, пока компьютером
//! не пользуются) и запрет засыпания на время поиска.

use serde::Serialize;

/// Состояние питания устройства.
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PowerState {
    /// Включён системный режим энергосбережения.
    pub system_saver: bool,
    /// Заряд батареи в процентах; None, если батареи нет или система не сообщает.
    pub battery_percent: Option<u8>,
    /// Подключено ли зарядное устройство; None — неизвестно.
    pub charging: Option<bool>,
}

impl PowerState {
    /// Включена экономия заряда или батарея без зарядки ниже порога (то же правило — `lib/powerPolicy.ts`).
    pub fn energy_saving(&self, threshold: u32) -> bool {
        self.system_saver || (self.charging != Some(true) && self.battery_percent.is_some_and(|p| u32::from(p) < threshold))
    }
}

#[cfg(windows)]
pub fn power_state() -> PowerState {
    use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
    let mut st = SYSTEM_POWER_STATUS::default();
    if unsafe { GetSystemPowerStatus(&mut st) }.is_err() {
        return PowerState::default();
    }
    PowerState {
        // Бит 0 SystemStatusFlag — включена экономия заряда.
        system_saver: st.SystemStatusFlag & 1 == 1,
        // 255 — неизвестно; BatteryFlag 128 — батареи нет.
        battery_percent: (st.BatteryLifePercent <= 100 && st.BatteryFlag & 128 == 0).then_some(st.BatteryLifePercent),
        charging: match st.ACLineStatus {
            1 => Some(true),
            0 => Some(false),
            _ => None,
        },
    }
}

#[cfg(not(windows))]
pub fn power_state() -> PowerState {
    PowerState::default()
}

/// Сколько секунд за компьютером никто не нажимал клавиши и не двигал мышь (по всей системе, не только в приложении).
/// None — система не сообщает. Нужно, чтобы ставить обновление, пока компьютером не пользуются.
#[cfg(windows)]
pub fn idle_seconds() -> Option<u64> {
    use windows::Win32::System::SystemInformation::GetTickCount;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    let mut info = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
    // SAFETY: структура правильного размера живёт до конца вызова.
    if !unsafe { GetLastInputInfo(&mut info) }.as_bool() {
        return None;
    }
    // Счётчики 32-битные и переполняются раз в 49 дней: разница с переносом остаётся верной.
    let now = unsafe { GetTickCount() };
    Some(u64::from(now.wrapping_sub(info.dwTime)) / 1000)
}

#[cfg(not(windows))]
pub fn idle_seconds() -> Option<u64> {
    None
}

/// Не даёт системе усыпить поиск, когда окно закрыто или свёрнуто (сон на Windows).
/// Действует, пока объект жив.
pub struct KeepAwake {
    #[cfg(windows)]
    stop: Option<std::sync::mpsc::Sender<()>>,
}

impl KeepAwake {
    #[cfg(windows)]
    pub fn new() -> Self {
        use windows::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED};
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        // Состояние действует для потока, который его задал, поэтому держим его в своём потоке.
        std::thread::spawn(move || {
            unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) };
            let _ = rx.recv();
            unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
        });
        Self { stop: Some(tx) }
    }

    #[cfg(not(windows))]
    pub fn new() -> Self {
        Self {}
    }
}

impl Default for KeepAwake {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for KeepAwake {
    fn drop(&mut self) {
        #[cfg(windows)]
        if let Some(tx) = self.stop.take() {
            let _ = tx.send(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn energy_saving_follows_system_mode_and_battery() {
        let battery = |p, charging| PowerState { system_saver: false, battery_percent: Some(p), charging };
        assert!(PowerState { system_saver: true, ..Default::default() }.energy_saving(20));
        assert!(battery(19, Some(false)).energy_saving(20));
        assert!(battery(19, None).energy_saving(20));
        assert!(!battery(20, Some(false)).energy_saving(20));
        assert!(!battery(5, Some(true)).energy_saving(20), "на зарядке");
        assert!(!PowerState::default().energy_saving(20), "стационарный компьютер");
    }

    #[test]
    fn keep_awake_can_be_created_and_dropped() {
        let _guard = KeepAwake::new();
        let _ = power_state();
        let _ = idle_seconds();
    }
}
