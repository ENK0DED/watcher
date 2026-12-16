#![deny(clippy::all)]

mod backend;
mod delivery;
#[cfg(any(target_os = "macos", all(test, unix)))]
mod fsevents;
mod tree;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use delivery::{Batch, Listener};
use globset::{Glob, GlobSet, GlobSetBuilder};
use napi::Env;
use napi::bindgen_prelude::*;
use napi_derive::napi;
use notify::event::{ModifyKind, RenameMode};
use notify::{EventKind, RecursiveMode};
use notify_debouncer_full::{Config, DebounceEventResult, DebouncedEvent, Debouncer, NoCache, file_id};

#[napi(object, object_from_js = false)]
#[derive(Debug, Clone)]
pub struct WatchEvent {
  pub path: String,
  #[napi(js_name = "type", ts_type = "'create' | 'update' | 'delete'")]
  pub event_type: &'static str,
}

#[napi(object, object_from_js = false)]
pub struct WatchCallbackResult {
  pub error: Option<Error>,
  pub events: Vec<WatchEvent>,
}

#[derive(Hash, Eq, PartialEq)]
struct Key {
  root: PathBuf,
  identity: file_id::FileId,
  created: Option<std::time::SystemTime>,
  ignore: Vec<String>,
  recursive: bool,
  debounce_ms: u32,
}

type Listeners = Arc<Mutex<HashMap<u64, Listener>>>;
type NativeWatcher = Debouncer<backend::Backend, NoCache>;

struct Group {
  id: u64,
  listeners: Listeners,
  tree: Arc<Mutex<tree::Tree>>,
}

// The environment owns the groups even if JS garbage collects the subscription.
#[derive(Default)]
struct Watchers {
  next_id: u64,
  groups: HashMap<Arc<Key>, Vec<Group>>,
}

impl Watchers {
  fn of(env: &Env) -> Result<&'static mut Self> {
    if let Some(watchers) = env.get_instance_data::<Self>()? {
      return Ok(watchers);
    }
    env.set_instance_data(Self::default(), (), |_| {})?;
    env.get_instance_data::<Self>()?.ok_or_else(|| Error::from_reason("Failed to store watchers"))
  }
}

#[napi]
pub struct NativeSubscription {
  group_id: u64,
  key: Arc<Key>,
  id: u64,
}

#[napi]
impl NativeSubscription {
  #[napi]
  pub fn unsubscribe(&self, env: Env) -> Result<()> {
    let groups = &mut Watchers::of(&env)?.groups;
    if let Some(matching) = groups.get_mut(&self.key)
      && let Some(index) = matching.iter().position(|g| g.id == self.group_id)
    {
      let group = &matching[index];
      let mut listeners = group.listeners.lock().unwrap();
      listeners.remove(&self.id);
      if listeners.is_empty() {
        drop(listeners);
        matching.remove(index);
        if matching.is_empty() {
          groups.remove(&self.key);
        }
      }
    }
    Ok(())
  }

  #[napi]
  pub fn set_referenced(&self, env: Env, referenced: bool) -> Result<()> {
    if let Some(group) = Watchers::of(&env)?.groups.get(&self.key).and_then(|groups| groups.iter().find(|g| g.id == self.group_id))
      && let Some(listener) = group.listeners.lock().unwrap().get_mut(&self.id)
    {
      listener.set_referenced(&env, referenced)?;
    }
    Ok(())
  }
}

/// Build a GlobSet from ignore patterns
fn build_glob_set(patterns: &[String]) -> Result<GlobSet> {
  let mut builder = GlobSetBuilder::new();

  for pattern in patterns {
    let glob = Glob::new(pattern).map_err(|e| Error::new(Status::InvalidArg, format!("Invalid glob pattern '{}': {}", pattern, e)))?;
    builder.add(glob);
  }

  builder.build().map_err(|e| Error::new(Status::GenericFailure, format!("Failed to build glob set: {}", e)))
}

/// Check if a path should be ignored
fn should_ignore(path: &Path, glob_set: &GlobSet, base_path: &Path) -> bool {
  if glob_set.is_empty() {
    return false;
  }

  let Ok(relative) = path.strip_prefix(base_path) else {
    return glob_set.is_match(path);
  };

  // Match the path and each of its parent directories below the base path, both relative and absolute,
  // so that ignoring a directory also ignores everything inside it
  path
    .ancestors()
    .zip(relative.ancestors())
    .take_while(|(_, relative)| !relative.as_os_str().is_empty())
    .any(|(full, relative)| glob_set.is_match(relative) || glob_set.is_match(full))
}

/// Convert a notify event kind to our event type for the path at `path_index`
fn event_kind_to_type(kind: &EventKind, path_index: usize, path: &Path) -> Option<&'static str> {
  match kind {
    EventKind::Create(_) | EventKind::Modify(ModifyKind::Name(RenameMode::To)) => Some("create"),
    EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(RenameMode::From)) => Some("delete"),
    // The debouncer joins both halves of a rename into one event with paths `[from, to]`
    EventKind::Modify(ModifyKind::Name(RenameMode::Both)) => Some(if path_index == 0 { "delete" } else { "create" }),
    // FSEvents can report each side without a tracker or direction. Inspect the
    // entry itself so a dangling symlink is still classified as a destination.
    EventKind::Modify(ModifyKind::Name(RenameMode::Any)) => match path.symlink_metadata() {
      Ok(_) => Some("create"),
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some("delete"),
      Err(_) => Some("update"),
    },
    EventKind::Modify(_) => Some("update"),
    EventKind::Access(_) | EventKind::Any | EventKind::Other => None,
  }
}

// Cache parent decisions only for this batch. Paths can be renamed between batches.
fn collect_events<'a>(batch: &'a [DebouncedEvent], globs: &GlobSet, base: &Path) -> (Vec<(std::time::Instant, WatchEvent)>, bool) {
  let mut needs_rescan = false;
  let mut events = Vec::new();
  let mut removed = std::collections::HashSet::new();
  let mut parents: HashMap<&'a Path, bool> = HashMap::new();
  for item in batch {
    if item.need_rescan() {
      needs_rescan = true;
      continue;
    }
    for (index, path) in item.paths.iter().enumerate() {
      let Some(event_type) = event_kind_to_type(&item.kind, index, path) else { continue };
      if !globs.is_empty() && path != base {
        let ignored_parent = path.parent().is_some_and(|parent| *parents.entry(parent).or_insert_with(|| should_ignore(parent, globs, base)));
        if ignored_parent || globs.is_match(path) || path.strip_prefix(base).is_ok_and(|relative| globs.is_match(relative)) {
          continue;
        }
      }
      // A move can arrive via both the parent and a shallow child watch.
      if event_type == "delete" && !removed.insert(path) {
        continue;
      }
      if event_type == "create" {
        removed.remove(path);
      }
      events.push((item.time, WatchEvent { path: dunce::simplified(path).to_string_lossy().into_owned(), event_type }));
    }
  }
  (events, needs_rescan)
}

fn report(listeners: &Listeners, message: &str) {
  for listener in listeners.lock().unwrap().values() {
    listener.send(Batch::Error(message.to_owned()));
  }
}

fn install(key: &Arc<Key>, globs: &Arc<GlobSet>, tree: &Arc<Mutex<tree::Tree>>, subscribers: &Listeners) -> Result<()> {
  // Retired streams can still drain raw events after a restart. Only the
  // installed stream's activity should determine whether the group can share.
  let activity = backend::Activity::default();
  let weak = Arc::downgrade(tree);
  let settings = key.clone();
  let filter = globs.clone();
  let listeners = subscribers.clone();
  let timeout = Duration::from_millis(key.debounce_ms.into());
  let tick = (timeout / 4).min(Duration::from_millis(100));
  let pending = activity.clone();
  #[cfg(target_os = "macos")]
  let started = std::time::SystemTime::now();
  let handler = move |result: DebounceEventResult| {
    let mut batch = match result {
      Ok(batch) => batch,
      Err(errors) => {
        report(&listeners, &errors.iter().map(ToString::to_string).collect::<Vec<_>>().join("; "));
        return;
      }
    };
    // A raw event arriving during registration belongs to a later batch.
    let delivery = std::time::Instant::now();
    let Some(tree) = weak.upgrade() else { return };
    // A recursive inotify walk only adds missing watches. It cannot remove
    // directories moved outside the root during overflow. Replace the whole
    // stream: unwatching a large tree can itself overflow the old queue with
    // IN_IGNORED events. Debouncer drops are nonblocking, even on this thread.
    let restart =
      cfg!(any(target_os = "linux", target_os = "android")) && settings.recursive && filter.is_empty() && batch.iter().any(|event| event.need_rescan());
    let refreshed = if restart {
      install(&settings, &filter, &tree, &listeners).map_err(|error| error.to_string())
    } else {
      tree.lock().unwrap().refresh(&settings, &filter, &mut batch).map_err(|error| error.to_string())
    };
    if let Err(error) = refreshed {
      *pending.lock().unwrap() = backend::Window::Incomplete;
      report(&listeners, &format!("Failed to update directory watches: {error}. Unsubscribe before subscribing again, then rescan the watched directory."));
    }
    pending.lock().unwrap().delivered(delivery, timeout, tick);
    #[cfg(target_os = "macos")]
    fsevents::normalize(&mut batch, started);
    let (events, rescan) = collect_events(&batch, &filter, &settings.root);
    if rescan {
      report(&listeners, "File system events may have been lost. Rescan the watched directory.");
    }
    let listeners = listeners.lock().unwrap();
    let mut subscribers = listeners.values();
    let Some(last) = subscribers.next() else { return };
    for listener in subscribers {
      // Do not replay an earlier subscriber's pending changes to a new one.
      let changes: Vec<_> = events.iter().filter(|(time, _)| *time >= listener.since).map(|(_, event)| event.clone()).collect();
      if !changes.is_empty() {
        listener.send(Batch::Changes(changes));
      }
    }
    // Move the original strings into the last queue. A single listener never clones them.
    let changes: Vec<_> = events.into_iter().filter(|(time, _)| *time >= last.since).map(|(_, event)| event).collect();
    if !changes.is_empty() {
      last.send(Batch::Changes(changes));
    }
  };
  // A sleeping debouncer only checks for shutdown on its next tick.
  let config = Config::default().with_timeout(timeout).with_tick_rate(tick);
  let (watcher, native) = backend::create(
    config,
    handler,
    activity.clone(),
    #[cfg(any(target_os = "linux", target_os = "android"))]
    tree::registration(tree, key, globs)?,
  )
  .map_err(|e| Error::from_reason(format!("Failed to create watcher: {e}")))?;
  let mut tree = tree.lock().unwrap();
  tree
    .install(watcher, native, key, globs, |error| {
      *activity.lock().unwrap() = backend::Window::Incomplete;
      report(subscribers, &format!("Failed to watch a subdirectory: {error}"));
    })
    .map_err(|e| Error::from_reason(format!("Failed to watch directory: {e}")))?;
  tree.activity = activity;
  Ok(())
}

#[napi]
pub fn watch(
  env: Env,
  directory: PathBuf,
  callback: Function<Vec<WatchCallbackResult>, ()>,
  mut ignore: Vec<String>,
  recursive: bool,
  debounce_ms: u32,
) -> Result<NativeSubscription> {
  if directory.as_os_str().is_empty() {
    return Err(Error::new(Status::InvalidArg, "Directory path cannot be empty"));
  }
  if debounce_ms == 0 {
    return Err(Error::new(Status::InvalidArg, "debounceMs must be positive"));
  }
  let root = dunce::canonicalize(&directory).map_err(|e| {
    if e.kind() == std::io::ErrorKind::NotFound {
      Error::new(Status::InvalidArg, format!("Directory does not exist: {}", directory.display()))
    } else {
      Error::from_reason(format!("Failed to canonicalize path: {e}"))
    }
  })?;
  let metadata = root.metadata()?;
  if !metadata.is_dir() {
    return Err(Error::new(Status::InvalidArg, format!("Path is not a directory: {}", directory.display())));
  }
  ignore.sort_unstable();
  ignore.dedup();
  // A directory may have been replaced while the original watch remains
  // open. Birth time also distinguishes reused inode numbers where supported.
  let identity = file_id::get_file_id(&root)?;
  let created = metadata.created().ok();
  let key = Arc::new(Key { root, identity, created, ignore, recursive, debounce_ms });
  let listener = Listener::new(callback)?;
  let watchers = Watchers::of(&env)?;
  let id = watchers.next_id;
  watchers.next_id += 1;
  // A debouncer can merge a later edit or rename into an older event,
  // preserving its timestamp. Join only after the previous window has drained.
  let group_id = if let Some(group) = watchers.groups.get(&key).and_then(|groups| groups.last())
    && group.tree.try_lock().is_ok_and(|tree| tree.activity.lock().unwrap().can_share())
  {
    group.listeners.lock().unwrap().insert(id, listener);
    group.id
  } else {
    let listeners = Arc::new(Mutex::new(HashMap::from([(id, listener)])));
    let globs = Arc::new(build_glob_set(&key.ignore)?);
    let tree = Arc::new(Mutex::new(tree::Tree::new(&key)?));
    install(&key, &globs, &tree, &listeners)?;
    watchers.groups.entry(key.clone()).or_default().push(Group { id, listeners, tree });
    id
  };
  Ok(NativeSubscription { id, key, group_id })
}

#[cfg(test)]
mod tests {
  use super::*;
  use notify::Event;
  use notify::event::{CreateKind, Flag};
  use std::time::Instant;

  #[test]
  fn distinguishes_unpaired_rename_events() {
    let kind = EventKind::Modify(ModifyKind::Name(RenameMode::Any));
    assert_eq!(event_kind_to_type(&kind, 0, Path::new("Cargo.toml")), Some("create"));
    assert_eq!(event_kind_to_type(&kind, 0, Path::new("missing-rename-source")), Some("delete"));
  }

  #[test]
  fn reports_pathless_rescan_without_losing_other_events() {
    let now = Instant::now();
    let rescan = Event::new(EventKind::Other).set_flag(Flag::Rescan);
    let create = Event::new(EventKind::Create(CreateKind::File)).add_path("root/file".into());
    let batch = vec![DebouncedEvent::new(rescan, now), DebouncedEvent::new(create, now)];
    let (events, needs_rescan) = collect_events(&batch, &GlobSet::empty(), Path::new("root"));
    assert!(needs_rescan);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].1.event_type, "create");
  }
}
