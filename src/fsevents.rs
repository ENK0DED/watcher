//! FSEvents can carry ItemCreated forward on a later modification or rename.
//! Notify expands the flags into separate events, create first. The debouncer
//! retains rename events but folds a following data change into the create.

use notify::EventKind;
use notify::event::{CreateKind, ModifyKind, RemoveKind, RenameMode};
use notify_debouncer_full::DebouncedEvent;
use std::collections::HashSet;
use std::os::unix::fs::MetadataExt;
use std::time::SystemTime;

pub fn normalize(batch: &mut Vec<DebouncedEvent>, started: SystemTime) {
  let renamed: HashSet<_> = batch
    .iter()
    .filter(|event| matches!(event.kind, EventKind::Modify(ModifyKind::Name(RenameMode::Any))))
    .flat_map(|event| event.paths.iter().cloned())
    .collect();
  batch.retain_mut(|event| {
    let EventKind::Create(kind) = event.kind else { return true };
    let Some(path) = event.paths.first() else { return true };
    // Let the undirected rename report the current state of both endpoints.
    if renamed.contains(path) {
      return false;
    }
    if kind == CreateKind::File {
      match path.symlink_metadata() {
        // A newly linked name can point to an older inode. Leave links and
        // filesystems without a birth time to the native classification.
        Ok(metadata) if metadata.is_file() && metadata.nlink() == 1 => {
          if metadata.created().is_ok_and(|birth| birth < started) && metadata.modified().is_ok_and(|write| write >= started) {
            event.event.kind = EventKind::Modify(ModifyKind::Any);
          }
        }
        // The corresponding rename or removal can fall in the next batch.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => event.event.kind = EventKind::Remove(RemoveKind::File),
        _ => {}
      }
    }
    true
  });
}

#[cfg(test)]
mod tests {
  use super::*;
  use notify::Event;
  use std::path::Path;
  use std::time::{Duration, Instant};

  fn event(kind: EventKind, path: &Path) -> DebouncedEvent {
    DebouncedEvent::new(Event::new(kind).add_path(path.to_owned()), Instant::now())
  }

  #[test]
  fn stale_creates_do_not_precede_either_side_of_a_rename() {
    let from = Path::new("missing-rename-source");
    let to = Path::new("src");
    let create = EventKind::Create(CreateKind::Folder);
    let rename = EventKind::Modify(ModifyKind::Name(RenameMode::Any));
    let mut batch = vec![event(create, from), event(rename, from), event(create, to), event(rename, to)];
    normalize(&mut batch, SystemTime::now());
    let (events, _) = crate::collect_events(&batch, &globset::GlobSet::empty(), Path::new("."));
    assert_eq!(
      events.iter().map(|(_, event)| (event.path.as_str(), event.event_type)).collect::<Vec<_>>(),
      [("missing-rename-source", "delete"), ("src", "create")]
    );
  }

  #[test]
  fn distinguishes_an_existing_file_write_from_a_new_file_or_link() {
    let path = std::env::temp_dir().join(format!("watcher-fsevents-{}", std::process::id()));
    let link = path.with_extension("link");
    let file = std::fs::File::create_new(&path).unwrap();
    let started = SystemTime::now() + Duration::from_secs(2);
    file.set_modified(started + Duration::from_secs(1)).unwrap();
    let create = EventKind::Create(CreateKind::File);
    let mut batch = vec![event(create, &path)];
    normalize(&mut batch, SystemTime::UNIX_EPOCH);
    assert_eq!(batch[0].kind, create);
    normalize(&mut batch, started);
    if file.metadata().unwrap().created().is_ok() {
      assert_eq!(batch[0].kind, EventKind::Modify(ModifyKind::Any));
    } else {
      assert_eq!(batch[0].kind, create);
    }
    std::fs::hard_link(&path, &link).unwrap();
    let mut batch = vec![event(create, &link)];
    normalize(&mut batch, started);
    assert_eq!(batch[0].kind, create);
    std::fs::remove_file(link).unwrap();
    std::fs::remove_file(&path).unwrap();
    let mut batch = vec![event(create, &path)];
    normalize(&mut batch, started);
    assert_eq!(batch[0].kind, EventKind::Remove(RemoveKind::File));
  }
}
