//! Each gateway write owns one generation, including while it waits for the
//! desktop. A pause/resume pulse permanently invalidates that generation.
use std::{future::Future, time::Duration};
use tokio::sync::{watch, Mutex};

pub(super) const INTERRUPTED: &str = "[COMPUTER_USE_PAUSED] 桌面操作已中断，剩余步骤已取消。恢复后请先检查当前窗口和已完成步骤，再发起新请求。";

#[derive(Clone, Copy, Default)]
struct State {
    epoch: u64,
    paused: bool,
    stopped: bool,
}

pub(super) struct Control {
    state: watch::Sender<State>,
    writes: Mutex<()>,
}

impl Default for Control {
    fn default() -> Self {
        Self {
            state: watch::channel(State::default()).0,
            writes: Mutex::new(()),
        }
    }
}

#[derive(Clone)]
pub(super) struct Permit {
    epoch: u64,
    receiver: watch::Receiver<State>,
    #[cfg(target_os = "macos")]
    focus: std::sync::Arc<super::focus::Guard>,
}

impl Permit {
    fn reason(&self) -> Option<&'static str> {
        let state = self.receiver.borrow();
        if state.paused || state.stopped || state.epoch != self.epoch {
            return Some(INTERRUPTED);
        }
        #[cfg(target_os = "macos")]
        if self.focus.changed() {
            return Some(super::focus::INTERRUPTED);
        }
        None
    }

    pub(super) fn valid(&self) -> bool {
        self.reason().is_none()
    }

    async fn interrupted(&mut self) {
        let paused = self.receiver.wait_for(|s| s.paused || s.stopped || s.epoch != self.epoch);
        #[cfg(target_os = "macos")]
        tokio::select! {
            _ = paused => (),
            _ = self.focus.interrupted() => (),
        }
        #[cfg(not(target_os = "macos"))]
        let _ = paused.await;
    }
}

tokio::task_local! {
    static ACTIVE: Option<Permit>;
}

impl Control {
    pub(super) fn paused(&self) -> bool {
        self.state.borrow().paused
    }

    pub(super) fn pause(&self, paused: bool) {
        self.state.send_modify(|s| {
            if paused && !s.paused {
                s.epoch = s.epoch.wrapping_add(1);
            }
            s.paused = paused;
        });
    }

    pub(super) fn set_stopped(&self, stopped: bool) {
        self.state.send_modify(|s| {
            if stopped {
                s.epoch = s.epoch.wrapping_add(1);
            }
            s.stopped = stopped;
        });
    }

    pub(super) async fn run<F: Future>(&self, action: F) -> Result<F::Output, String> {
        let receiver = self.state.subscribe();
        let state = *receiver.borrow();
        if state.paused || state.stopped {
            return Err(INTERRUPTED.into());
        }
        let epoch = state.epoch;
        let mut permit = Permit {
            receiver, epoch,
            #[cfg(target_os = "macos")]
            focus: Default::default(),
        };
        let _guard = tokio::select! {
            biased;
            _ = permit.interrupted() => return Err(INTERRUPTED.into()),
            guard = self.writes.lock() => guard,
        };
        if !permit.valid() {
            return Err(INTERRUPTED.into());
        }
        // Never drop a dispatched write on pause. Keep its receipt, allow
        // guarded clipboard cleanup, and stop before the next dispatch.
        Ok(ACTIVE.scope(Some(permit), action).await)
    }
}

pub(super) fn current() -> Option<Permit> {
    ACTIVE.try_with(Clone::clone).ok().flatten()
}

#[cfg(target_os = "macos")]
pub(super) async fn watch_background(pids: Vec<i32>) -> Result<(), String> {
    if let Some(permit) = current() {
        check()?;
        wait_before_dispatch(permit.focus.arm(pids)).await?;
    }
    check()
}

pub(super) fn check() -> Result<(), String> {
    match ACTIVE.try_with(|p| p.as_ref().and_then(Permit::reason)) {
        Ok(Some(reason)) => Err(reason.into()),
        _ => Ok(()),
    }
}

pub(super) async fn sleep(duration: Duration) -> Result<(), String> {
    wait_before_dispatch(tokio::time::sleep(duration)).await
}

// Only for cancellable, pre-dispatch waits. Once a write starts its receipt
// must be collected even if the caller pauses or stops the gateway.
pub(super) async fn wait_before_dispatch(wait: impl Future<Output = ()>) -> Result<(), String> {
    if let Some(mut permit) = current() {
        tokio::select! {
            biased;
            _ = permit.interrupted() => return check(),
            _ = wait => (),
        }
    } else {
        wait.await;
    }
    check()
}

// Only for the conditional read/restore of a clipboard we changed ourselves.
pub(super) async fn clipboard_cleanup<F: Future>(cleanup: F) -> F::Output {
    ACTIVE.scope(None, cleanup).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[tokio::test]
    async fn pause_pulse_revokes_active_and_queued_writes_but_allows_fresh_work() {
        let gate = Arc::new(Control::default());
        let (started, ready) = tokio::sync::oneshot::channel();
        let other = gate.clone();
        let job = tokio::spawn(async move {
            other
                .run(async {
                    started.send(()).unwrap();
                    assert!(sleep(Duration::from_secs(60)).await.is_err());
                    assert!(check().is_err());
                    clipboard_cleanup(async { check().unwrap() }).await;
                    assert!(check().is_err());
                })
                .await
                .unwrap()
        });
        ready.await.unwrap();
        let queued = gate.run(async { panic!("stale write ran") });
        tokio::pin!(queued);
        tokio::select! {
            biased;
            _ = &mut queued => panic!("write should queue"),
            _ = tokio::task::yield_now() => (),
        }
        gate.pause(true);
        assert!(gate.run(async {}).await.is_err());
        gate.pause(false);
        tokio::time::timeout(Duration::from_millis(500), async {
            assert!(queued.await.is_err());
            job.await.unwrap();
            gate.run(async { check().unwrap() }).await.unwrap();
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn restarting_gateway_never_revalidates_old_permits() {
        let gate = Control::default();
        gate.run(async {
            gate.set_stopped(true);
            assert!(check().is_err());
            gate.set_stopped(false);
            assert!(check().is_err());
        })
        .await
        .unwrap();
        gate.run(async { check().unwrap() }).await.unwrap();
    }
}
