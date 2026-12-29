//! macOS 原生 `WKWebView` 代理与无 JS 导航/状态接口。
//!
//! - 通过轻量 `WiseNavDelegateProxy` 拦截 `didFailProvisionalNavigation` /
//!   `didFailNavigation` / `webViewWebContentProcessDidTerminate`，并将所有其余
//!   `WKNavigationDelegate` 回调零开销转发给 wry 原生 delegate。
//! - 关键内存安全约束：代理通过 `objc2::rc::Weak<NSObject>` 弱引用原始
//!   `WryNavigationDelegate`，绝不强引用，避免与 `WryNavigationDelegate` 闭包中持有的
//!   `Retained<WryWebView>` 形成循环引用。
//! - 全部 `NSURL` / `NSString` 读取均做空指针检查，杜绝 `url_from_webview` 在未提交
//!   导航或关闭竞态下解包 `nil` 导致进程崩溃。

use std::ffi::{c_char, c_void, CStr};
use std::sync::Mutex;
use std::time::Duration;

use objc2::rc::{Retained, Weak};
use objc2::runtime::{AnyObject, Bool, NSObject, Sel};
use objc2::{define_class, msg_send, sel, DeclaredClass, MainThreadOnly};
use objc2_foundation::{MainThreadMarker, NSObjectProtocol, NSString};
use tauri::AppHandle;

const OBJC_ASSOCIATION_RETAIN_NONATOMIC: usize = 1;
static DELEGATE_PROXY_ASSOC_KEY: u8 = 0;

extern "C" {
    fn objc_setAssociatedObject(
        object: *mut AnyObject,
        key: *const c_void,
        value: *mut AnyObject,
        policy: usize,
    );
}

/// 忽略良性取消/策略中断错误（例如快速跳转覆盖上一次导航或转交给下载处理器）。
pub(crate) fn is_ignorable_navigation_error(domain: &str, code: isize) -> bool {
    (domain == "NSURLErrorDomain" && code == -999)
        || (domain == "WebKitErrorDomain" && code == 102)
}

unsafe fn nsstring_to_rust(obj: *mut AnyObject) -> String {
    if obj.is_null() {
        return String::new();
    }
    let utf8: *const c_char = msg_send![obj, UTF8String];
    if utf8.is_null() {
        return String::new();
    }
    CStr::from_ptr(utf8).to_string_lossy().into_owned()
}

unsafe fn wk_url_string(wk_webview: *mut AnyObject) -> String {
    if wk_webview.is_null() {
        return String::new();
    }
    let ns_url: *mut AnyObject = msg_send![wk_webview, URL];
    if ns_url.is_null() {
        return String::new();
    }
    let abs: *mut AnyObject = msg_send![ns_url, absoluteString];
    nsstring_to_rust(abs)
}

unsafe fn extract_error_fields(
    wk_webview: *mut AnyObject,
    error: *mut AnyObject,
) -> (String, String, isize, String) {
    if error.is_null() {
        return (
            wk_url_string(wk_webview),
            String::new(),
            0,
            "页面加载失败".to_string(),
        );
    }
    let domain_obj: *mut AnyObject = msg_send![error, domain];
    let domain = nsstring_to_rust(domain_obj);
    let code: isize = msg_send![error, code];
    let desc_obj: *mut AnyObject = msg_send![error, localizedDescription];
    let mut message = nsstring_to_rust(desc_obj);
    if message.is_empty() {
        message = format!("页面加载失败（{domain}:{code}）");
    }
    let mut failing_url = String::new();
    let user_info: *mut AnyObject = msg_send![error, userInfo];
    if !user_info.is_null() {
        let key = NSString::from_str("NSErrorFailingURLStringKey");
        let val: *mut AnyObject = msg_send![user_info, objectForKey: &*key];
        failing_url = nsstring_to_rust(val);
    }
    if failing_url.is_empty() {
        failing_url = wk_url_string(wk_webview);
    }
    (failing_url, domain, code, message)
}

pub struct WiseNavDelegateProxyIvars {
    original: Weak<NSObject>,
    app: AppHandle,
    label: String,
    window_label: String,
}

impl WiseNavDelegateProxy {
    fn is_handled_selector(selector: Sel) -> bool {
        selector == sel!(webView:didFailProvisionalNavigation:withError:)
            || selector == sel!(webView:didFailNavigation:withError:)
            || selector == sel!(webViewWebContentProcessDidTerminate:)
    }

    unsafe fn handle_nav_error(
        &self,
        wk_webview: *mut AnyObject,
        error: *mut AnyObject,
    ) {
        let (url, domain, code, message) = extract_error_fields(wk_webview, error);
        if is_ignorable_navigation_error(&domain, code) {
            return;
        }
        let ivars = self.ivars();
        crate::web_preview::record_load_error(
            &ivars.app,
            &ivars.window_label,
            &ivars.label,
            url,
            domain,
            code,
            message,
        );
    }
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = WiseNavDelegateProxyIvars]
    pub struct WiseNavDelegateProxy;

    unsafe impl NSObjectProtocol for WiseNavDelegateProxy {}

    impl WiseNavDelegateProxy {
        #[unsafe(method(respondsToSelector:))]
        fn responds_to_selector(&self, selector: Sel) -> Bool {
            if Self::is_handled_selector(selector) {
                return Bool::YES;
            }
            if let Some(orig) = self.ivars().original.load() {
                let ok: Bool = unsafe { msg_send![&*orig, respondsToSelector: selector] };
                return ok;
            }
            Bool::NO
        }

        #[unsafe(method(forwardingTargetForSelector:))]
        fn forwarding_target_for_selector(&self, selector: Sel) -> *mut AnyObject {
            if let Some(orig) = self.ivars().original.load() {
                let ok: Bool = unsafe { msg_send![&*orig, respondsToSelector: selector] };
                if ok.as_bool() {
                    return Retained::as_ptr(&orig) as *mut AnyObject;
                }
            }
            std::ptr::null_mut()
        }

        #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
        fn did_fail_provisional_navigation(
            &self,
            wk_webview: *mut AnyObject,
            navigation: *mut AnyObject,
            error: *mut AnyObject,
        ) {
            unsafe {
                self.handle_nav_error(wk_webview, error);
                if let Some(orig) = self.ivars().original.load() {
                    let s = sel!(webView:didFailProvisionalNavigation:withError:);
                    let ok: Bool = msg_send![&*orig, respondsToSelector: s];
                    if ok.as_bool() {
                        let _: () = msg_send![
                            &*orig,
                            webView: wk_webview,
                            didFailProvisionalNavigation: navigation,
                            withError: error
                        ];
                    }
                }
            }
        }

        #[unsafe(method(webView:didFailNavigation:withError:))]
        fn did_fail_navigation(
            &self,
            wk_webview: *mut AnyObject,
            navigation: *mut AnyObject,
            error: *mut AnyObject,
        ) {
            unsafe {
                self.handle_nav_error(wk_webview, error);
                if let Some(orig) = self.ivars().original.load() {
                    let s = sel!(webView:didFailNavigation:withError:);
                    let ok: Bool = msg_send![&*orig, respondsToSelector: s];
                    if ok.as_bool() {
                        let _: () = msg_send![
                            &*orig,
                            webView: wk_webview,
                            didFailNavigation: navigation,
                            withError: error
                        ];
                    }
                }
            }
        }

        #[unsafe(method(webViewWebContentProcessDidTerminate:))]
        fn web_content_process_did_terminate(&self, wk_webview: *mut AnyObject) {
            let ivars = self.ivars();
            let should_reload = crate::web_preview::handle_process_terminated(
                &ivars.app,
                &ivars.window_label,
                &ivars.label,
            );
            unsafe {
                if let Some(orig) = ivars.original.load() {
                    let s = sel!(webViewWebContentProcessDidTerminate:);
                    let ok: Bool = msg_send![&*orig, respondsToSelector: s];
                    if ok.as_bool() {
                        let _: () = msg_send![
                            &*orig,
                            webViewWebContentProcessDidTerminate: wk_webview
                        ];
                    }
                }
                if should_reload && !wk_webview.is_null() {
                    let _: *mut AnyObject = msg_send![wk_webview, reload];
                }
            }
        }
    }
);

/// 在子 `WKWebView` 创建完成后挂载零循环引用导航代理。
pub(crate) fn install_delegate_proxy(
    webview: &tauri::Webview,
    app: AppHandle,
    window_label: String,
    label: String,
) {
    let _ = webview.with_webview(move |platform_webview| {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        unsafe {
            let wk_webview = platform_webview.inner() as *mut AnyObject;
            if wk_webview.is_null() {
                return;
            }
            let orig_ptr: *mut AnyObject = msg_send![wk_webview, navigationDelegate];
            let original = if !orig_ptr.is_null() {
                Weak::new(&*(orig_ptr as *const NSObject))
            } else {
                Weak::default()
            };
            let proxy: Retained<WiseNavDelegateProxy> = msg_send![
                super(
                    mtm.alloc::<WiseNavDelegateProxy>()
                        .set_ivars(WiseNavDelegateProxyIvars {
                            original,
                            app,
                            label,
                            window_label,
                        })
                ),
                init
            ];
            let proxy_ptr = Retained::as_ptr(&proxy) as *mut AnyObject;
            objc_setAssociatedObject(
                wk_webview,
                (&DELEGATE_PROXY_ASSOC_KEY as *const u8) as *const c_void,
                proxy_ptr,
                OBJC_ASSOCIATION_RETAIN_NONATOMIC,
            );
            let _: () = msg_send![wk_webview, setNavigationDelegate: proxy_ptr];
        }
    });
}

pub(crate) fn native_go_back(webview: &tauri::Webview) -> Result<(), String> {
    webview
        .with_webview(|platform_webview| unsafe {
            let wk = platform_webview.inner() as *mut AnyObject;
            if !wk.is_null() {
                let _: *mut AnyObject = msg_send![wk, goBack];
            }
        })
        .map_err(|e| e.to_string())
}

pub(crate) fn native_go_forward(webview: &tauri::Webview) -> Result<(), String> {
    webview
        .with_webview(|platform_webview| unsafe {
            let wk = platform_webview.inner() as *mut AnyObject;
            if !wk.is_null() {
                let _: *mut AnyObject = msg_send![wk, goForward];
            }
        })
        .map_err(|e| e.to_string())
}

pub(crate) fn native_reload(webview: &tauri::Webview) -> Result<(), String> {
    webview
        .with_webview(|platform_webview| unsafe {
            let wk = platform_webview.inner() as *mut AnyObject;
            if !wk.is_null() {
                let _: *mut AnyObject = msg_send![wk, reload];
            }
        })
        .map_err(|e| e.to_string())
}

pub(crate) fn native_stop(webview: &tauri::Webview) -> Result<(), String> {
    webview
        .with_webview(|platform_webview| unsafe {
            let wk = platform_webview.inner() as *mut AnyObject;
            if !wk.is_null() {
                let _: () = msg_send![wk, stopLoading];
            }
        })
        .map_err(|e| e.to_string())
}

/// 零 JS 开销读取原生 `WKWebView` 状态：`(url, title, is_loading, can_go_back, can_go_forward)`。
pub(crate) async fn native_read_state(
    webview: &tauri::Webview,
) -> Result<(String, String, bool, bool, bool), String> {
    let (tx, rx) = tokio::sync::oneshot::channel::<(String, String, bool, bool, bool)>();
    let tx = Mutex::new(Some(tx));
    webview
        .with_webview(move |platform_webview| {
            let state = unsafe {
                let wk = platform_webview.inner() as *mut AnyObject;
                if wk.is_null() {
                    (String::new(), String::new(), false, false, false)
                } else {
                    let url = wk_url_string(wk);
                    let title_obj: *mut AnyObject = msg_send![wk, title];
                    let title = nsstring_to_rust(title_obj);
                    let is_loading: bool = msg_send![wk, isLoading];
                    let can_go_back: bool = msg_send![wk, canGoBack];
                    let can_go_forward: bool = msg_send![wk, canGoForward];
                    (url, title, is_loading, can_go_back, can_go_forward)
                }
            };
            if let Ok(mut guard) = tx.lock() {
                if let Some(sender) = guard.take() {
                    let _ = sender.send(state);
                }
            }
        })
        .map_err(|e| e.to_string())?;
    tokio::time::timeout(Duration::from_millis(1500), rx)
        .await
        .map_err(|_| "读取原生浏览器状态超时".to_string())?
        .map_err(|_| "读取原生浏览器状态通道已关闭".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignorable_navigation_errors_match_benign_cancellations() {
        assert!(is_ignorable_navigation_error("NSURLErrorDomain", -999));
        assert!(is_ignorable_navigation_error("WebKitErrorDomain", 102));
        assert!(!is_ignorable_navigation_error("NSURLErrorDomain", -1003));
        assert!(!is_ignorable_navigation_error("NSURLErrorDomain", -1009));
        assert!(!is_ignorable_navigation_error("WebKitErrorDomain", 101));
    }
}
