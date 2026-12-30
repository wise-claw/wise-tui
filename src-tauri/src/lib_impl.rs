use crate::{
    a2a, agent_registry, agents_explorer, app_state_commands, assistants, at_mention_shortcuts, cc_switch_import,
    chrome_devtools_monitor, chrome_page_monitor_bridge, stagehand_browse, web_preview, in_app_shortcuts,
    repository_action_shortcuts,
    claude_code_line_edits, claude_code_usage, claude_commands, codex_commands, codex_models, codex_rpc_commands, codex_rpc_disk, deepseek_config, opencode_commands, opencode_acp_commands,
    antigravity_commands, qoder_commands, qwen_tts, wise_image_gen, wise_video_gen, claude_config_dir,
    claude_llm_proxy, claude_model_profiles,
    cursor_agent, cursor_acp_commands, cursor_disk, fcc_traces, free_claude_code, opencode_go_proxy,
    code_review_commands, computer_use, cua_driver, dingtalk_enterprise_bot, dingtalk_stream_gateway, extensions, git_commands,
    main_window, mcp, my_extensions, native_cli_sessions,
    openspec_bootstrap, project_relative_files, remote_channels, repository_files, java_index, searxng, skills, skills_sh, system_resource,
    composer_image_gc, wise_data_cleanup, wise_db, wise_hud, wise_island, wise_mascot, wise_paths, wise_push,
    wise_db::WiseDb,
    workspace_commands,
    workspace_inspector_commands,
    execution_environment_dispatch_commands,
    session_feedback_loop_commands,
    harness_evolution,
    terminal_quick_commands_commands,
};
#[cfg(target_os = "macos")]
use crate::macos_terminal_detect;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::Manager;

/// 系统菜单「功能 → 打开 WebView 控制台…」项 id（与 `on_menu_event` 匹配）。
#[cfg(desktop)]
const MENU_ID_OPEN_WEBVIEW_DEVTOOLS: &str = "wise/open-webview-devtools";
#[cfg(desktop)]
const MENU_ID_CLOSE_WEBVIEW_DEVTOOLS: &str = "wise/close-webview-devtools";
#[cfg(desktop)]
const MENU_ID_NEW_MAIN_WINDOW: &str = "wise/new-main-window";
#[cfg(desktop)]
const MENU_ID_ARRANGE_SMALL_WINDOWS: &str = "wise/arrange-small-windows";

/// ⌥K 回调里检测 Shift：按住 Shift 时不切换多屏，留给应用内 ⌥⇧K 关闭。
#[cfg(target_os = "macos")]
fn shortcut_shift_down() -> bool {
    use objc2_app_kit::{NSEvent, NSEventModifierFlags};
    NSEvent::modifierFlags_class().contains(NSEventModifierFlags::Shift)
}

#[cfg(all(desktop, not(target_os = "macos")))]
fn shortcut_shift_down() -> bool {
    false
}
#[cfg(desktop)]
const MENU_ID_CLOSE_MAIN_WINDOW: &str = "wise/close-main-window";

/// 去掉 `Menu::default()` 里系统 Close Window（macOS 硬绑定 ⌘W）。
/// 应用内 ⌘W 留给终端/编辑器标签关闭；关窗仍可通过「窗口 → 关闭窗口」点选。
#[cfg(desktop)]
fn strip_system_close_window_menu_items<R: tauri::Runtime>(
    menu: &tauri::menu::Menu<R>,
) -> tauri::Result<()> {
    use tauri::menu::MenuItemKind;

    fn is_close_window_label(text: &str) -> bool {
        let normalized = text.replace('&', "");
        normalized.eq_ignore_ascii_case("Close Window")
            || normalized.eq_ignore_ascii_case("Close")
    }

    let mut empty_submenus = Vec::new();
    for top in menu.items()? {
        let MenuItemKind::Submenu(sub) = top else {
            continue;
        };
        let children = sub.items()?;
        let mut remove_close = Vec::new();
        let mut remove_sep_before = Vec::new();
        for (idx, child) in children.iter().enumerate() {
            let MenuItemKind::Predefined(item) = child else {
                continue;
            };
            let Ok(text) = item.text() else {
                continue;
            };
            if !is_close_window_label(&text) {
                continue;
            }
            remove_close.push(item.clone());
            if idx > 0 {
                if let MenuItemKind::Predefined(prev) = &children[idx - 1] {
                    // Window 菜单里 Close 前通常有一条分隔线；一并去掉，避免尾部分隔。
                    if prev.text().ok().as_deref() == Some("") {
                        remove_sep_before.push(prev.clone());
                    }
                }
            }
        }
        for item in remove_sep_before {
            let _ = sub.remove(&item);
        }
        for item in remove_close {
            let _ = sub.remove(&item);
        }
        if sub.items()?.is_empty() {
            empty_submenus.push(sub);
        }
    }
    for sub in empty_submenus {
        let _ = menu.remove(&sub);
    }
    Ok(())
}

// ── App Entry ──

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "macos")]
    if std::env::args_os().skip(1).eq([computer_use::vision_ocr::WARMUP_ARG]) {
        computer_use::vision_ocr::warmup_worker();
        return;
    }
    crate::panic_log::install();
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .plugin(crate::web_preview::workbench_link_plugin())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            if let Err(error) = qwen_tts::refresh_existing_qwen_tts_mcp() {
                eprintln!("[qwen-tts] {error}");
            }
            if let Err(error) = wise_image_gen::refresh_existing_wise_image_gen_mcp() {
                eprintln!("[wise-image-gen] {error}");
            }
            if let Err(error) = wise_video_gen::refresh_existing_wise_video_gen_mcp() {
                eprintln!("[wise-video-gen] {error}");
            }
            #[cfg(target_os = "macos")]
            if let Err(error) = crate::finder_import::install_quick_action() {
                eprintln!("Finder 快速操作安装失败: {error}");
            }
            use keyboard_types::{Code, Modifiers};
            use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
            let screenshot_shortcut = Shortcut::new(None, Code::F3);
            app.global_shortcut()
                .on_shortcut(screenshot_shortcut, |_app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        wise_hud::emit_to_active_composer_surface(_app, "global-screenshot", ());
                    }
                })
                .map_err(|e| e.to_string())?;

            // ⌥Z / Alt+Z：聚焦当前模式的会话输入框（HUD 开着时不要把主窗重新拉出来）
            let focus_composer_shortcut = Shortcut::new(Some(Modifiers::ALT), Code::KeyZ);
            app.global_shortcut()
                .on_shortcut(focus_composer_shortcut, |_app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        let _ = wise_hud::focus_active_composer_surface(_app);
                        wise_hud::emit_to_active_composer_surface(_app, "global-focus-composer", ());
                    }
                })
                .map_err(|e| e.to_string())?;

            // ⌥V / Alt+V：按住说话（主流听写交互）。按下聚焦输入面并开始听写，
            // 松开结束当前段转写，整理后入框。释放事件同样要派发，因此不能只过滤 Pressed。
            let voice_dictation_shortcut = Shortcut::new(Some(Modifiers::ALT), Code::KeyV);
            app.global_shortcut()
                .on_shortcut(voice_dictation_shortcut, |_app, _shortcut, event| {
                    let phase = if event.state() == ShortcutState::Pressed {
                        let _ = wise_hud::focus_active_composer_surface(_app);
                        "start"
                    } else {
                        "stop"
                    };
                    wise_hud::emit_to_active_composer_surface(
                        _app,
                        "global-voice-dictation",
                        serde_json::json!({ "phase": phase }),
                    );
                })
                .map_err(|e| e.to_string())?;

            // ⌥S / Alt+S：置顶主窗口并打开默认配置弹窗（与左栏按钮一致）
            let open_default_config_shortcut = Shortcut::new(Some(Modifiers::ALT), Code::KeyS);
            app.global_shortcut()
                .on_shortcut(open_default_config_shortcut, |_app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        let _ = wise_mascot::wise_main_window_focus(_app.clone());
                        main_window::emit_to_focused_main_workspace_window(
                            _app,
                            "global-open-default-config",
                            (),
                        );
                    }
                })
                .map_err(|e| e.to_string())?;

            // ⌥K / Alt+K：置顶主窗口并循环切换多屏（1→2→4→6→8→1）。
            // 若同时按住 Shift，交给应用内 ⌥⇧K（关闭多屏），避免两键都走进「开多屏」。
            let toggle_dual_pane_shortcut = Shortcut::new(Some(Modifiers::ALT), Code::KeyK);
            app.global_shortcut()
                .on_shortcut(toggle_dual_pane_shortcut, |_app, _shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    if shortcut_shift_down() {
                        return;
                    }
                    let _ = wise_mascot::wise_main_window_focus(_app.clone());
                    main_window::emit_to_focused_main_workspace_window(
                        _app,
                        "global-cycle-multi-pane",
                        (),
                    );
                })
                .map_err(|e| e.to_string())?;

            // ⌥H / Alt+H：切换 HUD 模式（全局，应用未聚焦也可打开）。
            let toggle_hud_shortcut = Shortcut::new(Some(Modifiers::ALT), Code::KeyH);
            let hud_shortcut_pressed = Arc::new(AtomicBool::new(false));
            app.global_shortcut()
                .on_shortcut(toggle_hud_shortcut, move |app_handle, _shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        hud_shortcut_pressed.store(false, Ordering::Release);
                        return;
                    }
                    // macOS 会在按键保持期间连续派发 Pressed；toggle 处理两次就会表现为
                    // HUD 一闪而过。一次按下到释放之间只允许切换一次。
                    if hud_shortcut_pressed.swap(true, Ordering::AcqRel) {
                        return;
                    }
                    let Some(db) = app_handle.try_state::<WiseDb>() else {
                        return;
                    };
                    let _ = wise_hud::hud_toggle(app_handle, &*db);
                })
                .map_err(|e| e.to_string())?;

            // ⌘⇧G / Ctrl+Shift+G：把 HUD 吸到指针处（未打开则先进入 HUD）。
            #[cfg(target_os = "macos")]
            let hud_snap_mods = Modifiers::SUPER | Modifiers::SHIFT;
            #[cfg(not(target_os = "macos"))]
            let hud_snap_mods = Modifiers::CONTROL | Modifiers::SHIFT;
            let snap_hud_shortcut = Shortcut::new(Some(hud_snap_mods), Code::KeyG);
            app.global_shortcut()
                .on_shortcut(snap_hud_shortcut, |app_handle, _shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    let Some(db) = app_handle.try_state::<WiseDb>() else {
                        return;
                    };
                    let _ = wise_hud::hud_snap_to_cursor(app_handle, &*db);
                })
                .map_err(|e| e.to_string())?;

            // ⌥M / Alt+M：切换桌面宠物的可见性。
            // 用户曾反馈右键菜单在 macOS WKWebView transparent 窗口中不稳定，
            // 给一个常驻全局快捷键作为冗余开关；面板见 `src/constants/appShortcuts.ts`。
            let toggle_mascot_shortcut = Shortcut::new(Some(Modifiers::ALT), Code::KeyM);
            app.global_shortcut()
                .on_shortcut(toggle_mascot_shortcut, |app_handle, _shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    let visible = app_handle
                        .get_webview_window("mascot")
                        .and_then(|win| win.is_visible().ok())
                        .unwrap_or(false);
                    if visible {
                        let _ = wise_mascot::wise_mascot_hide(
                            app_handle.clone(),
                            app_handle.state::<WiseDb>(),
                        );
                    } else {
                        let _ = wise_mascot::wise_mascot_show(
                            app_handle.clone(),
                            app_handle.state::<WiseDb>(),
                        );
                    }
                })
                .map_err(|e| e.to_string())?;

            // ⌥⇧K / Alt+Shift+K：关闭多屏（应用内，见 `in_app_shortcuts`）。
            // ⌘N / Ctrl+N：新建会话（应用内，见 `in_app_shortcuts`）。
            // 这里不再常驻注册，由主窗口 focused/unfocused 时动态开关，避免在别的 App 里误触。

            at_mention_shortcuts::init(app.handle());
            repository_action_shortcuts::init(app.handle());
            in_app_shortcuts::init(app.handle());
            let mut search_shortcuts_registered = false;
            for (label, win) in app.windows() {
                if !main_window::is_main_workspace_window_label(&label) {
                    continue;
                }
                #[cfg(target_os = "macos")]
                main_window::disable_native_overlay_titlebar_drag(&win);
                if !search_shortcuts_registered && win.is_focused().unwrap_or(false) {
                    let _ = in_app_shortcuts::register_search_shortcuts(app.handle());
                    search_shortcuts_registered = true;
                }
            }
            let _ = in_app_shortcuts::sync_in_app_shortcuts_for_focus(app.handle());

            app.manage(wise_mascot::WiseToastMerge::default());
            app.manage(wise_push::WisePushControl::default());
            app.manage(dingtalk_stream_gateway::DingTalkStreamGatewayControl::default());
            app.manage(remote_channels::GenericWsControl::default());
            let wise_db = wise_db::WiseDb::open().map_err(|e| e.to_string())?;
            wise_mascot::restore_mascot_on_launch(app.handle(), &wise_db)?;
            claude_config_dir::init_from_db(&wise_db);
            app.manage(wise_db);
            let extension_registry = extensions::ExtensionRegistry::new();
            let extension_home = wise_paths::wise_dir().ok();
            extension_registry
                .initialize(extension_home, &[])
                .map_err(|e| format!("extension registry init: {e}"))?;
            app.manage(extension_registry);
            app.manage(agent_registry::AgentRegistry::new());
            composer_image_gc::spawn_composer_image_gc_scanner(app.handle().clone());
            crate::acp_idle_reaper::spawn_acp_idle_reaper(app.handle().clone());
            crate::collaboration::bridge::spawn_maintenance(app.handle().clone());
            crate::a2a::server::spawn_auto_start(app.handle().clone());
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = chrome_page_monitor_bridge::ensure_started(handle).await {
                        eprintln!("[chrome_page_monitor_bridge] start failed: {e}");
                    }
                });
            }
            claude_llm_proxy::bootstrap_from_db(app.handle());
            opencode_go_proxy::bootstrap_from_db(app.handle());
            computer_use::gateway::spawn_auto_start(app.handle().clone());

            #[cfg(target_os = "macos")]
            crate::macos_webview_wake_recovery::register_macos_webview_wake_recovery(app.handle());

            Ok(())
        })
        .manage(Mutex::new(wise_island::IslandCompletionDelivery::default()))
        .manage(Mutex::new(workspace_commands::GitWatcherState::new()))
        .manage(Mutex::new(claude_commands::TerminalManager::new()))
        .manage(claude_commands::ClaudeProcessState::default())
        .manage(claude_commands::ClaudeSessionRegistry::new())
        .manage(codex_rpc_commands::CodexRpcSessionStore::default())
        .manage(cursor_acp_commands::CursorAcpSessionStore::default())
        .manage(opencode_acp_commands::OpencodeAcpSessionStore::default())
        .manage(opencode_acp_commands::DeepseekAcpSessionStore::default())
        .manage(opencode_acp_commands::CodebuddyAcpSessionStore::default())
        .manage(chrome_devtools_monitor::ChromeDevtoolsMonitorState::default())
        .manage(stagehand_browse::StagehandBrowseState::default())
        .manage(computer_use::gateway::ComputerUseGatewayState::default())
        .manage(crate::worktree_preview::WorktreePreviewServerState::default());
    #[cfg(target_os = "macos")]
    let builder = builder.manage(crate::macos_speech_stream::MacosStreamingSpeechState::default());
    let builder = builder.manage(crate::sherpa_sensevoice::SherpaSenseVoiceState::default());

    #[cfg(desktop)]
    let builder = {
        use tauri::menu::{Menu, MenuItem, Submenu};
        builder
            .on_window_event(|window, event| {
                let is_main_workspace = main_window::is_main_workspace_window_label(window.label());
                let is_hud = window.label() == wise_hud::HUD_WINDOW_LABEL;
                if (is_main_workspace || is_hud)
                    && matches!(event, tauri::WindowEvent::Focused(_))
                {
                    let _ = in_app_shortcuts::sync_in_app_shortcuts_for_focus(window.app_handle());
                }
                if is_main_workspace {
                    #[cfg(target_os = "macos")]
                    if let tauri::WindowEvent::Moved(_) = event {
                        main_window::notify_overlay_window_moved(window);
                    }
                    if let tauri::WindowEvent::Resized(_) = event {
                        main_window::sync_fullscreen_focus_on_resized(window);
                    }
                    if let tauri::WindowEvent::Focused(_) = event {
                        // Overlay 样式可能在首次聚焦后才完全套上，再关一次原生标题栏拖动。
                        #[cfg(target_os = "macos")]
                        main_window::disable_native_overlay_titlebar_drag(window);
                    }
                    // macOS：主工作区窗口红点关闭 → 若仍有其他可见主窗则仅隐藏主窗，否则隐藏应用；辅助窗直接销毁。
                    #[cfg(target_os = "macos")]
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        if main_window::is_primary_main_workspace_window_label(window.label()) {
                            api.prevent_close();
                            let _ = main_window::hide_or_close_primary_main_window_macos(
                                window.app_handle(),
                                window,
                            );
                        }
                    }
                    if let tauri::WindowEvent::Destroyed = event {
                        let label = window.label().to_string();
                        main_window::forget_window_fullscreen_state(&label);
                        main_window::cleanup_aux_main_workspace_window_assets(
                            window.app_handle(),
                            &label,
                        );
                        workspace_commands::forget_git_watcher_window(window.app_handle(), &label);
                        claude_llm_proxy::forget_window_records_stream(&label);
                        claude_commands::terminal::terminate_terminals_for_window(
                            window.app_handle(),
                            &label,
                        );
                        web_preview::prune_orphaned_histories(window.app_handle());
                    }
                }
            })
            .menu(|app| {
                let menu = Menu::default(app)?;
                // 去掉系统 Close Window 的 ⌘W，避免抢占终端/编辑器标签关闭快捷键。
                strip_system_close_window_menu_items(&menu)?;
                let open_console = MenuItem::with_id(
                    app,
                    MENU_ID_OPEN_WEBVIEW_DEVTOOLS,
                    "打开 WebView 控制台…",
                    true,
                    None::<&str>,
                )?;
                let close_console = MenuItem::with_id(
                    app,
                    MENU_ID_CLOSE_WEBVIEW_DEVTOOLS,
                    "关闭 WebView 控制台",
                    true,
                    None::<&str>,
                )?;
                let new_window = MenuItem::with_id(
                    app,
                    MENU_ID_NEW_MAIN_WINDOW,
                    "新建窗口",
                    true,
                    Some("Shift+CmdOrCtrl+N"),
                )?;
                let arrange_small_windows = MenuItem::with_id(
                    app,
                    MENU_ID_ARRANGE_SMALL_WINDOWS,
                    "平铺排列小屏窗口",
                    true,
                    Some("Shift+CmdOrCtrl+8"),
                )?;
                // 关窗不绑定 ⌘W（留给应用内标签关闭）；菜单点选仍可用。
                let close_window = MenuItem::with_id(
                    app,
                    MENU_ID_CLOSE_MAIN_WINDOW,
                    "关闭窗口",
                    true,
                    None::<&str>,
                )?;
                let window_menu = Submenu::with_items(
                    app,
                    "窗口",
                    true,
                    &[&new_window, &arrange_small_windows, &close_window],
                )?;
                let utilities = Submenu::with_items(
                    app,
                    "功能",
                    true,
                    &[&open_console, &close_console],
                )?;
                menu.append(&window_menu)?;
                menu.append(&utilities)?;
                Ok(menu)
            })
            .on_menu_event(|app, event| {
                if event.id() == MENU_ID_NEW_MAIN_WINDOW {
                    let _ = main_window::open_main_workspace_window(app, None);
                } else if event.id() == MENU_ID_ARRANGE_SMALL_WINDOWS {
                    let _ = main_window::arrange_small_screen_windows(app);
                } else if event.id() == MENU_ID_CLOSE_MAIN_WINDOW {
                    let _ = main_window::close_focused_main_workspace_window(app);
                } else if event.id() == MENU_ID_OPEN_WEBVIEW_DEVTOOLS {
                    let mut opened = false;
                    for (label, win) in app.windows() {
                        if main_window::is_main_workspace_window_label(&label)
                            && win.is_focused().unwrap_or(false)
                        {
                            if let Some(webview) = app.get_webview(&label) {
                                webview.open_devtools();
                                opened = true;
                                break;
                            }
                        }
                    }
                    if !opened {
                        if let Some(webview) = app.get_webview("main") {
                            webview.open_devtools();
                        }
                    }
                } else if event.id() == MENU_ID_CLOSE_WEBVIEW_DEVTOOLS {
                    let mut closed = false;
                    for (label, win) in app.windows() {
                        if main_window::is_main_workspace_window_label(&label)
                            && win.is_focused().unwrap_or(false)
                        {
                            if let Some(webview) = app.get_webview(&label) {
                                webview.close_devtools();
                                closed = true;
                                break;
                            }
                        }
                    }
                    if !closed {
                        if let Some(webview) = app.get_webview("main") {
                            webview.close_devtools();
                        }
                    }
                }
            })
    };

    builder
        .invoke_handler(tauri::generate_handler![
            crate::finder_import::list_finder_import_requests,
            crate::finder_import::acknowledge_finder_import_request,
            app_state_commands::greet,
            app_state_commands::list_repositories,
            app_state_commands::reconcile_repository_children,
            app_state_commands::create_repository_from_path,
            app_state_commands::update_repository_icon_display,
            app_state_commands::update_repository_display_name,
            app_state_commands::update_repository_path,
            app_state_commands::update_repository_icon_badge,
            app_state_commands::update_repository_main_owner_agent,
            app_state_commands::update_repository_execution_engine,
            app_state_commands::update_repository_sdd_mode,
            app_state_commands::update_repository_open_app_id,
            app_state_commands::update_repository_role_tags,
            app_state_commands::remove_repository,
            app_state_commands::remove_repository_global,
            app_state_commands::list_projects,
            app_state_commands::create_project,
            app_state_commands::update_project_name,
            app_state_commands::update_project_icon_badge,
            app_state_commands::update_project_root_path,
            app_state_commands::update_project_sdd_mode,
            app_state_commands::update_project_main_agent,
            app_state_commands::update_project_open_app_id,
            app_state_commands::delete_project,
            app_state_commands::add_repository_to_project,
            app_state_commands::reconcile_project_workspace,
            app_state_commands::reorder_project_repositories,
            app_state_commands::remove_repository_from_project,
            app_state_commands::get_active_project_id,
            app_state_commands::set_active_project_id,
            app_state_commands::list_employees,
            app_state_commands::create_employee,
            app_state_commands::update_employee,
            app_state_commands::delete_employee,
            app_state_commands::move_employee_display_order,
            app_state_commands::list_employee_task_counts,
            app_state_commands::list_workflow_templates,
            app_state_commands::save_workflow_template,
            app_state_commands::delete_workflow_template,
            app_state_commands::workflow_graph_commands::get_workflow_graph,
            app_state_commands::workflow_graph_commands::save_workflow_graph,
            app_state_commands::workflow_graph_commands::validate_workflow_graph,
            app_state_commands::create_workflow_task,
            app_state_commands::list_workflow_tasks,
            app_state_commands::load_session_workflow_snapshot,
            app_state_commands::list_task_events,
            app_state_commands::get_acceptance_verdict_source_stats,
            app_state_commands::append_task_event,
            app_state_commands::list_task_pending_employees,
            app_state_commands::decide_workflow_task_stage,
            app_state_commands::end_workflow_task,
            app_state_commands::settings_commands::get_task_template,
            app_state_commands::settings_commands::set_task_template,
            app_state_commands::settings_commands::get_app_setting,
            app_state_commands::settings_commands::get_app_settings_batch,
            app_state_commands::settings_commands::set_app_setting,
            app_state_commands::settings_commands::delete_app_setting,
            workspace_inspector_commands::list_project_workspace_quick_actions,
            workspace_inspector_commands::save_project_workspace_quick_actions,
            workspace_inspector_commands::list_repository_workspace_quick_actions,
            workspace_inspector_commands::save_repository_workspace_quick_actions,
            workspace_inspector_commands::list_project_workspace_todos,
            workspace_inspector_commands::save_project_workspace_todos,
            workspace_inspector_commands::list_repository_workspace_todos,
            workspace_inspector_commands::save_repository_workspace_todos,
            workspace_inspector_commands::list_global_workspace_todos,
            workspace_inspector_commands::save_global_workspace_todos,
            workspace_inspector_commands::get_workspace_global_memo,
            workspace_inspector_commands::save_workspace_global_memo,
            crate::requirement_execution_records::append_requirement_execution_record,
            crate::requirement_execution_records::list_requirement_execution_records,
            crate::collaboration::commands::collab_list_groups,
            crate::collaboration::commands::collab_group_history,
            crate::collaboration::commands::collab_update_group,
            crate::collaboration::commands::collab_archive_group,
            crate::collaboration::commands::collab_clear_group_messages,
            crate::collaboration::commands::collab_control_group_task,
            crate::collaboration::commands::collab_materialize_mcp,
            crate::collaboration::commands::collab_migrate_session,
            crate::collaboration::commands::collab_attempt_spawn,
            crate::collaboration::commands::collab_create_group,
            crate::collaboration::commands::collab_group_messages,
            crate::collaboration::commands::collab_send_group_message,
            crate::collaboration::commands::collab_set_group_member,
            crate::collaboration::commands::collab_control_group,
            crate::collaboration::commands::collab_list_agents,
            crate::collaboration::commands::collab_list_agent_automations,
            crate::collaboration::commands::collab_save_agent_automation,
            crate::collaboration::commands::collab_delete_agent_automation,
            crate::collaboration::commands::collab_run_agent_automation,
            crate::collaboration::commands::collab_emit_agent_event,
            crate::collaboration::commands::collab_list_agent_automation_runs,
            crate::collaboration::commands::collab_rotate_agent_automation_webhook,
            crate::collaboration::commands::collab_webhook_bridge_info,
            crate::collaboration::commands::collab_list_bot_threads,
            crate::collaboration::commands::collab_create_bot_thread,
            crate::collaboration::commands::collab_update_bot_thread,
            crate::collaboration::commands::collab_delete_bot_thread,
            crate::collaboration::commands::collab_list_bot_workspace_files,
            crate::collaboration::commands::collab_read_bot_workspace_file,
            crate::collaboration::commands::collab_write_bot_workspace_file,
            crate::collaboration::commands::collab_delete_bot_workspace_file,
            crate::collaboration::commands::collab_import_bot_workspace_file,
            crate::collaboration::commands::collab_list_bot_local_skills,
            crate::collaboration::commands::collab_save_bot_local_skill,
            crate::collaboration::commands::collab_delete_bot_local_skill,
            crate::collaboration::commands::collab_export_bot_skill_to_library,
            crate::collaboration::commands::collab_list_bot_approvals,
            crate::collaboration::commands::collab_create_bot_approval,
            crate::collaboration::commands::collab_decide_bot_approval,
            crate::collaboration::commands::collab_export_bot_blueprint,
            crate::collaboration::commands::collab_import_bot_blueprint,
            crate::collaboration::commands::collab_list_bot_handoffs,
            crate::collaboration::commands::collab_open_bot_browser,
            crate::collaboration::commands::collab_list_bot_roster,
            crate::collaboration::commands::collab_update_bot_roster_prefs,
            crate::collaboration::commands::collab_mark_bot_read,
            crate::collaboration::commands::collab_list_bot_bg_tasks,
            crate::collaboration::commands::collab_dispatch_bot_bg_task,
            crate::collaboration::commands::collab_cancel_bot_bg_task,
            crate::collaboration::commands::collab_steer_bot_bg_task,
            crate::collaboration::commands::collab_get_agent,
            crate::collaboration::commands::collab_get_agent_revision,
            crate::collaboration::commands::collab_create_agent,
            crate::collaboration::commands::collab_update_agent,
            crate::collaboration::commands::collab_publish_agent,
            crate::collaboration::commands::collab_rollback_agent,
            crate::collaboration::commands::collab_set_agent_status,
            crate::collaboration::commands::collab_duplicate_agent,
            crate::collaboration::commands::collab_check_agent,
            crate::collaboration::commands::collab_bind_agent,
            crate::collaboration::commands::collab_unbind_agent,
            crate::collaboration::commands::collab_list_repository_agents,
            crate::collaboration::commands::collab_effective_config,
            crate::collaboration::commands::collab_capability_matrix,
            crate::collaboration::commands::collab_probe_engine,
            crate::collaboration::commands::collab_list_memories,
            crate::collaboration::commands::collab_add_memory,
            crate::collaboration::commands::collab_update_memory,
            crate::collaboration::commands::collab_delete_memory,
            crate::collaboration::commands::collab_clear_memories,
            crate::collaboration::commands::collab_memory_revisions,
            crate::collaboration::commands::collab_dispatch_intent,
            crate::collaboration::commands::collab_create_requirement,
            crate::collaboration::commands::collab_list_requirements,
            crate::collaboration::commands::collab_requirement_snapshot,
            crate::collaboration::commands::collab_requirements_for_session,
            crate::collaboration::commands::collab_events_since,
            crate::collaboration::commands::collab_list_messages,
            crate::collaboration::commands::collab_requeue_message,
            crate::collaboration::commands::collab_revise_requirement,
            crate::collaboration::commands::collab_control_requirement,
            crate::collaboration::commands::collab_transfer_owner,
            crate::collaboration::commands::collab_publish_plan,
            crate::collaboration::commands::collab_resolve_decision,
            crate::collaboration::commands::collab_task_detail,
            crate::collaboration::commands::collab_explain_requirement,
            crate::collaboration::commands::collab_deliverables,
            crate::collaboration::commands::collab_refresh_acceptance,
            crate::collaboration::commands::collab_accept,
            crate::collaboration::commands::collab_merge_changes,
            crate::collaboration::commands::collab_usage_summary,
            crate::collaboration::commands::collab_import_v1,
            crate::collaboration::commands::collab_legacy_history,
            crate::collaboration::commands::collab_set_legacy_target,
            crate::collaboration::commands::collab_claim,
            crate::collaboration::commands::collab_confirm_launch,
            crate::collaboration::commands::collab_bind_session,
            crate::collaboration::commands::collab_heartbeat,
            crate::collaboration::commands::collab_finish_attempt,
            crate::collaboration::commands::collab_request_stop,
            crate::collaboration::commands::collab_mark_stop_pending,
            crate::collaboration::commands::collab_reconcile,
            crate::collaboration::commands::collab_active_attempts,
            crate::collaboration::commands::collab_bridge_status,
            crate::collaboration::commands::collab_run_verification,
            crate::collaboration::commands::collab_revalidate_artifact,
            crate::collaboration::commands::collab_invalidate_artifact,
            crate::collaboration::commands::collab_pending_runtime_stops,
            crate::collaboration::commands::collab_mark_runtime_stopped,
            crate::collaboration::commands::collab_list_resources,
            crate::collaboration::commands::collab_resource_versions,
            crate::collaboration::commands::collab_create_resource,
            crate::collaboration::commands::collab_publish_resource_version,
            crate::collaboration::commands::collab_grant_resource,
            crate::collaboration::commands::collab_revoke_resource_grant,
            crate::collaboration::commands::collab_set_resource_visibility,
            crate::collaboration::commands::collab_archive_resource,
            crate::collaboration::commands::collab_search_resources,
            crate::collaboration::commands::collab_read_resource,
            crate::collaboration::commands::collab_subscribe_resource,
            crate::collaboration::commands::collab_resource_updates,
            crate::collaboration::commands::collab_suggest_resource,
            crate::collaboration::commands::collab_list_resource_suggestions,
            crate::collaboration::commands::collab_resolve_resource_suggestion,
            crate::collaboration::commands::collab_list_spaces,
            crate::collaboration::commands::collab_create_space,
            crate::collaboration::commands::collab_set_space_member,
            crate::collaboration::commands::collab_due_outbox,
            crate::collaboration::commands::collab_ack_outbox,
            crate::collaboration::commands::collab_channel_inbox,
            crate::collaboration::commands::collab_mark_inbox_read,
            execution_environment_dispatch_commands::upsert_execution_environment_dispatch_batch,
            execution_environment_dispatch_commands::upsert_execution_environment_dispatch_item,
            execution_environment_dispatch_commands::list_execution_environment_dispatches_for_anchor,
            execution_environment_dispatch_commands::list_execution_environment_dispatches_for_repository,
            session_feedback_loop_commands::upsert_session_feedback_loop_history,
            session_feedback_loop_commands::list_session_feedback_loop_history,
            session_feedback_loop_commands::insert_session_feedback_patch_effectiveness_batch,
            session_feedback_loop_commands::list_session_feedback_patch_effectiveness,
            session_feedback_loop_commands::attach_session_feedback_patch_scores,
            harness_evolution::commands::harness_create_or_consolidate_experience,
            harness_evolution::commands::harness_list_experiences,
            harness_evolution::commands::harness_update_experience,
            harness_evolution::commands::harness_delete_experience,
            harness_evolution::commands::harness_retrieve_experiences,
            harness_evolution::commands::harness_run_stale_decay_sweep,
            harness_evolution::commands::harness_create_skill_draft,
            harness_evolution::commands::harness_list_skill_drafts,
            harness_evolution::commands::harness_preview_skill_draft,
            harness_evolution::commands::harness_install_skill_draft,
            harness_evolution::commands::harness_reject_skill_draft,
            harness_evolution::commands::harness_rollback_skill_draft,
            harness_evolution::commands::harness_list_repo_skills_catalog,
            harness_evolution::commands::harness_create_rule_proposal,
            harness_evolution::commands::harness_list_rule_proposals,
            harness_evolution::commands::harness_preview_rule_proposal,
            harness_evolution::commands::harness_apply_rule_proposal,
            harness_evolution::commands::harness_reject_rule_proposal,
            harness_evolution::commands::harness_rollback_rule_proposal,
            harness_evolution::commands::harness_promote_experience_to_rule,
            harness_evolution::commands::harness_record_distillation_run,
            harness_evolution::commands::harness_get_session_distillation_cursor,
            harness_evolution::commands::harness_list_distillation_runs,
            harness_evolution::commands::harness_record_injection_snapshot,
            harness_evolution::commands::harness_resolve_session_attribution,
            harness_evolution::commands::harness_detect_verification_checks,
            harness_evolution::commands::harness_get_verification_profile,
            harness_evolution::commands::harness_save_verification_profile,
            harness_evolution::commands::harness_run_verification_gate,
            harness_evolution::commands::harness_list_verification_runs,
            harness_evolution::commands::harness_list_skill_metrics,
            harness_evolution::commands::harness_resolve_session_attribution_v2,
            harness_evolution::commands::harness_retire_installed_skill,
            harness_evolution::commands::harness_preview_compiler_sync,
            harness_evolution::commands::harness_apply_compiler_sync,
            harness_evolution::commands::harness_rollback_compiler_sync,
            harness_evolution::commands::harness_upsert_eval_case,
            harness_evolution::commands::harness_list_eval_cases,
            harness_evolution::commands::harness_delete_eval_case,
            harness_evolution::commands::harness_create_eval_run,
            harness_evolution::commands::harness_record_eval_case_result,
            harness_evolution::commands::harness_finalize_eval_run,
            harness_evolution::commands::harness_cancel_eval_run,
            harness_evolution::commands::harness_list_eval_runs,
            harness_evolution::commands::harness_get_eval_run_detail,
            harness_evolution::commands::harness_prepare_eval_worktree,
            harness_evolution::commands::harness_cleanup_eval_worktree,
            harness_evolution::commands::harness_create_arena_run,
            harness_evolution::commands::harness_prepare_arena_worktree,
            harness_evolution::commands::harness_collect_worktree_diff_stat,
            harness_evolution::commands::harness_update_arena_entry,
            harness_evolution::commands::harness_finalize_arena_run,
            harness_evolution::commands::harness_cleanup_arena_run_worktrees,
            harness_evolution::commands::harness_adopt_arena_winner,
            harness_evolution::commands::harness_list_arena_runs,
            harness_evolution::commands::harness_get_arena_run_detail,
            harness_evolution::commands::harness_recommend_engines,
            harness_evolution::commands::harness_list_audit_logs,
            harness_evolution::commands::harness_get_repo_health,
            crate::worktree_inbox::worktree_inbox_create_task,
            crate::worktree_inbox::worktree_inbox_prepare_worktree,
            crate::worktree_inbox::worktree_inbox_update_task,
            crate::worktree_inbox::worktree_inbox_inspect_diff,
            crate::worktree_inbox::worktree_inbox_list_tasks,
            crate::worktree_inbox::worktree_inbox_get_summary,
            crate::worktree_inbox::worktree_inbox_accept_task,
            crate::worktree_inbox::worktree_inbox_request_changes,
            crate::worktree_inbox::worktree_inbox_discard_task,
            crate::worktree_inbox::worktree_inbox_cleanup_worktree,
            crate::worktree_inbox::worktree_inbox_rebase_onto_head,
            crate::worktree_inbox::worktree_inbox_continue_rebase,
            crate::worktree_inbox::worktree_inbox_abort_rebase,
            crate::worktree_pr::worktree_inbox_check_gh_status,
            crate::worktree_pr::worktree_inbox_push_and_create_pr,
            crate::worktree_pr::worktree_inbox_push_branch,
            crate::worktree_pr::worktree_inbox_sync_pr_status,
            crate::worktree_preview::worktree_preview_start,
            crate::worktree_preview::worktree_preview_stop,
            crate::worktree_preview::worktree_preview_list,
            crate::worktree_preview::worktree_preview_save_ui_verify,
            crate::worktree_autonomy::worktree_autonomy_get_policy,
            crate::worktree_autonomy::worktree_autonomy_save_policy,
            crate::worktree_autonomy::worktree_autonomy_check_budget,
            crate::worktree_autonomy::worktree_autonomy_reconcile_interrupted,
            crate::worktree_autonomy::worktree_autonomy_evaluate_task,
            crate::worktree_triggers::worktree_triggers_get_rule,
            crate::worktree_triggers::worktree_triggers_save_rule,
            crate::worktree_triggers::worktree_triggers_list_events,
            crate::worktree_triggers::worktree_triggers_poll_github_issues,
            crate::worktree_triggers::worktree_triggers_comment_issue,
            crate::worktree_triggers::worktree_triggers_unlock_dependents,
            crate::incident_pipeline::incident_ingest_signal,
            crate::incident_pipeline::incident_list_runs,
            crate::incident_pipeline::incident_get_summary,
            crate::incident_pipeline::incident_update_stage,
            crate::incident_pipeline::incident_probe_url,
            crate::incident_pipeline::incident_dismiss_run,
            crate::incident_pipeline::incident_resolve_run,
            terminal_quick_commands_commands::list_terminal_quick_commands,
            terminal_quick_commands_commands::save_terminal_quick_commands,
            app_state_commands::workflow_run_commands::get_workflow_run,
            app_state_commands::workflow_run_commands::set_workflow_run,
            app_state_commands::workflow_run_commands::list_workflow_runs,
            app_state_commands::workflow_run_commands::append_workflow_event,
            app_state_commands::workflow_run_commands::migrate_workflow_session_tab_references,
            app_state_commands::workflow_run_commands::list_workflow_events,
            workspace_commands::open_in_finder,
            workspace_commands::write_text_file_absolute,
            workspace_commands::open_claude_user_agents_dir,
            workspace_commands::get_claude_user_agents_dir,
            workspace_commands::open_workspace_in,
            #[cfg(target_os = "macos")]
            workspace_commands::macos_open_terminal_with_command,
            #[cfg(target_os = "macos")]
            macos_terminal_detect::macos_detect_terminals,
            chrome_devtools_monitor::chrome_devtools_monitor_start,
            chrome_devtools_monitor::chrome_devtools_monitor_stop,
            chrome_devtools_monitor::chrome_devtools_monitor_reload,
            chrome_devtools_monitor::chrome_page_monitor_bridge_status,
            chrome_devtools_monitor::chrome_page_monitor_extension_dir,
            chrome_devtools_monitor::chrome_page_monitor_download_extension,
            chrome_devtools_monitor::chrome_page_monitor_open_extension_dir,
            stagehand_browse::stagehand_browse_probe,
            stagehand_browse::stagehand_browse_install_deps,
            stagehand_browse::stagehand_browse_update,
            stagehand_browse::stagehand_browse_load_config,
            stagehand_browse::stagehand_browse_save_config,
            stagehand_browse::stagehand_browse_latest_report,
            stagehand_browse::stagehand_browse_daemon_status,
            stagehand_browse::stagehand_browse_daemon_stop,
            stagehand_browse::stagehand_browse_start,
            stagehand_browse::stagehand_browse_stop,
            stagehand_browse::stagehand_browse_call,
            stagehand_browse::stagehand_browse_exec,
            web_preview::web_preview_create,
            web_preview::web_preview_navigate,
            web_preview::web_preview_go_back,
            web_preview::web_preview_go_forward,
            web_preview::web_preview_reload,
            web_preview::web_preview_stop,
            web_preview::web_preview_set_zoom,
            web_preview::web_preview_set_bounds,
            web_preview::web_preview_set_visible,
            web_preview::web_preview_focus,
            web_preview::web_preview_read_state,
            web_preview::web_preview_close,
            web_preview::web_preview_close_all,
            web_preview::web_preview_clear_browsing_data,
            crate::web_automation::web_preview_automate,
            crate::web_automation::web_preview_cancel_automation,
            crate::web_automation::web_preview_cancel_all_automation,
            code_review_commands::code_review_collect_diff,
            code_review_commands::code_review_save_run,
            code_review_commands::code_review_list_runs,
            code_review_commands::code_review_delete_run,
            crate::open_code_review::open_code_review_status,
            crate::open_code_review::open_code_review_run,
            crate::open_code_review::open_code_review_cancel,
            crate::open_code_review_setup::open_code_review_setup_sources,
            crate::open_code_review_setup::open_code_review_setup,
            crate::session_title_ai::generate_session_title,
            git_commands::git_status,
            git_commands::git_status_summary,
            git_commands::git_workspaces_dirty_status,
            git_commands::git_commit_message_context,
            git_commands::git_stage,
            git_commands::git_stage_paths,
            git_commands::git_stage_all,
            git_commands::git_unstage,
            git_commands::git_unstage_all,
            git_commands::git_commit,
            git_commands::git_push,
            git_commands::git_pull,
            git_commands::git_fetch,
            git_commands::git_show_revision,
            git_commands::git_discard,
            git_commands::git_discard_all,
            git_commands::git_log,
            git_commands::git_graph,
            git_commands::git_commit_detail,
            git_commands::git_compare_commits,
            git_commands::git_compare_branches,
            git_commands::git_compare_branches_page,
            git_commands::git_create_tag,
            git_commands::git_push_tag,
            git_commands::git_delete_tag,
            git_commands::git_blame_file,
            git_commands::git_checkout_revision,
            git_commands::git_cherry_pick,
            git_commands::git_merge,
            git_commands::git_revert,
            git_commands::git_reset,
            git_commands::git_init,
            git_commands::prepare_empty_repository_dir,
            git_commands::git_clone_repository,
            git_commands::git_remote_url,
            git_commands::git_list_branches,
            git_commands::git_checkout_branch,
            git_commands::git_create_branch,
            git_commands::git_delete_branch,
            git_commands::git_worktree_list,
            git_commands::git_worktree_remove,
            git_commands::git_worktree_add_omc_batch,
            git_commands::git_flow_info,
            git_commands::git_flow_init,
            git_commands::git_flow_feature_start,
            git_commands::git_flow_feature_finish,
            git_commands::git_flow_release_start,
            git_commands::git_flow_release_finish,
            git_commands::git_flow_hotfix_start,
            git_commands::git_flow_hotfix_finish,
            workspace_commands::start_git_watcher,
            workspace_commands::stop_git_watcher,
            workspace_commands::run_shell_command,
            workspace_commands::spawn_shell_command,
            repository_files::cancel_repository_search,
            repository_files::search_repository_files,
            repository_files::search_repository_file_contents,
            repository_files::path_is_accessible_directory,
            repository_files::list_repository_explorer_entries,
            repository_files::list_repository_explorer_children,
            repository_files::list_repository_explorer_children_compact,
            repository_files::list_repository_explorer_subtree,
            repository_files::create_repository_file,
            repository_files::create_repository_directory,
            repository_files::delete_repository_entry,
            repository_files::rename_repository_entry,
            java_index::java_index_warmup,
            java_index::java_index_invalidate,
            java_index::java_index_resolve_type,
            java_index::java_index_find_implementations,
            java_index::java_index_find_usages,
            java_index::java_index_search_symbols,
            java_index::java_index_has_subtypes,
            qwen_tts::prepare_qwen_tts_mcp,
            qwen_tts::add_codex_stdio_mcp,
            qwen_tts::list_codex_mcp_config,
            qwen_tts::remove_codex_mcp_server,
            searxng::test_searxng_instance,
            wise_image_gen::prepare_wise_image_gen_mcp,
            wise_video_gen::prepare_wise_video_gen_mcp,
            project_relative_files::detect_workspace_sdd_signals,
            project_relative_files::read_project_relative_file,
            project_relative_files::read_first_project_relative_file,
            project_relative_files::read_project_relative_file_for_editor,
            project_relative_files::stat_project_relative_file,
            project_relative_files::probe_project_paths,
            project_relative_files::read_project_relative_file_base64,
            project_relative_files::read_chat_audio_base64,
            project_relative_files::read_chat_image_base64,
            project_relative_files::read_chat_video_base64,
            project_relative_files::read_chat_mermaid_text,
            project_relative_files::list_project_relative_directory,
            project_relative_files::write_project_relative_file,
            project_relative_files::append_project_relative_file,
            project_relative_files::read_wise_relative_file,
            project_relative_files::append_wise_relative_file,
            openspec_bootstrap::bootstrap_openspec_if_missing,
            claude_commands::terminal::terminal_open,
            claude_commands::terminal::terminal_open_background_script,
            claude_commands::terminal::terminal_attach,
            claude_commands::terminal::terminal_list,
            claude_commands::terminal::terminal_get,
            claude_commands::terminal::terminal_update_title,
            claude_commands::terminal::terminal_write,
            claude_commands::terminal::terminal_scroll,
            claude_commands::terminal::terminal_resize,
            claude_commands::terminal::terminal_set_theme,
            claude_commands::terminal::terminal_close,
            claude_commands::terminal::terminal_close_repository_runner,
            claude_llm_proxy::list_claude_llm_proxy_records,
            claude_llm_proxy::clear_claude_llm_proxy_records,
            claude_llm_proxy::get_claude_llm_proxy_status,
            claude_llm_proxy::get_claude_llm_proxy_config,
            claude_llm_proxy::set_claude_llm_proxy_config,
            claude_llm_proxy::set_claude_llm_proxy_records_stream,
            claude_commands::execute_claude_code,
            codex_commands::execute_codex_code,
            codex_commands::codex_auth_status,
            codex_commands::codex_login_chatgpt,
            codex_commands::codex_login_api_key,
            codex_rpc_commands::execute_codex_rpc,
            codex_models::codex_list_models,
            codex_rpc_commands::interrupt_codex_rpc,
            codex_rpc_commands::shutdown_codex_rpc,
            codex_rpc_commands::get_codex_rpc_runtime_status,
            codex_rpc_commands::set_codex_rpc_persistent,
            codex_rpc_commands::respond_codex_rpc_approval,
            codex_rpc_commands::list_codex_rpc_mcp_servers,
            codex_rpc_commands::read_codex_account_rate_limits,
            codex_rpc_commands::call_codex_rpc_mcp_tool,
            codex_rpc_commands::start_codex_rpc_mcp_oauth,
            codex_rpc_commands::respond_codex_rpc_mcp_elicitation,
            codex_rpc_commands::exec_codex_rpc_command,
            codex_rpc_commands::terminate_codex_rpc_command,
            codex_rpc_commands::write_codex_rpc_command_stdin,
            codex_rpc_commands::resize_codex_rpc_command,
            codex_rpc_commands::codex_rpc_fs_read_file,
            codex_rpc_commands::codex_rpc_fs_write_file,
            codex_rpc_commands::codex_rpc_fs_create_directory,
            codex_rpc_commands::codex_rpc_fs_get_metadata,
            codex_rpc_commands::codex_rpc_fs_read_directory,
            codex_rpc_commands::codex_rpc_fs_remove,
            codex_rpc_commands::codex_rpc_fs_copy,
            codex_rpc_commands::codex_rpc_fs_watch,
            codex_rpc_commands::codex_rpc_fs_unwatch,
            codex_rpc_commands::list_codex_rpc_threads,
            codex_rpc_commands::archive_codex_rpc_thread,
            codex_rpc_commands::unarchive_codex_rpc_thread,
            codex_rpc_commands::delete_codex_rpc_thread,
            codex_rpc_commands::fork_codex_rpc_thread,
            codex_rpc_commands::read_codex_rpc_thread,
            codex_rpc_commands::set_codex_rpc_thread_goal,
            codex_rpc_commands::get_codex_rpc_thread_goal,
            codex_rpc_commands::clear_codex_rpc_thread_goal,
            codex_rpc_commands::steer_codex_rpc_turn,
            codex_rpc_commands::start_codex_rpc_review,
            codex_rpc_commands::list_codex_rpc_skills,
            codex_rpc_commands::respond_codex_rpc_dynamic_tool,
            codex_rpc_disk::load_codex_rpc_session_jsonl_command,
            codex_rpc_disk::list_codex_rpc_disk_sessions,
            opencode_commands::execute_opencode_code,
            opencode_commands::opencode_list_models,
            qoder_commands::execute_qoder_code,
            qoder_commands::qoder_list_models,
            antigravity_commands::execute_antigravity_code,
            antigravity_commands::antigravity_list_models,
            claude_commands::resume_claude_code,
            claude_commands::spawn_streaming_session,
            claude_commands::send_user_message_to_session,
            claude_commands::close_streaming_session,
            claude_commands::cancel_claude_execution,
            claude_commands::cancel_claude_invocation,
            claude_commands::get_claude_spawn_slot_count,
            claude_commands::claude_submit_stdin_line,
            claude_commands::list_running_claude_sessions,
            system_resource::get_system_resource_snapshot,
            system_resource::kill_claude_host_process,
            claude_code_line_edits::get_claude_code_line_edits_snapshot,
            claude_code_usage::get_claude_code_usage_snapshot,
            claude_commands::get_claude_config_model,
            claude_commands::get_claude_model_picker_options,
            claude_config_dir::get_claude_user_settings_json_path,
            claude_config_dir::sanitize_claude_credentials_for_fcc,
            free_claude_code::get_free_claude_code_status,
            free_claude_code::start_free_claude_code_server,
            free_claude_code::stop_free_claude_code_server,
            free_claude_code::install_free_claude_code,
            free_claude_code::uninstall_free_claude_code,
            free_claude_code::open_free_claude_code_admin,
            free_claude_code::apply_free_claude_code_claude_settings,
            opencode_go_proxy::get_opencode_go_proxy_status,
            opencode_go_proxy::save_opencode_go_proxy_prefs,
            opencode_go_proxy::switch_opencode_go_proxy_model,
            opencode_go_proxy::set_opencode_go_proxy_config,
            opencode_go_proxy::apply_opencode_go_proxy_client_settings,
            opencode_go_proxy::apply_opencode_go_proxy_claude_settings,
            opencode_go_proxy::apply_opencode_go_proxy_codex_settings,
            opencode_go_proxy::list_opencode_go_proxy_models,
            opencode_go_proxy::validate_opencode_go_proxy_config,
            opencode_go_proxy::list_opencode_go_proxy_traces,
            opencode_go_proxy::clear_opencode_go_proxy_traces,
            fcc_traces::list_fcc_traces,
            fcc_traces::clear_fcc_traces,
            claude_model_profiles::get_claude_model_profile_store,
            claude_model_profiles::get_model_profile_effective_models,
            claude_model_profiles::upsert_claude_model_profile,
            claude_model_profiles::delete_claude_model_profile,
            claude_model_profiles::apply_claude_model_profile,
            claude_model_profiles::apply_claude_runtime_model,
            claude_model_profiles::apply_codex_runtime_model,
            claude_model_profiles::failover_to_next_model_profile,
            claude_model_profiles::set_claude_model_profile_auto_failover,
            claude_model_profiles::reorder_claude_model_profiles,
            claude_model_profiles::create_claude_model_profile,
            claude_model_profiles::create_claude_model_profile_from_current,
            claude_model_profiles::get_claude_user_settings_json,
            claude_model_profiles::get_codex_user_settings_json,
            claude_model_profiles::clear_codex_user_settings,
            claude_model_profiles::get_opencode_user_settings_json,
            claude_model_profiles::save_claude_user_settings_json,
            cc_switch_import::sync_claude_model_profiles_from_cc_switch,
            claude_commands::mcp::get_claude_mcp_status,
            claude_commands::mcp::get_claude_mcp_runtime_health,
            claude_commands::mcp::remove_claude_mcp_server,
            claude_commands::mcp::add_claude_mcp_server,
            cua_driver::get_cua_driver_status,
            cua_driver::check_cua_driver_permissions,
            cua_driver::install_cua_driver,
            cua_driver::macos_open_privacy_pane,
            computer_use::commands::computer_use_get_config,
            computer_use::commands::computer_use_save_config,
            computer_use::commands::computer_use_test_grounding,
            computer_use::commands::computer_use_gateway_status,
            computer_use::commands::computer_use_gateway_start,
            computer_use::commands::computer_use_gateway_stop,
            computer_use::commands::computer_use_set_paused,
            computer_use::commands::computer_use_sync_router_skill,
            computer_use::commands::computer_use_list_skills,
            computer_use::commands::computer_use_set_skill_status,
            computer_use::commands::computer_use_delete_skill,
            computer_use::commands::computer_use_list_trajectories,
            computer_use::commands::computer_use_list_distillation_candidates,
            computer_use::commands::computer_use_distill_trajectory,
            computer_use::commands::computer_use_skydive_snapshot,
            computer_use::commands::computer_use_skydive_show_companion,
            computer_use::commands::computer_use_skydive_hide_companion,
            computer_use::commands::computer_use_skydive_set_companion_height,
            computer_use::commands::computer_use_skydive_save_companion_position,
            computer_use::commands::computer_use_skydive_reset_position,
            computer_use::commands::computer_use_skydive_ping_point,
            computer_use::commands::computer_use_skydive_resolve_confirmation,
            computer_use::commands::computer_use_skydive_emergency_stop,
            computer_use::commands::computer_use_skydive_clear_events,
            computer_use::commands::computer_use_skydive_clear_annotations,
            computer_use::commands::computer_use_skydive_run_demo,
            computer_use::commands::computer_use_skydive_list_running_apps,
            #[cfg(target_os = "macos")]
            crate::macos_microphone::macos_request_microphone_access,
            #[cfg(target_os = "macos")]
            crate::macos_speech::macos_local_speech_capabilities,
            #[cfg(target_os = "macos")]
            crate::macos_speech::macos_transcribe_composer_wav,
            #[cfg(target_os = "macos")]
            crate::macos_speech_stream::macos_streaming_speech_start,
            #[cfg(target_os = "macos")]
            crate::macos_speech_stream::macos_streaming_speech_append_pcm,
            #[cfg(target_os = "macos")]
            crate::macos_speech_stream::macos_streaming_speech_finish,
            #[cfg(target_os = "macos")]
            crate::macos_speech_stream::macos_streaming_speech_cancel,
            crate::sherpa_sensevoice::composer_sherpa_speech_capabilities,
            crate::sherpa_sensevoice::composer_sherpa_download_models,
            crate::sherpa_sensevoice::composer_sherpa_cancel_download_models,
            crate::sherpa_sensevoice::composer_sherpa_speech_start,
            crate::sherpa_sensevoice::composer_sherpa_speech_append_pcm,
            crate::sherpa_sensevoice::composer_sherpa_speech_finish,
            crate::sherpa_sensevoice::composer_sherpa_speech_cancel,
            skills_sh::skills_sh_search,
            skills_sh::skills_cli_add_from_registry,
            skills_sh::skills_cli_remove_from_registry,
            claude_commands::plugin_market::claude_plugin_market_bootstrap,
            claude_commands::plugin_market::claude_plugin_list_installed,
            claude_commands::plugin_market::claude_plugin_install,
            claude_commands::plugin_market::claude_plugin_scan_marketplace_source,
            claude_commands::plugin_market::claude_plugin_uninstall,
            claude_commands::mcp::set_claude_mcp_server_enabled,
            claude_commands::mcp::materialize_claude_spawn_mcp_config,
            claude_commands::get_claude_hooks_status,
            claude_commands::is_omc_plugin_installed,
            claude_commands::upsert_claude_hook,
            claude_commands::remove_claude_hook,
            claude_commands::set_claude_disable_all_hooks,
            claude_commands::memory::ensure_claude_rules_dir,
            claude_commands::memory::get_claude_memory_status,
            claude_commands::memory::set_claude_auto_memory_enabled,
            claude_commands::memory::read_claude_auto_memory_file,
            claude_commands::memory::save_claude_auto_memory_file,
            claude_commands::subagents::list_claude_subagents,
            claude_commands::subagents::list_claude_available_agents,
            claude_commands::subagents::create_claude_subagent,
            claude_commands::subagents::get_claude_subagent_detail,
            claude_commands::subagents::save_claude_subagent,
            claude_commands::subagents::delete_claude_subagent,
            claude_commands::project_skills::list_claude_project_skills,
            claude_commands::project_skills::list_claude_user_skills,
            claude_commands::project_skills::list_claude_plugin_cache_skills,
            claude_commands::project_skills::create_claude_project_skill,
            claude_commands::project_skills::delete_claude_project_skill,
            claude_commands::project_skills::list_claude_project_skill_files,
            claude_commands::project_skills::get_claude_project_skill_file,
            claude_commands::project_skills::save_claude_project_skill_file,
            claude_commands::project_skills::delete_claude_project_skill_file,
            claude_commands::project_skills::format_claude_project_skill_file,
            native_cli_sessions::list_native_cli_disk_sessions,
            native_cli_sessions::load_native_cli_session_transcript,
            native_cli_sessions::get_disk_transcript_revisions,
            claude_commands::disk_sessions::list_claude_disk_sessions,
            claude_commands::disk_sessions::load_claude_session_jsonl,
            claude_commands::subagent_transcripts::load_claude_subagent_jsonl,
            claude_commands::disk_sessions::delete_claude_disk_session,
            claude_commands::attachments::save_composer_image,
            claude_commands::attachments::save_composer_file,
            claude_commands::attachments::read_composer_image,
            claude_commands::attachments::capture_screenshot,
            claude_commands::attachments::save_screenshot_png,
            claude_commands::attachments::copy_screenshot_png,
            claude_commands::attachments::analyze_screenshot,
            claude_commands::attachments::wise_fetch_remote_image,
            claude_commands::attachments::wise_read_local_image,
            claude_commands::attachments::wise_read_clipboard_image,
            claude_commands::quick::run_claude_quick,
            claude_commands::claude_cli::run_claude_cli_command,
            wise_data_cleanup::open_wise_home_dir,
            wise_data_cleanup::list_wise_data_cleanup_categories,
            wise_data_cleanup::cleanup_wise_data_categories,
            composer_image_gc::get_composer_image_gc_stats,
            composer_image_gc::run_composer_image_gc_command,
            composer_image_gc::get_composer_image_gc_config,
            composer_image_gc::set_composer_image_gc_config,
            app_state_commands::load_session_tabs,
            app_state_commands::save_session_tabs,
            wise_mascot::wise_mascot_show,
            wise_mascot::wise_mascot_hide,
            wise_mascot::wise_mascot_is_visible,
            wise_mascot::wise_mascot_save_position,
            wise_mascot::wise_mascot_open_session,
            wise_mascot::wise_mascot_open_notifications,
            wise_mascot::wise_mascot_new_session,
            wise_mascot::wise_mascot_set_window_size,
            wise_island::wise_island_refresh_settings,
            wise_island::wise_island_notify_completion,
            wise_island::wise_island_completion_ready,
            wise_island::wise_island_completion_hide,
            wise_island::wise_island_open_session,
            wise_hud::wise_hud_toggle,
            wise_hud::wise_hud_enter,
            wise_hud::wise_hud_exit,
            wise_hud::wise_hud_snap_to_cursor,
            wise_hud::wise_hud_reset_layout,
            wise_hud::wise_hud_save_bounds,
            wise_hud::wise_hud_is_active,
            wise_hud::wise_focus_composer_surface,
            wise_hud::wise_hud_set_overlay_height,
            wise_hud::wise_hud_load_details_height,
            wise_hud::wise_hud_save_details_height,
            wise_hud::wise_hud_emit_to_main,
            wise_mascot::wise_notification_unread_total,
            wise_mascot::wise_notification_ingest,
            wise_mascot::wise_notification_mark_all_read,
            wise_mascot::wise_notification_mark_read,
            wise_mascot::wise_notification_mark_omc_direct_batch_read_for_batch,
            wise_mascot::wise_notification_list_recent,
            wise_mascot::wise_main_window_focus,
            main_window::wise_open_main_window,
            main_window::wise_close_main_workspace_window,
            main_window::wise_arrange_small_screen_windows,
            main_window::wise_toggle_window_fullscreen,
            main_window::wise_fs_debug_log,
            main_window::start_overlay_window_drag,
            main_window::end_overlay_window_drag,
            main_window::set_overlay_drag_cursor,
            wise_push::wise_push_start,
            wise_push::wise_push_stop,
            dingtalk_enterprise_bot::dingtalk_enterprise_bot_ping,
            dingtalk_enterprise_bot::dingtalk_enterprise_bot_oto_send_markdown,
            dingtalk_enterprise_bot::dingtalk_enterprise_bot_oto_send_image_by_url,
            dingtalk_enterprise_bot::dingtalk_enterprise_bot_oto_send_image_file,
            dingtalk_stream_gateway::dingtalk_stream_gateway_start,
            dingtalk_stream_gateway::dingtalk_stream_gateway_stop,
            dingtalk_stream_gateway::dingtalk_stream_gateway_is_running,
            dingtalk_stream_gateway::dingtalk_stream_gateway_status,
            remote_channels::feishu_webhook_send,
            remote_channels::feishu_webhook_test,
            remote_channels::wecom_webhook_send,
            remote_channels::wecom_webhook_test,
            remote_channels::telegram_bot_send_message,
            remote_channels::telegram_bot_test,
            remote_channels::generic_ws_start,
            remote_channels::generic_ws_stop,
            remote_channels::generic_ws_status,
            remote_channels::generic_ws_send_text,
            extensions::commands::extensions_list,
            extensions::commands::extensions_get_skills,
            extensions::commands::extensions_get_themes,
            extensions::commands::extensions_get_settings_declarations,
            extensions::commands::extensions_set_enabled,
            extensions::commands::extensions_get_permissions,
            extensions::commands::extensions_reload,
            extensions::commands::extensions_install_hello_world_example,
            extensions::commands::extensions_get_mcp_servers,
            extensions::commands::extensions_get_settings_tabs,
            extensions::commands::extensions_read_settings_tab_body,
            my_extensions::commands::my_extensions_library_list,
            my_extensions::commands::my_extensions_library_remove,
            my_extensions::commands::my_extensions_library_home,
            my_extensions::commands::my_extensions_library_update_name,
            my_extensions::commands::my_extensions_library_list_snapshot_tree,
            my_extensions::commands::my_extensions_library_get_content,
            my_extensions::commands::my_extensions_library_save_content,
            my_extensions::commands::my_extensions_library_create_snapshot_file,
            my_extensions::commands::my_extensions_library_create_snapshot_directory,
            my_extensions::commands::my_extensions_library_delete_snapshot_entry,
            my_extensions::commands::my_extensions_discover,
            my_extensions::commands::my_extensions_capture,
            my_extensions::commands::my_extensions_capture_all,
            my_extensions::commands::my_extensions_capture_from_path,
            my_extensions::commands::my_extensions_install_from_library,
            my_extensions::commands::my_extensions_install_hello_world,
            my_extensions::commands::my_extensions_sync_repository_scan,
            assistants::commands::assistants_list,
            assistants::commands::assistants_save_custom,
            assistants::commands::assistants_delete_custom,
            assistants::commands::assistants_delete,
            assistants::commands::assistants_get_system_prompt,
            assistants::commands::assistants_get_overrides,
            assistants::commands::assistants_list_overrides,
            assistants::commands::assistants_save_overrides,
            assistants::commands::assistants_reset_overrides,
            assistants::commands::assistants_resolve_runtime,
            skills::commands::skills_detect_external_paths,
            skills::commands::skills_scan_path,
            skills::commands::skills_read_instruction,
            skills::commands::skills_add_external_path,
            skills::commands::skills_remove_external_path,
            skills::commands::skills_list_external_paths,
            skills::commands::skills_import_copy,
            skills::commands::skills_import_symlink,
            skills::commands::skills_delete_imported,
            skills::commands::skills_export_symlink,
            skills::commands::skills_wise_home,
            skills::codex_user_skills::list_codex_user_skills,
            skills::antigravity_user_skills::list_antigravity_user_skills,
            agents_explorer::agents_explorer_scan,
            agents_explorer::agents_explorer_read_file,
            agent_registry::agent_registry_list,
            agent_registry::agent_registry_refresh,
            agent_registry::agent_registry_get,
            agent_registry::agent_registry_test_custom,
            agent_registry::agent_registry_save_custom,
            agent_registry::agent_registry_delete_custom,
            agent_registry::agent_registry_install_builtin,
            agent_registry::agent_registry_update_builtin,
            agent_registry::agent_registry_uninstall_builtin,
            agent_registry::agent_registry_check_latest,
            agent_registry::agent_registry_check_updates,
            cursor_agent::cursor_agent_get_status,
            cursor_agent::cursor_agent_set_api_key,
            cursor_agent::cursor_agent_clear_api_key,
            cursor_agent::cursor_agent_probe,
            cursor_agent::cursor_agent_probe_repository_files,
            cursor_agent::cursor_agent_probe_agent_write,
            cursor_agent::cursor_agent_list_models,
            cursor_agent::cursor_agent_read_spawn_mcp_servers,
            cursor_agent::load_cursor_session_jsonl_command,
            cursor_disk::list_cursor_disk_sessions,
            cursor_agent::execute_cursor_code,
            cursor_acp_commands::execute_cursor_acp,
            cursor_acp_commands::interrupt_cursor_acp,
            cursor_acp_commands::shutdown_cursor_acp,
            cursor_acp_commands::respond_cursor_acp_permission,
            cursor_acp_commands::respond_cursor_acp_question,
            cursor_acp_commands::respond_cursor_acp_plan,
            opencode_acp_commands::execute_opencode_acp,
            opencode_acp_commands::interrupt_opencode_acp,
            opencode_acp_commands::shutdown_opencode_acp,
            opencode_acp_commands::respond_opencode_acp_permission,
            opencode_acp_commands::respond_opencode_acp_question,
            opencode_acp_commands::respond_opencode_acp_plan,
            opencode_acp_commands::execute_deepseek_acp,
            opencode_acp_commands::interrupt_deepseek_acp,
            opencode_acp_commands::shutdown_deepseek_acp,
            opencode_acp_commands::respond_deepseek_acp_permission,
            opencode_acp_commands::respond_deepseek_acp_question,
            opencode_acp_commands::respond_deepseek_acp_plan,
            opencode_acp_commands::deepseek_list_models,
            opencode_acp_commands::execute_codebuddy_acp,
            opencode_acp_commands::interrupt_codebuddy_acp,
            opencode_acp_commands::shutdown_codebuddy_acp,
            opencode_acp_commands::respond_codebuddy_acp_permission,
            opencode_acp_commands::respond_codebuddy_acp_question,
            opencode_acp_commands::respond_codebuddy_acp_plan,
            opencode_acp_commands::codebuddy_list_models,
            deepseek_config::get_deepseek_harness_config,
            deepseek_config::save_deepseek_harness_config,
            mcp::commands::mcp_list_servers,
            mcp::commands::mcp_save_server,
            mcp::commands::mcp_delete_server,
            mcp::commands::mcp_test_connection,
            mcp::commands::mcp_supported_transports,
            a2a::commands::a2a_list_remote_agents,
            a2a::commands::a2a_list_global_peers,
            a2a::commands::a2a_discover_remote_agent,
            a2a::commands::a2a_save_remote_agent,
            a2a::commands::a2a_delete_remote_agent,
            a2a::commands::a2a_refresh_remote_agent,
            a2a::commands::a2a_send_message,
            a2a::commands::a2a_list_tasks,
            a2a::commands::a2a_get_task,
            a2a::commands::a2a_cancel_task,
            a2a::commands::a2a_clear_finished_tasks,
            a2a::commands::a2a_list_push_configs,
            a2a::commands::a2a_get_server_config,
            a2a::commands::a2a_save_server_config,
            a2a::commands::a2a_server_status,
            a2a::commands::a2a_server_start,
            a2a::commands::a2a_server_stop,
            a2a::commands::a2a_get_local_agent_cards,
            at_mention_shortcuts::cmd_register_at_mention_shortcuts,
            repository_action_shortcuts::cmd_register_repository_action_shortcuts,
        ])
        .build(tauri::tauri_build_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            // macOS：点击程序坞图标时 NSApplication 触发 Reopen。
            //
            // 配合 `on_window_event` 里把红点关闭改为 `app_handle().hide()`：dock 点击时
            // 系统会先 NSApp.unhide，再发 Reopen。这里显式再 `app.show()` 一次保证窗口栈
            // 归位（hide 之前已最小化等场景下也能覆盖），然后聚焦主窗口。
            #[cfg(target_os = "macos")]
            if matches!(event, tauri::RunEvent::Reopen { .. }) {
                let _ = app_handle.show();
                let _ = wise_mascot::wise_main_window_focus(app_handle.clone());
            }
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = &event {
                if crate::finder_import::handle_opened_urls(urls) {
                    let _ = wise_mascot::wise_main_window_focus(app_handle.clone());
                    crate::main_window::emit_to_primary_main_workspace_window(
                        app_handle,
                        "finder-import-request",
                        (),
                    );
                }
            }
            if matches!(event, tauri::RunEvent::Exit) {
                crate::app_shutdown::shutdown_managed_processes(app_handle);
            }
        });
}
