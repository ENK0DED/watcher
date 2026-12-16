use crate::{GlobSet, Key, NativeWatcher, RecursiveMode};
#[cfg(any(target_os = "linux", target_os = "android"))]
pub use inotify::registration;
use notify_debouncer_full::DebouncedEvent;

pub struct Tree {
  pub activity: crate::backend::Activity,
  watcher: Option<NativeWatcher>,
  #[cfg(any(target_os = "linux", target_os = "android"))]
  native: Option<crate::backend::Native>,
  #[cfg(any(target_os = "linux", target_os = "android"))]
  directories: std::collections::BTreeSet<std::path::PathBuf>,
  #[cfg(any(target_os = "linux", target_os = "android"))]
  prune: GlobSet,
  #[cfg(any(target_os = "linux", target_os = "android"))]
  early: std::collections::BTreeMap<std::path::PathBuf, (std::time::Instant, Vec<DebouncedEvent>)>,
}

impl Tree {
  pub fn new(_key: &Key) -> napi::Result<Self> {
    Ok(Self {
      activity: Default::default(),
      watcher: None,
      #[cfg(any(target_os = "linux", target_os = "android"))]
      native: None,
      #[cfg(any(target_os = "linux", target_os = "android"))]
      directories: Default::default(),
      #[cfg(any(target_os = "linux", target_os = "android"))]
      early: Default::default(),
      #[cfg(any(target_os = "linux", target_os = "android"))]
      prune: crate::build_glob_set(&_key.ignore.iter().filter_map(|s| s.strip_suffix("/**").map(str::to_owned)).collect::<Vec<_>>())?,
    })
  }

  pub fn install(
    &mut self,
    mut watcher: NativeWatcher,
    _native: crate::backend::Native,
    key: &Key,
    globs: &GlobSet,
    _on_partial: impl FnOnce(notify::Error),
  ) -> notify::Result<()> {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    if key.recursive && !globs.is_empty() {
      // Only the subscription root belongs in the debouncer. Its remove_root
      // scans every root, making a subtree removal quadratic for shallow watches.
      watcher.watch(&key.root, RecursiveMode::NonRecursive)?;
      self.watcher = Some(watcher);
      self.native = Some(_native);
      if let Err(error) = self.extend(&key.root, key, globs, None) {
        if matches!(error.kind, notify::ErrorKind::MaxFilesWatch) {
          return Err(error);
        }
        _on_partial(error);
      }
      return Ok(());
    }
    let _ = globs;
    let mode = if key.recursive { RecursiveMode::Recursive } else { RecursiveMode::NonRecursive };
    if let Err(error) = watcher.watch(&key.root, mode) {
      // During overflow recovery, both streams briefly watch the same tree.
      // If the quota cannot cover that overlap, release the old registrations
      // synchronously and retry on the fresh stream. Initial setup still throws.
      if !matches!(error.kind, notify::ErrorKind::MaxFilesWatch) {
        return Err(error);
      }
      let Some(previous) = &mut self.watcher else { return Err(error) };
      previous.unwatch(&key.root)?;
      watcher.watch(&key.root, mode)?;
    }
    self.watcher = Some(watcher);
    Ok(())
  }

  // FSEvents and ReadDirectoryChangesW each cover the tree with one native stream.
  #[cfg(not(any(target_os = "linux", target_os = "android")))]
  pub fn refresh(&mut self, _: &Key, _: &GlobSet, _: &mut Vec<DebouncedEvent>) -> notify::Result<()> {
    Ok(())
  }
}

// inotify needs one registration per directory. A recursive notify registration
// cannot exclude descendants, so filtered trees use explicit, shallow watches.
#[cfg(any(target_os = "linux", target_os = "android"))]
mod inotify {
  use super::*;
  use crate::{event_kind_to_type, should_ignore};
  use notify::event::{CreateKind, ModifyKind};
  use notify::{Error, Event, EventKind, WatchPathConfig, Watcher};
  use std::collections::{BTreeMap, HashSet};
  use std::path::{Path, PathBuf};
  use std::sync::mpsc::{SyncSender, sync_channel};
  use std::sync::{Arc, Mutex};
  use std::time::Instant;
  use walkdir::WalkDir;

  const MAX_EARLY_DIRS: usize = 256;

  pub fn registration(tree: &Arc<Mutex<Tree>>, key: &Arc<Key>, globs: &Arc<GlobSet>) -> napi::Result<Option<SyncSender<PathBuf>>> {
    if !key.recursive || globs.is_empty() {
      return Ok(None);
    }
    let (tx, rx) = sync_channel::<PathBuf>(MAX_EARLY_DIRS);
    let weak = Arc::downgrade(tree);
    let key = key.clone();
    let globs = globs.clone();
    std::thread::Builder::new()
      .name("watcher-registration".into())
      .spawn(move || {
        for path in rx {
          let Some(tree) = weak.upgrade() else { break };
          let mut tree = tree.lock().unwrap();
          if should_ignore(&path, &globs, &key.root) || !path.is_dir() {
            continue;
          }
          // An atomic exchange can be coalesced to only one destination.
          // Expire unclaimed snapshots so they cannot fill the worker queue.
          if tree.early.len() >= MAX_EARLY_DIRS {
            let lifetime = std::time::Duration::from_millis(u64::from(key.debounce_ms) * 2);
            tree.early.retain(|_, (time, _)| time.elapsed() < lifetime);
          }
          if tree.early.len() >= MAX_EARLY_DIRS {
            continue;
          }
          if tree.directories.contains(&path) {
            // A swap can replace a directory before the debouncer reports
            // either half. Check the actual registration before trusting it.
            if tree.watcher.as_ref().unwrap().watched_paths().is_ok_and(|paths| paths.iter().any(|entry| entry.path == path)) {
              continue;
            }
            tree.forget(&path);
          }
          // Snapshot only children present at registration. Subsequent
          // creates will arrive through the native watch on their own tick.
          let mut children = Vec::new();
          if tree.extend(&path, &key, &globs, Some(&mut children)).is_ok()
            && tree.directories.contains(&path)
            && children.len() + tree.early.values().map(|(_, entries)| entries.len()).sum::<usize>() <= crate::delivery::MAX_EVENTS
          {
            tree.early.insert(path, (Instant::now(), children));
          }
        }
      })
      .map_err(|e| napi::Error::from_reason(format!("Failed to start directory registration: {e}")))?;
    Ok(Some(tx))
  }

  impl Tree {
    pub(super) fn extend(&mut self, start: &Path, key: &Key, globs: &GlobSet, mut discovered: Option<&mut Vec<DebouncedEvent>>) -> notify::Result<()> {
      let mut failure = None;
      let mut entries = WalkDir::new(start).follow_links(true).into_iter();
      while let Some(entry) = entries.next() {
        let entry = match entry {
          Ok(entry) => entry,
          Err(e) if e.loop_ancestor().is_some() || e.io_error().is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound) => continue,
          Err(e) if e.path().is_some_and(|path| path.is_symlink() || should_ignore(path, globs, &key.root)) => continue,
          Err(e) => {
            failure.get_or_insert_with(|| Error::io(e.into()));
            continue;
          }
        };
        let path = entry.path();
        let directory = entry.file_type().is_dir();
        if !directory && discovered.is_none() {
          continue;
        }
        if path != key.root && should_ignore(path, globs, &key.root) {
          if directory {
            entries.skip_current_dir();
          }
          continue;
        }
        if directory {
          // A symlink back to an ancestor must never install a second watch
          // for that ancestor, including when a walk starts at the link.
          if entry.path_is_symlink() && path.canonicalize().is_ok_and(|target| path.starts_with(&target) || should_ignore(&target, globs, &key.root)) {
            entries.skip_current_dir();
            continue;
          }
          // A trailing /** ignores all children but still allows events on the directory itself.
          if path != key.root && (self.prune.is_match(path) || path.strip_prefix(&key.root).is_ok_and(|relative| self.prune.is_match(relative))) {
            entries.skip_current_dir();
          } else if path != key.root && !self.directories.contains(path) {
            let config = WatchPathConfig::new(RecursiveMode::NonRecursive).with_user_data(path.as_os_str().len() as u64);
            if let Err(e) = self.native.as_ref().unwrap().lock().unwrap().watch_with(path, config) {
              // A global resource limit takes precedence over any earlier
              // per-entry errors. Subsequent watches would fail as well.
              if matches!(e.kind, notify::ErrorKind::MaxFilesWatch) {
                return Err(e);
              }
              entries.skip_current_dir();
              if path.exists() && !path.is_symlink() {
                failure.get_or_insert(e);
              }
              continue;
            }
            self.directories.insert(path.to_owned());
          }
        }
        // A newly created directory may already have children by the time the
        // debounced create reaches us. Report the entries found while registering it.
        if entry.depth() > 0
          && let Some(batch) = discovered.as_deref_mut()
        {
          let kind = if directory { CreateKind::Folder } else { CreateKind::File };
          batch.push(DebouncedEvent::new(Event::new(EventKind::Create(kind)).add_path(entry.into_path()), Instant::now()));
        }
      }
      failure.map_or(Ok(()), Err)
    }

    fn forget(&mut self, root: &Path) {
      // notify removes the entire subtree on MOVED_FROM or DELETE.
      let removed: Vec<_> = self.directories.range(root.to_owned()..).take_while(|path| path.starts_with(root)).cloned().collect();
      for path in removed {
        self.early.remove(&path);
        self.directories.remove(&path);
      }
    }

    pub fn refresh(&mut self, key: &Key, globs: &GlobSet, batch: &mut Vec<DebouncedEvent>) -> notify::Result<()> {
      if !key.recursive || globs.is_empty() {
        return Ok(());
      }
      if batch.iter().any(|event| event.need_rescan()) {
        let mut native = self.native.as_ref().unwrap().lock().unwrap();
        for entry in native.watched_paths()? {
          if entry.path != key.root
            && let Err(error) = native.unwatch(&entry.path)
            && !matches!(error.kind, notify::ErrorKind::WatchNotFound)
          {
            return Err(error);
          }
        }
        drop(native);
        self.directories.clear();
        self.early.clear();
        return self.extend(&key.root, key, globs, None);
      }
      let mut candidates = BTreeMap::new();
      let mut reconcile = false;
      for event in batch.iter() {
        if !matches!(event.kind, EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_))) {
          continue;
        }
        for (index, path) in event.paths.iter().enumerate() {
          if path == &key.root {
            continue;
          }
          reconcile |= self.directories.contains(path);
          if event_kind_to_type(&event.kind, index, path) == Some("create")
            && (!matches!(event.kind, EventKind::Create(CreateKind::File)) || path.is_symlink())
            && !should_ignore(path, globs, &key.root)
          {
            candidates.insert(path.clone(), event.time);
          }
        }
      }
      // The debouncer can omit intermediate paths or one side of an atomic
      // exchange. Retire *all* missing watches before extending any destination.
      if reconcile || !candidates.is_empty() && !self.early.is_empty() {
        let active: HashSet<_> = self.watcher.as_ref().unwrap().watched_paths()?.into_iter().map(|watch| watch.path).collect();
        let mut stale = Vec::<PathBuf>::new();
        for path in &self.directories {
          if !active.contains(path) && !stale.last().is_some_and(|parent| path.starts_with(parent)) {
            stale.push(path.clone());
          }
        }
        for path in stale {
          self.forget(&path);
          candidates.entry(path).or_insert(batch[0].time);
        }
      }
      let mut failure = None;
      let mut discovered = Vec::new();
      for (path, time) in candidates {
        let from = discovered.len();
        if let Some((_, children)) = self.early.remove(&path) {
          discovered.extend(children);
        } else if path.is_dir()
          && let Err(error) = self.extend(&path, key, globs, Some(&mut discovered))
        {
          if matches!(error.kind, notify::ErrorKind::MaxFilesWatch) {
            return Err(error);
          }
          failure.get_or_insert(error);
        }
        for child in &mut discovered[from..] {
          child.time = time;
        }
      }
      if discovered.is_empty() {
        return failure.map_or(Ok(()), Err);
      }
      // An early registration can report a child before the scan sees it.
      let mut seen: HashSet<_> = batch.iter().flat_map(|event| event.paths.iter().cloned()).collect();
      discovered.retain(|event| seen.insert(event.paths[0].clone()));
      if batch.len() + discovered.len() > crate::delivery::MAX_EVENTS {
        // Keep real rename events even when the moved subtree is larger
        // than the JS queue. Let the caller reconcile the synthetic entries.
        batch.push(DebouncedEvent::new(Event::new(EventKind::Other).set_flag(notify::event::Flag::Rescan), Instant::now()));
      } else {
        batch.extend(discovered);
      }
      failure.map_or(Ok(()), Err)
    }
  }
}
