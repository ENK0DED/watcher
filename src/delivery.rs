use std::sync::{Arc, Mutex};
use std::time::Instant;

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};

use crate::{WatchCallbackResult, WatchEvent};

const MAX_BATCHES: usize = 16;
pub(crate) const MAX_EVENTS: usize = 16_384;

#[derive(Default)]
struct Pending {
  batches: Vec<Batch>,
  count: usize,
  overflow: bool,
}

impl Pending {
  fn push(&mut self, batch: Batch) {
    if self.overflow {
      return;
    }
    let count = match &batch {
      Batch::Changes(events) => events.len(),
      Batch::Error(_) => 0,
    };
    if self.batches.len() >= MAX_BATCHES || self.count + count > MAX_EVENTS {
      self.overflow = true;
      self.batches.push(Batch::Error("Watcher queue overflow. Rescan the watched directory.".into()));
    } else {
      self.count += count;
      self.batches.push(batch);
    }
  }
}

pub struct Listener {
  pub since: Instant,
  pending: Arc<Mutex<Pending>>,
  wake: ThreadsafeFunction<(), (), Vec<WatchCallbackResult>, Status, false, false, 1>,
}

impl Listener {
  pub fn new(callback: Function<Vec<WatchCallbackResult>, ()>) -> Result<Self> {
    let pending = Arc::new(Mutex::new(Pending::default()));
    let queue = pending.clone();
    // Only the empty-to-nonempty transition posts a wakeup. Drain on the JS thread,
    // so even a final overflow is reported without waiting for another file change.
    let wake = callback.build_threadsafe_function::<()>().max_queue_size::<1>().build_callback(move |_| {
      let pending = std::mem::take(&mut *queue.lock().unwrap());
      Ok(
        pending
          .batches
          .into_iter()
          .map(|batch| match batch {
            Batch::Error(message) => WatchCallbackResult { error: Some(Error::from_reason(message)), events: vec![] },
            Batch::Changes(events) => WatchCallbackResult { error: None, events },
          })
          .collect::<Vec<_>>(),
      )
    })?;
    Ok(Self { since: Instant::now(), pending, wake })
  }

  pub fn send(&self, batch: Batch) {
    let mut pending = self.pending.lock().unwrap();
    let idle = pending.batches.is_empty();
    pending.push(batch);
    if idle && self.wake.call((), ThreadsafeFunctionCallMode::NonBlocking) != Status::Ok {
      // The environment is closing. There is no outstanding wakeup to drain these.
      *pending = Pending::default();
    }
  }

  // These methods toggle event-loop liveness, independent of the Rust Arc count.
  #[allow(deprecated)]
  pub fn set_referenced(&mut self, env: &Env, referenced: bool) -> Result<()> {
    if referenced { self.wake.refer(env) } else { self.wake.unref(env) }
  }
}

pub enum Batch {
  Error(String),
  Changes(Vec<WatchEvent>),
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn a_single_oversized_batch_also_requires_a_rescan() {
    let mut pending = Pending::default();
    let event = WatchEvent { path: String::new(), event_type: "create" };
    pending.push(Batch::Changes(vec![event; MAX_EVENTS + 1]));
    assert!(matches!(pending.batches.as_slice(), [Batch::Error(_)]));
  }

  #[test]
  fn overflow_is_bounded_and_recoverable() {
    let mut pending = Pending::default();
    for _ in 0..MAX_BATCHES * 3 {
      pending.push(Batch::Changes(vec![]));
    }
    let drained = std::mem::take(&mut pending);
    assert_eq!(drained.batches.len(), MAX_BATCHES + 1);
    assert!(matches!(drained.batches.last(), Some(Batch::Error(message)) if message.contains("Rescan")));
    pending.push(Batch::Changes(vec![]));
    assert_eq!(pending.batches.len(), 1);
    assert!(!pending.overflow);
  }
}
