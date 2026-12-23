//! Реестр активных фоновых задач (конвертация, экспорт) и кооперативная отмена.

use std::collections::HashMap;
use std::process::{Child, ExitStatus};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager};

/// Ключ задачи экспорта сета в реестре.
pub const EXPORT_TASK_KEY: &str = "__export__";

/// Флаг отмены одной фоновой задачи.
#[derive(Debug, Default)]
pub struct TaskCancel {
  cancelled: AtomicBool,
}

impl TaskCancel {
  pub fn cancel(&self) {
    self.cancelled.store(true, Ordering::SeqCst);
  }

  pub fn is_cancelled(&self) -> bool {
    self.cancelled.load(Ordering::SeqCst)
  }
}

pub type SharedCancel = Arc<TaskCancel>;

/// Реестр активных задач. Хранится в Tauri `State` (`app.manage(TaskRegistry::default())`).
#[derive(Default)]
pub struct TaskRegistry {
  tasks: Mutex<HashMap<String, SharedCancel>>,
}

impl TaskRegistry {
  pub fn register(&self, key: &str) -> SharedCancel {
    let token: SharedCancel = Arc::new(TaskCancel::default());
    if let Ok(mut map) = self.tasks.lock() {
      map.insert(key.to_string(), token.clone());
    }
    token
  }

  pub fn unregister(&self, key: &str) {
    if let Ok(mut map) = self.tasks.lock() {
      map.remove(key);
    }
  }

  /// Выставляет флаг отмены. `true`, если задача с таким ключом ещё активна.
  pub fn cancel(&self, key: &str) -> bool {
    if let Ok(map) = self.tasks.lock() {
      if let Some(token) = map.get(key) {
        token.cancel();
        return true;
      }
    }
    false
  }

  pub fn is_active(&self, key: &str) -> bool {
    self
      .tasks
      .lock()
      .map(|map| map.contains_key(key))
      .unwrap_or(false)
  }
}

/// Регистрация задачи в реестре; при удалении guard'а ключ автоматически
/// освобождается — ветка потока не может «забыть» это сделать.
pub struct TaskRegistration {
  app: AppHandle,
  key: String,
}

impl TaskRegistration {
  pub fn new(app: &AppHandle, key: &str) -> (Self, SharedCancel) {
    let cancel = app.state::<TaskRegistry>().register(key);
    (
      Self {
        app: app.clone(),
        key: key.to_string(),
      },
      cancel,
    )
  }
}

impl Drop for TaskRegistration {
  fn drop(&mut self) {
    self.app.state::<TaskRegistry>().unregister(&self.key);
  }
}

/// Ждёт завершения дочернего процесса, периодически проверяя флаг отмены.
/// При отмене убивает процесс и возвращает `Ok(None)`. `Ok(Some(status))` —
/// процесс завершился сам (статус может быть как успешным, так и нет).
pub fn wait_for_child(child: &mut Child, cancel: &TaskCancel) -> std::io::Result<Option<ExitStatus>> {
  loop {
    if let Some(status) = child.try_wait()? {
      return Ok(Some(status));
    }
    if cancel.is_cancelled() {
      let _ = child.kill();
      let _ = child.wait();
      return Ok(None);
    }
    std::thread::sleep(Duration::from_millis(40));
  }
}
