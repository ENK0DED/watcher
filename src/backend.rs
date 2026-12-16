use notify::{Event, EventHandler, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use notify_debouncer_full::{Config, DebounceEventHandler, Debouncer, NoCache, new_debouncer_opt};
use std::cell::Cell;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub type Native = Arc<Mutex<RecommendedWatcher>>;
pub type Activity = Arc<Mutex<Window>>;

#[derive(Default)]
pub enum Window {
  #[default]
  Idle,
  Pending(Instant),
  QuietUntil(Instant),
  // New subscribers must retry any registrations that previously failed.
  Incomplete,
}

impl Window {
  pub fn delivered(&mut self, started: Instant, timeout: Duration, tick: Duration) {
    // A write folded into a create can arrive less than one timeout before
    // delivery, with no second callback. Give any distinct pending changes
    // one more tick after expiry, then permit sharing without another event.
    if let Self::Pending(last) = *self
      && last <= started
    {
      *self = if started.duration_since(last) >= timeout { Self::Idle } else { Self::QuietUntil(Instant::now() + timeout + tick) };
    }
  }

  pub fn can_share(&self) -> bool {
    match self {
      Self::Idle => true,
      Self::Pending(_) | Self::Incomplete => false,
      Self::QuietUntil(until) => Instant::now() >= *until,
    }
  }
}

pub struct Backend(Native);

struct Context {
  activity: Activity,
  #[cfg(any(target_os = "linux", target_os = "android"))]
  early: Option<std::sync::mpsc::SyncSender<std::path::PathBuf>>,
  native: Option<Native>,
}

// new_debouncer_opt constructs its Watcher synchronously via Watcher::new,
// which accepts no caller state. Hand off this one constructor's context on
// its calling thread. No callback or worker accesses this slot.
thread_local! {
  static CONSTRUCTOR: Cell<Option<Context>> = const { Cell::new(None) };
}

pub fn create(
  config: Config,
  handler: impl DebounceEventHandler,
  activity: Activity,
  #[cfg(any(target_os = "linux", target_os = "android"))] early: Option<std::sync::mpsc::SyncSender<std::path::PathBuf>>,
) -> notify::Result<(Debouncer<Backend, NoCache>, Native)> {
  CONSTRUCTOR.set(Some(Context {
    activity,
    #[cfg(any(target_os = "linux", target_os = "android"))]
    early,
    native: None,
  }));
  let result = new_debouncer_opt(config, handler, NoCache);
  let context = CONSTRUCTOR.take();
  Ok((result?, context.unwrap().native.unwrap()))
}

impl Watcher for Backend {
  fn new<F: EventHandler>(mut handler: F, config: notify::Config) -> notify::Result<Self> {
    let mut context = CONSTRUCTOR.take().unwrap();
    let activity = context.activity.clone();
    #[cfg(any(target_os = "linux", target_os = "android"))]
    let early = context.early.take();
    let watcher = RecommendedWatcher::new(
      move |result: notify::Result<Event>| {
        if let Ok(event) = &result {
          #[cfg(any(target_os = "linux", target_os = "android"))]
          {
            use notify::event::{ModifyKind, RenameMode};
            // Shallow watches also receive MOVE_SELF and DELETE_SELF. Only
            // forward the parent's notification for each of those operations.
            if matches!(event.kind, EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_)))
              && let Some(len) = event.user_data()
              && event.paths.first().is_some_and(|path| path.as_os_str().len() as u64 == len)
            {
              return;
            }
            if let Some(tx) = &early
              && matches!(event.kind, EventKind::Create(_) | EventKind::Modify(ModifyKind::Name(RenameMode::To)))
              && let Some(path) = event.paths.first()
            {
              // Never wait on the registration worker from the inotify thread.
              let _ = tx.try_send(path.clone());
            }
          }
          if !matches!(event.kind, EventKind::Access(_)) {
            let mut last = activity.lock().unwrap();
            handler.handle_event(result);
            if !matches!(*last, Window::Incomplete) {
              *last = Window::Pending(Instant::now());
            }
            return;
          }
        } else {
          *activity.lock().unwrap() = Window::Incomplete;
        }
        handler.handle_event(result);
      },
      config,
    )?;
    let native = Arc::new(Mutex::new(watcher));
    context.native = Some(native.clone());
    CONSTRUCTOR.set(Some(context));
    Ok(Self(native))
  }

  fn watch(&mut self, path: &Path, mode: RecursiveMode) -> notify::Result<()> {
    self.0.lock().unwrap().watch(path, mode)
  }

  fn unwatch(&mut self, path: &Path) -> notify::Result<()> {
    self.0.lock().unwrap().unwatch(path)
  }

  fn watched_paths(&self) -> notify::Result<Vec<notify::WatchedPath>> {
    self.0.lock().unwrap().watched_paths()
  }

  fn kind() -> notify::WatcherKind {
    RecommendedWatcher::kind()
  }
}
