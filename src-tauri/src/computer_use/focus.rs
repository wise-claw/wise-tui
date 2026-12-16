//! One request-scoped activation watch for all its background destinations.
//! No process names, keystrokes or window contents are collected.
use std::{
    ffi::c_void,
    sync::{Arc, Weak},
};
use tokio::sync::{oneshot, watch, OnceCell};

pub(super) const INTERRUPTED: &str =
    "[BACKGROUND_FOCUS_CHANGED] 后台目标已切到前台，剩余动作已取消。请核对当前窗口和已完成步骤。";

extern "C" {
    fn wise_ax_watch_background(
        pids: *const i32,
        count: usize,
        signal: extern "C" fn(*mut c_void, i32, i32) -> bool,
        context: *mut c_void,
    );
}

pub(super) struct Guard {
    started: OnceCell<()>,
    activated: watch::Sender<bool>,
}

impl Default for Guard {
    fn default() -> Self {
        Self {
            started: OnceCell::new(),
            activated: watch::channel(false).0,
        }
    }
}

struct Monitor {
    guard: Weak<Guard>,
    ready: Option<oneshot::Sender<()>>,
}

extern "C" fn signal(context: *mut c_void, event: i32, pid: i32) -> bool {
    // SAFETY: the private CFRunLoop serializes callbacks and detaches
    // its sources before the stack-allocated monitor goes out of scope.
    let monitor = unsafe { &mut *context.cast::<Monitor>() };
    let Some(guard) = monitor.guard.upgrade() else {
        return false;
    };
    match event {
        1 => {
            if let Some(tx) = monitor.ready.take() {
                let _ = tx.send(());
            }
        }
        2 => {
            guard.activated.send_replace(true);
            super::executor::invalidate_activated_app(i64::from(pid));
        }
        _ => (),
    }
    !guard.changed()
}

impl Guard {
    pub(super) fn changed(&self) -> bool {
        *self.activated.borrow()
    }

    pub(super) async fn interrupted(&self) {
        let mut rx = self.activated.subscribe();
        let _ = rx.wait_for(|value| *value).await;
    }

    pub(super) async fn arm(self: &Arc<Self>, pids: Vec<i32>) {
        self.started
            .get_or_init(|| async {
                if pids.is_empty() {
                    return;
                }
                let (tx, rx) = oneshot::channel();
                let guard = Arc::downgrade(self);
                let _ = std::thread::Builder::new()
                    .name("wise-ax-focus".into())
                    .spawn(move || {
                        let mut monitor = Monitor {
                            guard,
                            ready: Some(tx),
                        };
                        // SAFETY: pids and monitor live through the synchronous
                        // call. The monitor owns no permit that could keep it alive.
                        unsafe {
                            wise_ax_watch_background(
                                pids.as_ptr(),
                                pids.len(),
                                signal,
                                std::ptr::from_mut(&mut monitor).cast(),
                            );
                        }
                    });
                // Unavailable notifications do not disable ordinary AX or driver checks.
                let _ = rx.await;
            })
            .await;
    }
}
