//! Opt-in macOS benchmark. Only the child process launched here is a target.
use super::executor::*;
use super::ComputerUseConfig;
use crate::wise_db::{open_migrated_test_connection, WiseDb};
use serde_json::{json, Value};
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::Duration;

struct Fixture(Child);
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn start_fixture(dir: &std::path::Path) -> Fixture {
    start_named_fixture(dir, "default")
}

fn start_named_fixture(dir: &std::path::Path, suffix: &str) -> Fixture {
    let contents = dir.join("Wise Automation Fixture.app/Contents");
    let binary = contents.join("MacOS/WiseAutomationFixture");
    std::fs::create_dir_all(binary.parent().unwrap()).unwrap();
    std::fs::write(
        contents.join("Info.plist"),
        r#"<plist version="1.0"><dict>
        <key>CFBundleIdentifier</key><string>dev.wise.automation-fixture</string>
        <key>CFBundleName</key><string>Wise Automation Fixture</string>
        <key>CFBundleExecutable</key><string>WiseAutomationFixture</string>
        <key>CFBundlePackageType</key><string>APPL</string>
        <key>LSUIElement</key><true/></dict></plist>"#
            .replace(
                "dev.wise.automation-fixture",
                &format!("dev.wise.automation-fixture.{suffix}"),
            ),
    )
    .unwrap();
    assert!(Command::new("/usr/bin/swiftc")
        .args(["../scripts/fixtures/ComputerUseFixture.swift", "-o"])
        .arg(&binary)
        .status()
        .unwrap()
        .success());
    assert!(Command::new("/usr/bin/codesign")
        .args(["--force", "--sign", "-"])
        .arg(contents.parent().unwrap())
        .status()
        .unwrap()
        .success());
    Fixture(
        Command::new(binary)
            .env_remove("WISE_SCREENSPOT_KEY")
            .env_remove("WISE_GROUNDING_API_KEY")
            .env("WISE_FIXTURE_LOG", dir.join("events"))
            .env("WISE_FIXTURE_VARIANT", suffix)
            .spawn()
            .unwrap(),
    )
}

#[tokio::test]
#[ignore = "requires macOS, Swift, and an authorized cua-driver"]
async fn native_desktop_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let fixture = start_fixture(dir.path());
    let pid = fixture.0.id() as i64;
    let config = ComputerUseConfig::default();
    let db = WiseDb(Mutex::new(open_migrated_test_connection()));
    let session = format!("wise-test-{pid}");
    let reference = format!("wise-reference-{pid}");
    let mut addr = None;
    for _ in 0..30 {
        addr = resolve_target_window(
            Some(pid),
            None,
            None,
            Some("Wise Automation Fixture"),
            false,
            Some(&session),
        )
        .await
        .ok();
        if addr.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let (matched, wid) = addr.expect("fixture missing");
    assert_eq!(matched, pid);
    let inspect = InspectRequest {
        pid: Some(pid),
        window_id: Some(wid),
        session: Some(session.clone()),
        ..Default::default()
    };
    let batch = |label: &str, steps: Value| -> BatchActionRequest {
        serde_json::from_value(json!({"pid":pid,"windowId":wid,"session":label,"steps":steps}))
            .unwrap()
    };
    let events = || std::fs::read_to_string(dir.path().join("events")).unwrap_or_default();
    let snap = desktop_inspect(&config, &inspect).await.unwrap();
    assert_eq!(snap["window_title"], "Wise Automation Fixture");
    // No app hint: the actual PID must still enforce the user's blocklist.
    let mut blocked = config.clone();
    blocked.safety_guard_enabled = true;
    blocked.protected_apps = vec![
        "dev.wise.automation-fixture".into(),
        "Wise Automation Fixture".into(),
    ];
    let blocked_shot = InspectRequest {
        include_screenshot: true,
        ..inspect.clone()
    };
    assert!(desktop_inspect(&blocked, &blocked_shot)
        .await
        .unwrap_err()
        .contains("SAFETY_GUARD_PROTECTED_APP"));
    let denied = execute_act_batch(
        &db,
        &blocked,
        batch(
            &session,
            json!([
                {"action":"click","role":"button","name":"验证点击"}
            ]),
        ),
    )
    .await
    .unwrap_err();
    assert!(denied.contains("SAFETY_GUARD_PROTECTED_APP"));
    assert_eq!(events(), "");
    println!("protected PID blocked before screenshot and click");
    // Prime both sessions identically. Restore driver defaults on the reference only.
    for label in [&reference, &session] {
        let report = execute_act_batch(
            &db,
            &config,
            batch(
                label,
                json!([{"action":"wait_for","textContains":"验证点击"}]),
            ),
        )
        .await
        .unwrap();
        assert!(report.ok, "{report:?}");
    }
    call_cua_tool_with_session("set_agent_cursor_motion", &json!({
        "style":"signature_arc","timing":"steady","glide_duration_ms":0,"dwell_after_click_ms":80,
        "effects":{"trail":"default","glow":"default","squish":"default"}
    }),Some(&reference),5).await.unwrap();
    let motion =
        call_cua_tool_with_session("get_agent_cursor_state", &json!({}), Some(&session), 5)
            .await
            .unwrap();
    assert_eq!(
        motion["motion"]["glide_duration_ms"].as_f64(),
        Some(105.0),
        "{motion}"
    );
    let mut driver_config = config.clone();
    driver_config.native_ax_actions = false;
    let control = super::control::Control::default();
    let mut timings = [vec![], vec![], vec![], vec![]];
    let mut native_writes = 0;
    let mut native_checks = 0;
    let mut expected = String::new();
    let rounds = std::env::var("WISE_CU_ROUNDS")
        .ok()
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(5)
        .clamp(1, 50);
    for round in 0..rounds {
        // Rotate the order so one route cannot always benefit from warm state.
        for offset in 0..4 {
            let mode = (round + offset) % 4;
            let label = if mode == 0 { &reference } else { &session };
            let text = format!("Wise 中文 {round}-{mode}");
            let title = format!("已完成：{text}");
            let req = batch(
                label,
                json!([
                    {"action":"set_value","role":"textfield","name":"测试输入","value":text},
                    {"action":"click","role":"button","name":"验证点击"},
                    {"action":"wait_for","textContains":title,"timeoutMs":1500}
                ]),
            );
            let variant = if mode < 2 { &driver_config } else { &config };
            let task = execute_act_batch(&db, variant, req);
            let report = if mode == 0 {
                task.await
            } else if mode == 2 {
                // Same native writes, only the final condition is delegated.
                super::native_ax::DRIVER_READS
                    .scope((), control.run(task))
                    .await
                    .unwrap()
            } else {
                control.run(task).await.unwrap()
            }
            .unwrap();
            let writes = report
                .steps
                .iter()
                .filter(|s| s.route_tier == "R3-AX")
                .count();
            if mode == 3 {
                native_writes += writes;
                native_checks += usize::from(
                    report
                        .steps
                        .last()
                        .is_some_and(|step| step.route_tier == "R3-AX-check"),
                );
            } else if mode < 2 {
                assert_eq!(writes, 0);
            }
            assert!(report.ok, "{report:?}");
            assert_eq!(report.completed_steps, 3);
            assert!(report.final_state_summary.as_ref().unwrap()["snapshot_id"].is_string());
            if mode == 3 && report.steps[2].route_tier == "R3-AX-check" {
                let observed = report.final_state_summary.as_ref().unwrap();
                assert_eq!(observed["window_title"], title);
                assert!(observed.get("screenshot").is_none());
            }
            timings[mode].push(report.total_duration_ms);
            expected.push_str(&format!("{text}\n"));
            assert_eq!(events(), expected);
            assert_eq!(
                desktop_inspect(&config, &inspect).await.unwrap()["window_title"],
                title
            );
        }
    }
    println!(
        "{native_writes}/{} eligible operations used direct AX",
        rounds * 2
    );
    if std::env::var_os("WISE_CU_REQUIRE_DIRECT_AX").is_some() {
        assert!(native_writes > 0, "expected an authorized native AX path");
        assert!(native_checks > 0, "expected a native final condition");
    }
    println!("{native_checks}/{rounds} final conditions verified via native AX");
    for (name, values) in [
        "reference",
        "wise-driver",
        "native-driver-check",
        "wise-native",
    ]
    .iter()
    .zip(timings.iter_mut())
    {
        values.sort_unstable();
        println!(
            "{name}: p50={}ms p95={}ms samples={values:?}",
            values[(rounds - 1) / 2],
            values[(rounds * 95).div_ceil(100) - 1]
        );
    }
    if native_writes > 0 {
        let old = desktop_inspect(
            &config,
            &InspectRequest {
                include_screenshot: true,
                session: Some(reference.clone()),
                ..inspect.clone()
            },
        )
        .await
        .unwrap();
        let edit = execute_act_batch(
            &db,
            &config,
            batch(
                &session,
                json!([
                    {"action":"set_value","role":"textfield","name":"测试输入","value":"新画面"}
                ]),
            ),
        )
        .await
        .unwrap();
        assert!(edit.ok, "{edit:?}");
        if edit.steps[0].route_tier == "R3-AX" {
            let stale = execute_act_batch(
                &db,
                &config,
                batch(
                    &reference,
                    json!([
                        {"action":"click","x":188,"y":338,"captureId":old["capture_id"]}
                    ]),
                ),
            )
            .await
            .unwrap_err();
            assert!(stale.contains("STALE_CAPTURE"), "{stale}");
            assert_eq!(events(), expected);
            println!("cross-session stale click rejected before dispatch");
        }
        let restore=execute_act_batch(&db,&config,batch(&session,json!([
            {"action":"set_value","role":"textfield","name":"测试输入","value":expected.lines().last().unwrap()}
        ]))).await.unwrap();
        assert!(restore.ok);
    }
    // A failed assertion must stop the suffix and never repeat the click.
    let partial = execute_act_batch(
        &db,
        &config,
        batch(
            &session,
            json!([
                {"action":"click","role":"button","name":"验证点击"},
                {"action":"assert_state","textContains":"不存在的内容","timeoutMs":150},
                {"action":"click","role":"button","name":"验证点击"}
            ]),
        ),
    )
    .await
    .unwrap();
    println!("failed assertion and stop: {}ms", partial.total_duration_ms);
    assert!(!partial.ok, "{partial:?}");
    assert_eq!(partial.completed_steps, 1);
    assert_eq!(partial.steps[1].index, 1);
    let last = expected.lines().last().unwrap().to_owned();
    expected.push_str(&format!("{last}\n"));
    assert_eq!(events(), expected);

    let start = std::time::Instant::now();
    let shot = desktop_inspect(
        &config,
        &InspectRequest {
            include_screenshot: true,
            parse_visual_regions: true,
            tree_format: Some("elements".into()),
            ..inspect.clone()
        },
    )
    .await
    .unwrap();
    let button = shot["elements"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["label"] == "验证点击")
        .unwrap();
    let frame = &button["frame"];
    let regions = &shot["visualRegions"];
    println!(
        "screenshot + OCR: {:?}, native OCR: {}ms",
        start.elapsed(),
        regions["durationMs"]
    );
    assert!(
        regions.is_object(),
        "missing OCR, valid frame={:?}, image present={}, skipped={:?}",
        shot["screenshot_frame_valid"],
        shot["screenshot"].is_string(),
        shot["visualRegionsSkipped"]
    );
    let verify_button = |x: i64, y: i64| {
        for (coord, key, size) in [(x, "x", "w"), (y, "y", "h")] {
            let origin =
                frame[key].as_f64().unwrap() - shot["window_bounds"][key].as_f64().unwrap();
            let point = coord as f64 / shot["screenshot_scale"].as_f64().unwrap();
            assert!((origin..origin + frame[size].as_f64().unwrap()).contains(&point));
        }
    };
    println!("OCR engine: {}", regions["engine"]);
    if std::env::var_os("WISE_CU_CHECK_TESSERACT").is_some() {
        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(shot["screenshot"].as_str().unwrap())
            .unwrap();
        let rows = super::ocr_fallback::recognize(
            &bytes,
            shot["screenshot_width"].as_u64().unwrap() as u32,
            shot["screenshot_height"].as_u64().unwrap() as u32,
            super::ocr_fallback::Language::Bilingual,
        )
        .await
        .unwrap();
        let labels = json!({"regions":rows});
        let (x, y, label) =
            match_visual_region_center(&labels, "验证点击").unwrap_or_else(|| panic!("{labels}"));
        assert_eq!(label.replace(' ', ""), "验证点击");
        verify_button(x, y);
        println!("Tesseract fallback at {x},{y}");
    }
    let (x, y, _) =
        match_visual_region_center(regions, "验证点击").unwrap_or_else(|| panic!("{regions}"));
    verify_button(x, y);
    // Re-reading identical bytes must not run Vision twice or carry over a
    // previous caller's filter. The matching frame must not start another recognizer.
    let repeated = super::vision_ocr::recognize_text_regions_from_base64(
        shot["screenshot"].as_str().unwrap(),
        shot["screenshot_width"].as_u64().unwrap() as u32,
        shot["screenshot_height"].as_u64().unwrap() as u32,
        1,
        0.0,
    )
    .await
    .unwrap();
    assert_eq!(repeated["reused"], true, "{repeated}");
    assert_eq!(repeated["regionCount"], 1);
    assert_eq!(repeated["truncated"], true);
    println!(
        "repeat OCR from identical pixels: {}ms",
        repeated["durationMs"]
    );
    if let Ok(port) = std::env::var("WISE_CU_MODEL_PORT") {
        let mut local = config.clone();
        local.grounding = super::VisualGroundingConfig {
            user_configured: true,
            provider: super::GroundingProvider::OpenaiCompat,
            base_url: format!("http://127.0.0.1:{}/v1", port.parse::<u16>().unwrap()),
            model: "MAI-UI-2B".into(),
            api_key: std::env::var("WISE_SCREENSPOT_KEY").unwrap_or_default(),
            normalized_1000: true,
            timeout_ms: 30000,
        };
        let latency = super::commands::computer_use_test_grounding(local.grounding.clone())
            .await
            .unwrap();
        println!("settings connection test: {latency}ms");
        let text_hit = locate_visual_in_window(
            &local,
            Some(pid),
            Some(wid),
            None,
            None,
            "验证点击",
            None,
            Some(&session),
            false,
        )
        .await
        .unwrap();
        assert!(text_hit.get("screenshot").is_none());
        assert!(matches!(
            text_hit["engine"].as_str(),
            Some("ax_frame" | "apple_vision_native" | "tesseract_local")
        ));
        assert_ne!(text_hit["captureId"], shot["capture_id"]);
        let icons = [
            "search magnifying glass icon",
            "settings gear icon",
            "notification bell icon",
        ];
        let proposal = LocateManyRequest {
            use_local_model: true,
            pid: Some(pid),
            window_id: Some(wid),
            app: None,
            window_title: None,
            targets: icons.map(String::from).to_vec(),
            include_screenshot: true,
        };
        let started = std::time::Instant::now();
        let grouped = desktop_locate_many(&local, &proposal, Some(&session)).await.unwrap();
        assert_eq!(grouped["modelRequested"], true);
        assert_eq!(grouped["ocrRequested"], false);
        assert_eq!(grouped["matchedCount"], 3);
        assert!(grouped["screenshot"].is_string());
        for (idx, name) in icons.iter().enumerate() {
            let entry = &grouped["results"][idx];
            assert_eq!(entry["target"], *name);
            let point = &entry["candidate"];
            assert_eq!(point["requiresVerification"], true);
            assert_eq!(point["engine"], "MAI-UI-2B");
            let scale = shot["screenshot_scale"].as_f64().unwrap();
            let x = point["x"].as_f64().unwrap() / scale;
            let y = (grouped["imageHeight"].as_f64().unwrap() - point["y"].as_f64().unwrap()) / scale;
            let left = (86 + 94 * idx) as f64;
            assert!((left..left + 60.0).contains(&x) && (175.0..215.0).contains(&y), "{name} at {x}, {y}");
        }
        assert_eq!(events(), expected);
        println!("MAI-UI: three proposals from one capture, no clicks, {}ms", started.elapsed().as_millis());
        for (idx, name) in icons.into_iter().enumerate() {
            let located = locate_visual_in_window(
                &local,
                Some(pid),
                Some(wid),
                None,
                None,
                name,
                None,
                Some(&session),
                true,
            )
            .await
            .unwrap();
            assert_eq!(located["requiresVerification"], true);
            let mcp = super::gateway::tool_mcp_result(located.clone(), false);
            assert_eq!(mcp["content"][1]["type"], "image");
            assert!(mcp["content"][0]["text"].as_str().unwrap().len() < 2000);
            let xx = located["x"].as_f64().unwrap() / shot["screenshot_scale"].as_f64().unwrap();
            let yy = (shot["screenshot_height"].as_f64().unwrap() - located["y"].as_f64().unwrap())
                / shot["screenshot_scale"].as_f64().unwrap();
            let left = (86 + 94 * idx) as f64;
            assert!(
                (left..left + 60.0).contains(&xx) && (175.0..215.0).contains(&yy),
                "{name} at {xx}, {yy}"
            );
            let acted = execute_act_batch(&db,&local,batch(&session,json!([
                {"action":"click","x":located["x"],"y":located["y"],"captureId":located["captureId"]}
            ]))).await.unwrap();
            assert!(acted.ok, "{acted:?}");
            expected.push_str(&format!("icon {idx}\n"));
            assert_eq!(events(), expected);
        }
        println!("3/3 icon-only targets verified by native event receipts");
        let absent = execute_act_batch(
            &db,
            &local,
            batch(
                &session,
                json!([
                    {"action":"visual_click","target":"nonexistent WISE-XYZ-43473 account button"}
                ]),
            ),
        )
        .await
        .unwrap();
        assert!(!absent.ok && absent.completed_steps == 0, "{absent:?}");
        assert_eq!(events(), expected);
        println!("absent target blocked without a click");
    }
    let visual = execute_act_batch(
        &db,
        &config,
        batch(
            &session,
            json!([
                {"action":"visual_click","target":"验证点击"}
            ]),
        ),
    )
    .await
    .unwrap();
    println!("visual click + observe: {}ms", visual.total_duration_ms);
    assert!(visual.ok, "{visual:?}");
    expected.push_str(&format!("{last}\n"));
    assert_eq!(events(), expected);
    // One genuine AX miss after a successful click must recover *only* the suffix.
    let recovered=execute_act_batch(&db,&config,batch(&session,json!([
        {"action":"click","role":"button","name":"验证点击"},
        {"action":"click","role":"button","name":"AXMissing123","fallbackVisualTarget":"验证点击","timeoutMs":120},
        {"action":"assert_state","textContains":format!("已完成：{last}")}
    ]))).await.unwrap();
    println!(
        "click + AX miss + OCR recovery + assertion: {}ms",
        recovered.total_duration_ms
    );
    assert!(recovered.ok, "{recovered:?}");
    assert_eq!(recovered.completed_steps, 3);
    assert!(!recovered.steps[0].auto_healed);
    assert!(recovered.steps[1].retried_with_visual && recovered.steps[1].auto_healed);
    expected.push_str(&format!("{last}\n{last}\n"));
    assert_eq!(events(), expected);

    let verify = desktop_verify(&VerifyRequest {
        pid: Some(pid),
        window_id: Some(wid),
        session: Some(session.clone()),
        expect: vec![json!({"window":{"exists":true}})],
        stable_samples: Some(1),
        timeout_ms: Some(500),
        ..Default::default()
    })
    .await
    .unwrap();
    assert_eq!(verify["status"], "satisfied", "{verify}");
    assert_eq!(verify["stable"], true);
    let scripted = desktop_run_script(&db,&config,&RunScriptRequest {
        session:Some(session.clone()),pid:Some(pid),window_id:Some(wid),
        script:r#"const app = await cua.getApp(wiseTarget);
            const state = await app.getState({include_screenshot:false});
            if (state.window_id !== wiseTarget.windowId || state.pid !== wiseTarget.pid) throw Error("wrong target");
            return state.window_title;"#.into(),..Default::default()
    }).await.unwrap();
    assert!(
        scripted.to_string().contains(&format!("已完成：{last}")),
        "{scripted}"
    );
    assert_eq!(events(), expected);
    assert!(cached_window_capture_id(Some(&session), pid, wid).is_none());
    let shot = desktop_inspect(
        &config,
        &InspectRequest {
            include_screenshot: true,
            include_accessibility_tree: Some(false),
            ..inspect.clone()
        },
    )
    .await
    .unwrap();
    let typed=execute_act_batch(&db,&config,batch(&session,json!([
        {"action":"type","x":(350.0*shot["screenshot_scale"].as_f64().unwrap()).round() as i64,
         "y":(shot["screenshot_height"].as_f64().unwrap()-141.0*shot["screenshot_scale"].as_f64().unwrap()).round() as i64,
         "text":"Z7","captureId":shot["capture_id"]},
        {"action":"assert_state","role":"textfield","name":"测试输入","valueContains":"Z7"}
    ]))).await.unwrap();
    assert!(typed.ok, "{typed:?}");
    assert_eq!(typed.completed_steps, 2);
    assert_eq!(events(), expected);
    let full = desktop_inspect(
        &config,
        &InspectRequest {
            include_screenshot: true,
            include_accessibility_tree: Some(false),
            ..inspect.clone()
        },
    )
    .await
    .unwrap();
    let sc = full["screenshot_scale"].as_f64().unwrap();
    let cy = (full["screenshot_height"].as_f64().unwrap() - 141.0 * sc).round();
    let cx = (320.0 * sc).round();
    let zoom = desktop_zoom(&ZoomRequest {
        session: Some(session.clone()),
        pid: Some(pid),
        window_id: Some(wid),
        x1: cx - 50.0,
        x2: cx + 50.0,
        y1: cy - 10.0,
        y2: cy + 10.0,
        ..Default::default()
    })
    .await
    .unwrap();
    assert_eq!(zoom["width"], 140);
    assert_eq!(zoom["height"], 28);
    let zoom_type = execute_act_batch(
        &db,
        &config,
        batch(
            &session,
            json!([
                {"action":"type","x":70,"y":14,"fromZoom":true,"text":"K9"},
                {"action":"assert_state","role":"textfield","name":"测试输入","valueContains":"K9"}
            ]),
        ),
    )
    .await
    .unwrap();
    assert!(zoom_type.ok, "{zoom_type:?}");
    assert_eq!(events(), expected, "zoom typing activated the window");
    for (max_dimension, x, name, text) in [
        (512, 372.0, "右侧短输入", "R7"),
        (1280, 302.0, "左侧短输入", "L8"),
    ] {
        let small = desktop_inspect(
            &config,
            &InspectRequest {
                include_screenshot: true,
                max_dimension: Some(max_dimension),
                include_accessibility_tree: Some(false),
                ..inspect.clone()
            },
        )
        .await
        .unwrap();
        let w = small["screenshot_width"].as_f64().unwrap();
        let h = small["screenshot_height"].as_f64().unwrap();
        // Top and left padding clip at zero. Width is capped at 500 px.
        let crop = desktop_zoom(&ZoomRequest {
            session: Some(session.clone()),
            pid: Some(pid),
            window_id: Some(wid),
            x1: 0.0,
            y1: 0.0,
            x2: w,
            y2: h,
            ..Default::default()
        })
        .await
        .unwrap();
        let px = (crop["width"].as_f64().unwrap() * x / 420.0).floor() as i64;
        let py = (crop["height"].as_f64().unwrap()
            * (1.0 - 15.0 / small["window_bounds"]["height"].as_f64().unwrap()))
        .floor() as i64;
        let type_req = batch(
            &session,
            json!([
                {"action":"type","x":px,"y":py,"fromZoom":true,"text":text},
                {"action":"assert_state","role":"textfield","name":name,"valueContains":text,"timeoutMs":550}
            ]),
        );
        let steps: Vec<_> = type_req.steps.iter().enumerate().collect();
        let (compiled, _) =
            compile_run_steps_segment(&type_req, Some((pid, wid)), &steps, &config, false).unwrap();
        assert_eq!(compiled["steps"][0]["tool"], "type_text", "{compiled}");
        let typed = execute_act_batch(&db, &config, type_req).await.unwrap();
        assert!(typed.ok, "{typed:?}");
        assert_eq!(events(), expected, "resampled input activated the window");
    }
    let clicked = execute_act_batch(
        &db,
        &config,
        batch(
            &session,
            json!([
                {"action":"click","role":"button","name":"验证点击","expectChange":true}
            ]),
        ),
    )
    .await
    .unwrap();
    assert!(clicked.ok, "{clicked:?}");
    assert_eq!(clicked.steps[0].state_changed, Some(true));
    let title = clicked.final_state_summary.as_ref().unwrap()["window_title"]
        .as_str()
        .unwrap();
    assert!(title.contains("K9"));
    expected.push_str(title.strip_prefix("已完成：").unwrap());
    expected.push('\n');
    assert_eq!(events(), expected);
    let unchanged = execute_act_batch(
        &db,
        &config,
        batch(
            &session,
            json!([
                {"action":"click","role":"button","name":"验证点击","expectChange":true},
                {"action":"click","role":"button","name":"验证点击"}
            ]),
        ),
    )
    .await
    .unwrap();
    assert!(!unchanged.ok, "{unchanged:?}");
    assert_eq!(
        unchanged.steps[0].state_changed,
        Some(false),
        "{unchanged:?}"
    );
    expected.push_str(title.strip_prefix("已完成：").unwrap());
    expected.push('\n');
    assert_eq!(events(), expected);
    let capture = desktop_inspect(
        &config,
        &InspectRequest {
            include_screenshot: true,
            include_accessibility_tree: Some(false),
            ..inspect.clone()
        },
    )
    .await
    .unwrap();
    let scale = capture["screenshot_scale"].as_f64().unwrap();
    let y = capture["screenshot_height"].as_f64().unwrap() - 93.0 * scale;
    let run_foreground = std::env::var("WISE_CU_FOREGROUND_DRAG").as_deref() == Ok("1");
    let frontmost = || {
        let out = Command::new("/usr/bin/osascript").args(["-l","JavaScript","-e",
            "ObjC.import('AppKit'); $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier"]).output().unwrap();
        assert!(out.status.success());
        String::from_utf8(out.stdout)
            .unwrap()
            .trim()
            .parse::<u32>()
            .unwrap()
    };
    let before = run_foreground.then(frontmost);
    let drag = execute_act_batch(
        &db,
        &config,
        batch(
            &session,
            json!([{
                "action":"drag","fromX":205.0*scale,"toX":365.0*scale,"fromY":y,"toY":y,
                "captureId":capture["capture_id"],
                "deliveryMode":if run_foreground {"foreground"} else {"background"}
            }]),
        ),
    )
    .await
    .unwrap();
    if run_foreground {
        assert!(drag.ok, "{drag:?}");
        assert_eq!(Some(frontmost()), before, "drag did not restore focus");
        let received = events();
        let trace = received.strip_prefix(&expected).unwrap();
        assert!(
            matches!(trace, "unexpected activation\ndrag ok\n" | "drag ok\n"),
            "{trace}"
        );
        println!("verified drag + observe: {}ms", drag.total_duration_ms);
    } else {
        assert!(
            !drag.ok
                && drag
                    .error
                    .as_deref()
                    .is_some_and(|e| e.contains("Background drag is unavailable")
                        || e.contains("background_unavailable")),
            "{drag:?}"
        );
        assert_eq!(events(), expected);
    }
    super::mcp_client::shutdown_cua_mcp_persistent().await;
}

/// Offscreen, repeatable bilingual OCR check. No user window or desktop
/// permissions. Keep this dataset separate from the public benchmark.
#[tokio::test]
#[ignore = "requires macOS Swift, Vision and the local bilingual OCR fallback"]
async fn bilingual_label_grid() {
    use base64::Engine;
    use std::collections::BTreeMap;
    // Exercise the gateway's nonblocking warmup while generating the
    // fixture, including its fallback if Vision is slow to initialize.
    super::vision_ocr::warm_local_vision();
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let generator = root.join("labels");
    assert!(Command::new("/usr/bin/swiftc")
        .args(["../scripts/fixtures/ComputerUseLabels.swift", "-o"])
        .arg(&generator)
        .status()
        .unwrap()
        .success());
    assert!(Command::new(generator)
        .arg(root)
        .status()
        .unwrap()
        .success());
    let queries: BTreeMap<String, Vec<(usize, String)>> =
        serde_json::from_slice(&std::fs::read(root.join("queries.json")).unwrap()).unwrap();
    let boxes: Vec<[i64; 4]> =
        serde_json::from_slice(&std::fs::read(root.join("expected.json")).unwrap()).unwrap();
    assert_eq!((queries.len(), boxes.len()), (36, 72));
    let mut hits = [0; 3];
    let mut misses = [0; 3];
    let mut supplemental = 0;
    let mut startup_hits = 0;
    for (i, (file, items)) in queries.iter().enumerate() {
        let bytes = std::fs::read(root.join(file)).unwrap();
        let (w, h) = decode_image_dimensions_from_bytes(&bytes).unwrap();
        if i % 3 == 0 && w >= 1000 {
            let rows = super::ocr_fallback::recognize(
                &bytes, w, h, super::ocr_fallback::Language::StartupEnglish,
            ).await.expect("startup OCR on high-resolution English controls");
            let payload = json!({"regions":rows});
            let index = super::visual_match::Index::new(&payload);
            for (id, label) in items {
                let (x, y, _) = index.find(label, 0).expect("expected an English button");
                let [l, t, width, height] = boxes[*id];
                assert!((l..l+width).contains(&x) && (t..t+height).contains(&y), "{file}: {label}");
                startup_hits += 1;
            }
        }
        let image = base64::engine::general_purpose::STANDARD.encode(bytes);
        let labels = items.iter().map(|(_, s)| s.as_str()).collect::<Vec<_>>();
        let regions = super::vision_ocr::locate_text(&image, w, h, &labels)
            .await
            .unwrap();
        if i % 3 != 0 {
            assert_ne!(regions["engine"], "apple_vision_latin", "{file}");
        }
        let index = super::visual_match::Proposals::new(&regions);
        for (id, label) in items {
            let Some((x, y, _, engine)) = index.find(label) else {
                misses[i % 3] += 1;
                continue;
            };
            supplemental += usize::from(engine == "tesseract_han");
            let [left, top, width, height] = boxes[*id];
            assert!(
                (left..left + width).contains(&x) && (top..top + height).contains(&y),
                "{file}: {label} returned ({x},{y}) via {engine}"
            );
            hits[i % 3] += 1;
        }
    }
    assert_eq!(startup_hits, 12);
    println!("Startup fallback hits {startup_hits}/12");
    println!("English, Chinese, mixed grid hits {hits:?}, abstentions {misses:?}, Chinese recoveries {supplemental}");
    for i in 0..3 {
        assert_eq!(hits[i] + misses[i], 24);
        assert!(hits[i] > 0);
    }
}

/// Invoked by scripts/bench-computer-use-screenspot.py with unlabeled inputs.
/// No device interaction. Reuse OCR only for questions with identical pixels.
#[tokio::test]
#[ignore = "requires the public ScreenSpot-v2 dataset and macOS Vision"]
async fn screenspot_desktop() {
    use super::vision_ocr::locate_text;
    use base64::Engine;
    use std::{collections::BTreeMap, fs, time::Instant};

    let root = std::path::PathBuf::from(std::env::var_os("WISE_SCREENSPOT_DIR").unwrap());
    let inputs: BTreeMap<String, Vec<(usize, String)>> =
        serde_json::from_slice(&fs::read(root.join("queries.json")).unwrap()).unwrap();
    let local = std::env::var("WISE_SCREENSPOT_MODEL").ok().map(|model| {
        let port = std::env::var("WISE_SCREENSPOT_PORT")
            .unwrap()
            .parse::<u16>()
            .unwrap();
        super::VisualGroundingConfig {
            user_configured: true,
            provider: super::GroundingProvider::OpenaiCompat,
            base_url: format!("http://127.0.0.1:{port}/v1"),
            normalized_1000: model != "GTA1-7B",
            model,
            api_key: std::env::var("WISE_SCREENSPOT_KEY").unwrap_or_default(),
            timeout_ms: 60000,
        }
    });
    let batch = std::env::var("WISE_SCREENSPOT_BATCH").as_deref() == Ok("1");
    // Optional service-ready measurement. Never hide cold startup in the
    // default benchmark, or mix initialization into the per-frame samples.
    let ocr_start = std::env::var("WISE_SCREENSPOT_OCR_START").unwrap_or_else(|_| "cold".into());
    // This diagnostic profile keeps initialization pending for the entire
    // run, so comparisons do not depend on system model cache residency.
    let _hold = (ocr_start == "pending" && local.is_none())
        .then(super::vision_ocr::hold_vision_warmup);
    let warmup_ms = match ocr_start.as_str() {
        "pending" if local.is_none() => None,
        "failed" if local.is_none() => {
            let tx = super::vision_ocr::hold_vision_warmup();
            tx.send_replace(Some(super::vision_ocr::Warmup::Failed));
            None
        }
        "cold" => None,
        "ready" | "bilingual" if local.is_none() => {
            let started = Instant::now();
            super::vision_ocr::wait_for_vision_warmup(ocr_start == "bilingual").await;
            let elapsed = started.elapsed().as_millis();
            println!("Local OCR warmup ({ocr_start}): {elapsed}ms before the first frame");
            Some(elapsed)
        }
        "starting" if local.is_none() => {
            super::vision_ocr::warm_local_vision();
            None
        }
        _ => panic!("unsupported OCR startup profile for the selected backend: {ocr_start}"),
    };
    let mut rejected = 0usize;
    let mut ocr_errors = 0usize;
    let mut fast_fallbacks = 0usize;
    let mut tesseract_fallbacks = 0usize;
    let mut points = BTreeMap::new();
    let mut elapsed = vec![];
    for (i, (name, questions)) in inputs.iter().enumerate() {
        let bytes = fs::read(root.join(name)).unwrap();
        let (w, h) = decode_image_dimensions_from_bytes(&bytes).expect("unsupported screenshot");
        let data = base64::engine::general_purpose::STANDARD.encode(bytes);
        let frame_started = Instant::now();
        let descriptions: Vec<_> = questions.iter().map(|(_, text)| text.as_str()).collect();
        let icons = if batch {
            super::grounding::locate_local_batch(
                local.as_ref().expect("local model required"),
                &data,
                &descriptions,
                w,
                h,
            )
            .await
            .expect("local MLX batch request")
        } else if local.is_none() {
            super::symbols::locate(&data, w, h, &descriptions).await
        } else {
            vec![None; questions.len()]
        };
        let regions = if local.is_none() && icons.iter().any(Option::is_none) {
            let missing: Vec<_> = descriptions.iter().zip(&icons)
                .filter_map(|(q, hit)| hit.is_none().then_some(*q)).collect();
            let regions = locate_text(&data, w, h, &missing).await;
            if let Err(err) = &regions {
                ocr_errors += 1;
                eprintln!("OCR unavailable for image {}: {err}", i + 1);
            }
            if regions.as_ref().is_ok_and(|r| r["fastFallback"] == true) {
                fast_fallbacks += 1;
            }
            if regions
                .as_ref()
                .is_ok_and(|r| r["engine"] == "tesseract_local")
            {
                tesseract_fallbacks += 1;
            }
            regions.ok()
        } else {
            None
        };
        let mut text_points = vec![None; questions.len()];
        if let Some(payload) = &regions {
            let index = super::visual_match::Proposals::new(payload);
            let missing: Vec<_> = descriptions.iter().zip(&icons)
                .filter_map(|(q, hit)| hit.is_none().then_some(*q)).collect();
            let mut found = index.locate(&data, w, h, &missing).await.into_iter();
            for (point, icon) in text_points.iter_mut().zip(&icons) {
                if icon.is_none() {
                    *point = found.next().unwrap();
                }
            }
        }
        for (((idx, instruction), icon), text) in questions.iter().zip(&icons).zip(&text_points) {
            let point = if batch {
                rejected += usize::from(icon.is_none());
                icon.as_ref().map(|point| [point["x"].as_i64().unwrap(), point["y"].as_i64().unwrap()])
            } else if let Some(config) = &local {
                let started = Instant::now();
                let result =
                    super::grounding::locate_element_visual(config, &data, instruction, w, h).await;
                elapsed.push(started.elapsed().as_millis());
                match result {
                    Ok(p) => Some([p.x, p.y]),
                    Err(e) => {
                        assert!(
                            !e.contains("HTTP ")
                                && !e.contains("请求失败")
                                && !e.contains("读取视觉定位响应失败"),
                            "{e}"
                        );
                        rejected += 1;
                        None
                    }
                }
            } else if let Some(point) = icon {
                Some([point["x"].as_i64().unwrap(), point["y"].as_i64().unwrap()])
            } else {
                text.as_ref().map(|(x, y, _, _)| [*x, *y])
            };
            assert!(points.insert(*idx, point).is_none());
        }
        if local.is_none() || batch {
            elapsed.push(frame_started.elapsed().as_millis());
        }
        // Opt-in only for the public, offline benchmark. A trace lets us
        // compare rankers on identical OCR boxes without rerunning Vision.
        if let Some(dir) = std::env::var_os("WISE_SCREENSPOT_OCR_TRACE") {
            if local.is_none() {
                let before = regions.as_ref().map(|payload| {
                    let index = super::visual_match::Proposals::new(payload);
                    descriptions.iter().map(|q| index.find(q)).collect::<Vec<_>>()
                });
                let path = std::path::PathBuf::from(dir).join(format!("{i:04}.json"));
                fs::write(path, serde_json::to_vec(&json!({
                    "width": w, "height": h, "regions": regions, "queries": questions, "icons": icons,
                    "textPoints": text_points, "unrefined": before
                })).unwrap()).unwrap();
            }
        }
        if (i + 1) % 20 == 0 {
            println!(
                "ScreenSpot {}/{} images, {rejected} invalid or absent model points",
                i + 1,
                inputs.len()
            );
        }
    }
    assert_eq!(points.len(), 334);
    assert!(ocr_errors < inputs.len(), "No OCR results");
    println!("{tesseract_fallbacks} Tesseract fallbacks, {fast_fallbacks} fast fallbacks, {ocr_errors} OCR errors, {rejected} absent or rejected model points");
    let warmup = super::vision_ocr::warmup_status();
    let first_ms = elapsed.first().copied();
    elapsed.sort_unstable();
    let unit = if local.is_none() || batch { "per-frame" } else { "per-target" };
    let p50 = elapsed[(elapsed.len() - 1) / 2];
    let p95 = elapsed[(elapsed.len() * 95).div_ceil(100) - 1];
    println!("{} {unit} requests, p50={p50}ms p95={p95}ms", elapsed.len());
    fs::write(
        root.join("latency.json"),
        serde_json::to_vec(&json!({
            "unit": unit, "requests": elapsed.len(), "p50Ms": p50, "p95Ms": p95,
            "sumMs": elapsed.iter().sum::<u128>(), "ocrStart": ocr_start, "ocrWarmupMs": warmup_ms,
            "firstRequestMs": first_ms,
            "englishReadyAtEnd": warmup.map(|v| v != super::vision_ocr::Warmup::Failed),
            "englishWarmup": warmup.map(|v| format!("{v:?}"))
        })).unwrap(),
    ).unwrap();
    fs::write(
        root.join("points.json"),
        serde_json::to_vec(&points).unwrap(),
    )
    .unwrap();
}

#[tokio::test]
#[ignore = "requires two disposable AppKit processes and an authorized cua-driver"]
async fn cross_app_workflow() {
    use super::workflow;
    let db = WiseDb(Mutex::new(open_migrated_test_connection()));
    let config = ComputerUseConfig::default();
    let source_dir = tempfile::tempdir().unwrap();
    let destination_dir = tempfile::tempdir().unwrap();
    let source = start_named_fixture(source_dir.path(), "sender");
    let dest = start_named_fixture(destination_dir.path(), "receiver");
    let session = format!("wise-flow-{}", source.0.id());
    let mut targets = vec![];
    for proc in [&source, &dest] {
        let pid = proc.0.id() as i64;
        let mut pair = None;
        for _ in 0..30 {
            if let Ok(addr) = resolve_target_window(
                Some(pid),
                None,
                None,
                Some("Wise Automation Fixture"),
                false,
                Some(&session),
            )
            .await
            {
                pair = Some(addr);
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let addr = pair.expect("fixture window");
        assert_eq!(addr.0, pid);
        targets.push(addr);
    }
    assert_ne!(targets[0].0, targets[1].0);
    let events = |dir: &tempfile::TempDir| {
        std::fs::read_to_string(dir.path().join("events")).unwrap_or_default()
    };
    let mut stages = vec![];
    let mut expected = String::new();
    for i in 0..5 {
        let text = format!("跨应用 {i} ✓ 中英混排 {{literal}}");
        let title = format!("已完成：{text}");
        expected.push_str(&format!("{text}\n"));
        for (idx, (pid, wid)) in targets.iter().enumerate() {
            let mut stage = json!({"pid":pid,"windowId":wid,"skipObserve":true,"steps":[
                {"action":"click","role":"button","name":"验证点击"},
                {"action":"wait_for","textContains":title,"timeoutMs":1200}
            ]});
            if idx == 0 {
                stage["steps"].as_array_mut().unwrap().insert(
                    0,
                    json!({"action":"set_value","role":"textfield","name":"测试输入","value":text}),
                );
            } else {
                stage["copyPrevious"] =
                    json!({"sourceLabel":"测试输入","destinationLabel":"收件内容"});
            }
            stages.push(stage);
        }
    }
    let run = |stages: Vec<Value>| {
        workflow::run(
            &db,
            &config,
            serde_json::from_value(json!({"stages":stages})).unwrap(),
            Some(&session),
            || false,
        )
    };
    let control = super::control::Control::default();
    let boot = std::time::Instant::now();
    super::native_ax::warm();
    let primed = tokio::spawn(async move {
        super::native_ax::wait_for_warmup().await.unwrap();
        boot.elapsed()
    });
    // Submit immediately after boot, with no sleep to hide cold latency.
    let mut startup = stages[0].clone();
    startup["steps"][0]["value"] = json!("启动检查");
    startup["steps"][2]["textContains"] = json!("已完成：启动检查");
    let cold = control.run(run(vec![startup])).await.unwrap().unwrap();
    assert_eq!(cold["ok"], true, "{cold}");
    assert_eq!(events(&source_dir), "启动检查\n");
    let init = tokio::time::timeout(Duration::from_secs(10), primed)
        .await
        .unwrap()
        .unwrap();
    println!(
        "AX/CG initialization {init:?}; immediate 3-step request {}ms ({})",
        cold["totalDurationMs"], cold["stages"][0]["steps"][0]["routeTier"]
    );
    if init < Duration::from_millis(90) && std::env::var_os("WISE_CU_REQUIRE_DIRECT_AX").is_some() {
        let steps = cold["stages"][0]["steps"].as_array().unwrap();
        assert_eq!(steps.len(), 3);
        assert_eq!(steps[0]["routeTier"], "R3-AX", "{cold}");
        assert_eq!(steps[1]["routeTier"], "R3-AX", "{cold}");
        assert_eq!(steps[2]["routeTier"], "R3-AX-check", "{cold}");
    }
    let source_prefix = "启动检查\n";
    // A preflight also starts native initialization. Keep it after the cold sample.
    let mut missing = stages.clone();
    missing.last_mut().unwrap()["windowId"] = json!(u32::MAX);
    assert!(run(missing).await.is_err());
    assert_eq!(events(&source_dir), source_prefix);
    assert_eq!(events(&destination_dir), "");
    let one_round = expected.clone();
    let report = control.run(run(stages.clone())).await.unwrap().unwrap();
    assert_eq!(report["ok"], true, "{report}");
    assert_eq!(report["completedStages"], 10);
    assert_eq!(report["completedSteps"], 30);
    assert_eq!(events(&source_dir), format!("{source_prefix}{expected}"));
    assert_eq!(events(&destination_dir), expected);
    let native = report["stages"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|s| s["steps"].as_array().unwrap())
        .filter(|s| s["routeTier"] == "R3-AX")
        .count();
    println!("2 independent apps, 10 stages/30 steps, {native} native AX writes, {}ms, all receipts matched",report["totalDurationMs"]);
    let stages_out = report["stages"].as_array().unwrap();
    let checks = stages_out
        .iter()
        .flat_map(|s| s["steps"].as_array().unwrap())
        .filter(|s| s["routeTier"] == "R3-AX-check")
        .count();
    let durations = stages_out
        .iter()
        .map(|s| s["durationMs"].as_u64().unwrap())
        .collect::<Vec<_>>();
    println!("{checks}/10 direct confirmations; stage latencies {durations:?} ms");
    if std::env::var_os("WISE_CU_REQUIRE_DIRECT_AX").is_some() {
        assert_eq!(checks, 10);
        assert_eq!(native, 20);
        let text = super::native_ax::field(targets[0], "测试输入", true)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(text, expected.lines().last().unwrap());
        for name in ["重复输入", "受保护输入"] {
            let assertions = ["测试输入", name]
                .into_iter()
                .enumerate()
                .map(|(i, label)| {
                    (i, serde_json::from_value(json!({
                    "action":"assert_state","role":"textfield","name":label,"valueContains":text,
                })).unwrap())
                })
                .collect::<Vec<_>>();
            let (passed, error) =
                super::native_ax::confirm_fields(targets[0], &assertions, &mut json!({}))
                    .await
                    .unwrap();
            assert_eq!(passed, 1, "{name}");
            assert!(
                error.is_some_and(|message| !message.contains(&text)),
                "{name}"
            );
            for read in [true, false] {
                assert!(
                    matches!(
                        super::native_ax::field(targets[0], name, read).await,
                        Some(Err(_))
                    ),
                    "{name}, read={read}"
                );
            }
        }
    }
    let pairs = std::env::var("WISE_CU_COMPARE_READS")
        .ok()
        .and_then(|n| n.parse::<usize>().ok())
        .unwrap_or(0)
        .min(10);
    if pairs > 0 {
        let mut elapsed = [vec![], vec![]];
        for round in 0..pairs {
            for offset in 0..2 {
                let mode = (round + offset) % 2;
                let task = control.run(run(stages.clone()));
                let report = if mode == 0 {
                    super::native_ax::DRIVER_READS.scope((), task).await
                } else {
                    task.await
                }
                .unwrap()
                .unwrap();
                assert_eq!(report["ok"], true, "{report}");
                assert_eq!(report["completedSteps"], 30);
                let rows = report["stages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .flat_map(|s| s["steps"].as_array().unwrap())
                    .collect::<Vec<_>>();
                assert_eq!(
                    rows.iter().filter(|s| s["routeTier"] == "R3-AX").count(),
                    20
                );
                assert_eq!(
                    rows.iter()
                        .filter(|s| s["routeTier"] == "R3-AX-check")
                        .count(),
                    10 * mode
                );
                expected.push_str(&one_round);
                assert_eq!(events(&source_dir), format!("{source_prefix}{expected}"));
                assert_eq!(events(&destination_dir), expected);
                elapsed[mode].push(report["totalDurationMs"].as_u64().unwrap());
            }
        }
        for (label, mut values) in ["driver snapshots", "direct checks"]
            .into_iter()
            .zip(elapsed)
        {
            values.sort_unstable();
            println!(
                "30 steps, {label}: p50={} ms, samples={values:?}",
                values[(pairs - 1) / 2]
            );
        }
    }
    // A paused workflow must not perform more writes, even across windows.
    let paused = workflow::run(
        &db,
        &config,
        serde_json::from_value(json!({"stages":stages})).unwrap(),
        Some(&session),
        || true,
    )
    .await
    .unwrap_err();
    assert!(paused.contains("COMPUTER_USE_PAUSED"));
    assert_eq!(events(&source_dir), format!("{source_prefix}{expected}"));
    assert_eq!(events(&destination_dir), expected);
    let mut interrupted = stages[0..3].to_vec();
    interrupted[1]["steps"][1] =
        json!({"action":"assert_state","textContains":"不会出现的确认","timeoutMs":120});
    let stopped = run(interrupted).await.unwrap();
    assert_eq!(stopped["ok"], false);
    assert_eq!(stopped["completedStages"], 1);
    assert_eq!(stopped["completedSteps"], 5);
    assert_eq!(stopped["stoppedAtStage"], 1);
    expected.push_str("跨应用 0 ✓ 中英混排 {literal}\n");
    assert_eq!(events(&source_dir), format!("{source_prefix}{expected}"));
    assert_eq!(events(&destination_dir), expected);
    println!(
        "invalid destination prevented prefix; failed assertion stopped suffix with exact receipts"
    );
    // All remaining probes target the sender only. Its log also contains
    // the cold-start receipt that the receiver never saw.
    let expected_destination = expected.clone();
    let mut expected = format!("{source_prefix}{expected}");
    let batch = |steps: Value| -> BatchActionRequest {
        serde_json::from_value(json!({"pid":targets[0].0, "windowId":targets[0].1,
            "session":session, "skipObserve":true, "steps":steps}))
        .unwrap()
    };
    let click = json!({"action":"click","role":"button","name":"验证点击"});
    let edit = |value: &str| json!({"action":"set_value","role":"textfield","name":"测试输入","value":value});
    if std::env::var_os("WISE_CU_REQUIRE_DIRECT_AX").is_some() {
        // The committed status has a dynamic suffix. Neither an editable
        // value nor the window title is sufficient for the native text proof.
        let checks = json!([
            {"action":"wait_for","textContains":"已完成：跨应用","timeoutMs":1100},
            {"action":"assert_state","role":"button","name":"验证点击","timeoutMs":1100},
            {"action":"wait_for","role":"textfield","name":"测试输入","timeoutMs":1100},
            {"action":"assert_state","textContains":"中英混排","timeoutMs":1100}
        ]);
        let trials = std::env::var("WISE_CU_COMPARE_WAITS")
            .ok()
            .and_then(|n| n.parse::<usize>().ok())
            .unwrap_or(1)
            .clamp(1, 10);
        let mut elapsed = vec![];
        for _ in 0..trials {
            let start = std::time::Instant::now();
            let report = control
                .run(execute_act_batch(&db, &config, batch(checks.clone())))
                .await
                .unwrap()
                .unwrap();
            elapsed.push(start.elapsed().as_micros());
            assert!(report.ok && report.completed_steps == 4, "{report:?}");
            assert_eq!(report.steps.len(), 4);
            for (i, receipt) in report.steps.iter().enumerate() {
                assert!(receipt.ok && receipt.index == i);
                assert_eq!(receipt.route_tier, "R3-AX-check", "{report:?}");
            }
        }
        println!("four live conditions in us: {elapsed:?}");
        // Do not interpret names as substrings, guess a different role,
        // or treat an editable value as a visible status message.
        let editable_only = serde_json::from_value(edit("仅输入框出现的文字")).unwrap();
        super::native_ax::perform(targets[0], &editable_only)
            .await
            .unwrap()
            .unwrap();
        for condition in [
            json!({"action":"wait_for","textContains":"仅输入框","timeoutMs":600}),
            json!({"action":"wait_for","role":"button","name":"验证","timeoutMs":600}),
            json!({"action":"wait_for","role":"textfield","name":"验证点击","timeoutMs":600}),
            json!({"action":"wait_for","textContains":"已完成.*混排","timeoutMs":600}),
        ] {
            let step = serde_json::from_value(condition).unwrap();
            let mut fallback = json!({"steps":[{"wait_for":{"timeout_ms":600}}]});
            let result = super::native_ax::confirm(targets[0], &step, &mut fallback).await;
            assert!(result.is_none(), "{result:?}");
            let left = fallback["steps"][0]["wait_for"]["timeout_ms"]
                .as_u64()
                .unwrap();
            assert!(left > 0 && left < 600, "{left}");
        }
        for name in ["重复输入", "受保护输入"] {
            let guarded = batch(json!([
                {"action":"wait_for","role":"textfield","name":name,"timeoutMs":500},
                click
            ]));
            let report = control
                .run(execute_act_batch(&db, &config, guarded))
                .await
                .unwrap()
                .unwrap();
            assert!(!report.ok && report.completed_steps == 0, "{report:?}");
            assert_eq!(report.steps[0].route_tier, "R3-AX-check");
            assert_eq!(events(&source_dir), expected);
        }

        assert_eq!(events(&source_dir), expected);
    }
    let invalid = batch(json!([click,{"action":"assert_state"}]));
    assert!(control
        .run(execute_act_batch(&db, &config, invalid))
        .await
        .unwrap()
        .is_err());
    assert_eq!(events(&source_dir), expected);
    for direct in [false, true] {
        let mut variant = config.clone();
        variant.native_ax_actions = direct;
        let value = format!("interrupt {direct}");
        expected.push_str(&format!("{value}\n"));
        let steps = json!([edit(&value),click,{"action":"sleep","ms":5000},click]);
        let job = control.run(execute_act_batch(&db, &variant, batch(steps)));
        let pulse = async {
            tokio::time::timeout(Duration::from_secs(6), async {
                while events(&source_dir) != expected {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("first click never arrived");
            tokio::time::sleep(Duration::from_millis(150)).await;
            let start = std::time::Instant::now();
            control.pause(true);
            control.pause(false);
            start
        };
        let (result, start) = tokio::join!(job, pulse);
        let latency = start.elapsed();
        let stopped = result.unwrap().unwrap();
        assert!(
            !stopped.ok
                && stopped
                    .error
                    .as_deref()
                    .is_some_and(|e| e.contains("COMPUTER_USE_PAUSED")),
            "{stopped:?}"
        );
        assert_eq!(stopped.completed_steps, 2);
        assert!(latency < Duration::from_millis(800), "{latency:?}");
        assert_eq!(events(&source_dir), expected);
        println!(
            "pause/resume direct={direct} returned in {latency:?} including pending receipts, no stale click"
        );
    }
    {
        // Alternate the same three targets and verify coordinates against
        // AppKit layout, not merely a successful transport response.
        let labels = ["查找", "设置", "消息提醒"];
        let request = |labels: &[&str], image: bool| LocateManyRequest {
            use_local_model: false,
            pid: Some(targets[0].0),
            window_id: Some(targets[0].1),
            app: None,
            window_title: None,
            include_screenshot: image,
            targets: labels.iter().map(|s| s.to_string()).collect(),
        };
        let mut times = [vec![], vec![]];
        for round in 0..5 {
            for offset in 0..2 {
                let mode = (round + offset) % 2;
                let start = std::time::Instant::now();
                let mut points = Vec::new();
                if mode == 0 {
                    for label in labels {
                        points.push(
                            locate_visual_in_window(
                                &config,
                                Some(targets[0].0),
                                Some(targets[0].1),
                                None,
                                None,
                                label,
                                None,
                                Some(&session),
                                false,
                            )
                            .await
                            .unwrap(),
                        );
                    }
                } else {
                    let last = desktop_locate_many(
                        &config,
                        &request(&["点击「查找」按钮", "设置", "消息提醒"], false),
                        Some(&session),
                    )
                    .await
                    .unwrap();
                    assert_eq!(last["matchedCount"], 3, "{last}");
                    assert_eq!(last["ocrRequested"], false);
                    assert!(last["captureId"].is_string() && last.get("screenshot").is_none());
                    for item in last["results"].as_array().unwrap() {
                        points.push(item["candidate"].clone());
                    }
                }
                times[mode].push(start.elapsed().as_millis());
                for (i, point) in points.iter().enumerate() {
                    assert_eq!(point["engine"], "ax_frame");
                    assert_eq!(point["matchedText"], labels[i]);
                    let x = point["x"].as_f64().unwrap() * 420.0
                        / point["imageWidth"].as_f64().unwrap();
                    assert!((x - (116 + 94 * i) as f64).abs() <= 2.0, "{point}");
                }
            }
        }
        for row in &mut times {
            row.sort_unstable();
        }
        println!(
            "3 icon lookups, 5 paired trials: separate {:?}ms, shared {:?}ms",
            times[0], times[1]
        );
        let mixed = desktop_locate_many(
            &config,
            &request(&["设置", "不存在的按钮XQ482", "设置"], true),
            Some(&session),
        )
        .await
        .unwrap();
        assert!(mixed["screenshot"].is_string() && mixed["captureId"].is_string());
        assert_eq!(mixed["matchedCount"], 2);
        assert_eq!(mixed["ocrRequested"], true);
        assert_eq!(mixed["ocrFailed"], false);
        assert_eq!(
            mixed["results"][0]["candidate"],
            mixed["results"][2]["candidate"]
        );
        assert!(mixed["results"][1]["candidate"].is_null());
        assert_eq!(events(&source_dir), expected);
        if std::env::var_os("WISE_CU_REQUIRE_DIRECT_AX").is_some() {
            let edited = control
                .run(execute_act_batch(
                    &db,
                    &config,
                    batch(json!([edit("新画面")])),
                ))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(edited.steps[0].route_tier, "R3-AX");
            let point = &mixed["results"][0]["candidate"];
            let stale = control.run(execute_act_batch(&db, &config, batch(json!([{
                "action":"click","x":point["x"],"y":point["y"],"captureId":mixed["captureId"]
            }])))).await.unwrap().unwrap_err();
            assert!(stale.contains("STALE_CAPTURE"), "{stale}");
            assert_eq!(events(&source_dir), expected);
        }
    }
    {
        let start = std::time::Instant::now();
        for (idx, label) in ["查找", "设置", "消息提醒"].iter().enumerate() {
            let located = locate_visual_in_window(
                &config,
                Some(targets[0].0),
                Some(targets[0].1),
                None,
                None,
                label,
                None,
                Some(&session),
                false,
            )
            .await
            .unwrap();
            assert_eq!(located["engine"], "ax_frame", "{located}");
            assert!(located["requiresVerification"] == true && located["captureId"].is_string());
            assert!(located.get("screenshot").is_none());
            let x =
                located["x"].as_f64().unwrap() * 420.0 / located["imageWidth"].as_f64().unwrap();
            assert!((x - (116 + 94 * idx) as f64).abs() <= 2.0, "{located}");
            let point = json!({"action":"click","x":located["x"],"y":located["y"],"captureId":located["captureId"]});
            let acted = control
                .run(execute_act_batch(&db, &config, batch(json!([point]))))
                .await
                .unwrap()
                .unwrap();
            assert!(acted.ok, "{acted:?}");
            expected.push_str(&format!("icon {idx}\n"));
            assert_eq!(events(&source_dir), expected);
        }
        println!(
            "3/3 labeled icon positions and app receipts matched in {:?}",
            start.elapsed()
        );
    }
    // A new request can act after resume. A modal sheet then blocks direct
    // actions on its parent, without transparently retrying via the driver.
    if std::env::var_os("WISE_CU_REQUIRE_DIRECT_AX").is_some() {
        let delayed = batch(json!([edit("Wise delayed check"), click,
            {"action":"wait_for","textContains":"异步操作已完成","timeoutMs":1200}]));
        let checked = control
            .run(execute_act_batch(&db, &config, delayed))
            .await
            .unwrap()
            .unwrap();
        expected.push_str("Wise delayed check\n");
        assert!(checked.ok, "{checked:?}");
        assert_eq!(events(&source_dir), expected);
        assert_eq!(checked.steps[2].route_tier, "R3-AX-check");
        println!("delayed condition receipt: {:?}", checked.steps[2]);
        let ready = batch(json!([
            edit("Wise delayed control"), click,
            {"action":"wait_for","role":"button","name":"导出副本","timeoutMs":1500},
            {"action":"click","role":"button","name":"导出副本"}
        ]));
        let report = control
            .run(execute_act_batch(&db, &config, ready))
            .await
            .unwrap()
            .unwrap();
        assert!(report.ok && report.completed_steps == 4, "{report:?}");
        assert_eq!(report.steps[2].route_tier, "R3-AX-check");
        assert_eq!(report.steps[3].route_tier, "R3-AX");
        expected.push_str("Wise delayed control\nexport ready\nexported\n");
        assert_eq!(events(&source_dir), expected);
        println!(
            "enabled condition after {}ms; exactly one export after ready",
            report.steps[2].duration_ms
        );
        let req = batch(json!([edit("Wise sheet probe"), click]));
        let opened = control
            .run(execute_act_batch(&db, &config, req))
            .await
            .unwrap()
            .unwrap();
        assert!(opened.ok, "{opened:?}");
        expected.push_str("Wise sheet probe\n");
        tokio::time::sleep(Duration::from_millis(450)).await;
        let blocked = control
            .run(execute_act_batch(&db, &config, batch(json!([click]))))
            .await
            .unwrap()
            .unwrap();
        assert!(
            blocked
                .error
                .as_deref()
                .is_some_and(|e| e.contains("WINDOW_MODAL")),
            "{blocked:?}"
        );
        assert_eq!(events(&source_dir), expected);
        println!("sheet blocked parent action, no driver replay");
    }
    assert_eq!(events(&destination_dir), expected_destination);
    super::mcp_client::shutdown_cua_mcp_persistent().await;
}

/// Exercise the OS notification path without actually activating a window.
/// Real activations are independently recorded and fail the event checks.
#[tokio::test]
#[ignore = "requires two disposable AppKit processes and authorized Accessibility"]
async fn background_activation_roundtrip() {
    use super::{control, focus, native_ax, workflow};
    let db = WiseDb(Mutex::new(open_migrated_test_connection()));
    let config = ComputerUseConfig::default();
    let gate = control::Control::default();
    let dirs = [tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap()];
    let apps = [
        start_named_fixture(dirs[0].path(), "sender"),
        start_named_fixture(dirs[1].path(), "receiver"),
    ];
    let session = format!("wise-activation-{}", apps[0].0.id());
    let mut windows = Vec::new();
    for app in &apps {
        let pid = i64::from(app.0.id());
        let window = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(pair) = resolve_target_window(
                    Some(pid),
                    None,
                    None,
                    Some("Wise Automation Fixture"),
                    false,
                    Some(&session),
                )
                .await
                {
                    break pair;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(window.0, pid);
        windows.push(window);
    }
    native_ax::wait_for_warmup().await.unwrap();
    let events =
        |i: usize| std::fs::read_to_string(dirs[i].path().join("events")).unwrap_or_default();
    let batch = |steps: Value| -> BatchActionRequest {
        serde_json::from_value(json!({"pid":windows[0].0,"windowId":windows[0].1,
            "session":session,"skipObserve":true,"steps":steps}))
        .unwrap()
    };
    let edit = |value: &str| json!({"action":"set_value","role":"textfield","name":"测试输入","value":value});
    let click = json!({"action":"click","role":"button","name":"验证点击"});
    // The fixture atomically writes its marker immediately before posting
    // the notification. This measures marker-to-receipt time including AX
    // delivery and any pending write, not just an in-process callback.
    let latency = |i: usize, receipt: std::time::SystemTime| {
        let sent = std::fs::metadata(dirs[i].path().join("events"))
            .unwrap()
            .modified()
            .unwrap();
        receipt.duration_since(sent).ok().map(|t| t.as_micros())
    };
    let mut log = String::new();
    for probe in ["Wise activation probe", "Wise delayed activation probe"] {
        let req =
            batch(json!([edit(probe),click,{"action":"sleep","ms":4000},edit("stale"),click]));
        let start = std::time::Instant::now();
        let report = gate
            .run(execute_act_batch(&db, &config, req))
            .await
            .unwrap()
            .unwrap();
        let receipt = std::time::SystemTime::now();
        let elapsed = start.elapsed();
        assert!(!report.ok && report.completed_steps == 2, "{report:?}");
        assert_eq!(report.error.as_deref(), Some(focus::INTERRUPTED));
        assert_eq!(report.steps.len(), 2);
        assert!(report.steps.iter().all(|s| s.ok && s.route_tier == "R3-AX"));
        assert!(elapsed < Duration::from_secs(2), "{elapsed:?}");
        log.push_str(&format!("{probe}\nactivation signal\n"));
        assert_eq!(events(0), log);
        assert_eq!(
            native_ax::field(windows[0], "测试输入", true)
                .await
                .unwrap()
                .unwrap(),
            probe
        );
        println!("{probe}: two completed writes, no stale suffix, total {elapsed:?}, marker to receipt {:?} us", latency(0, receipt));
    }

    let peer_signal = || async {
        for step in [
            json!({"action":"set_value","role":"textfield","name":"收件内容","value":"Wise activation probe"}),
            click.clone(),
        ] {
            let step = serde_json::from_value(step).unwrap();
            native_ax::perform(windows[1], &step)
                .await
                .unwrap()
                .unwrap();
        }
    };
    // Another process becoming active must not poison a single-app job.
    gate.run(async {
        control::watch_background(vec![windows[0].0 as i32])
            .await
            .unwrap();
        peer_signal().await;
        control::sleep(Duration::from_millis(50)).await.unwrap();
    })
    .await
    .unwrap();
    let peer_log = "Wise activation probe\nactivation signal\n";
    assert_eq!(events(1), peer_log);

    // A background activation invalidates even captures held by another
    // session on the same destination, but not a different process.
    let other = format!("{session}-other");
    remember_window_capture_id(Some(&other), windows[1].0, windows[1].1, "peer-before");
    remember_window_capture_id(Some(&other), 98765432, 123123, "other-app");

    // In a workflow that same process is a pending destination. Interrupt
    // an in-flight native field wait on the source before either can submit.
    let flow = serde_json::from_value(json!({"stages":[
        {"pid":windows[0].0,"windowId":windows[0].1,"skipObserve":true,"steps":[
            edit("awaiting peer"),
            {"action":"assert_state","role":"textfield","name":"测试输入","valueContains":"absent","timeoutMs":4000},
            click
        ]},
        {"pid":windows[1].0,"windowId":windows[1].1,"skipObserve":true,
         "copyPrevious":{"sourceLabel":"测试输入","destinationLabel":"收件内容"},"steps":[click]}
    ]})).unwrap();
    let fire = async {
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if native_ax::field(windows[0], "测试输入", true).await
                    == Some(Ok("awaiting peer".into()))
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        tokio::time::sleep(Duration::from_millis(60)).await;
        peer_signal().await;
    };
    let start = std::time::Instant::now();
    let run = async {
        let result = gate.run(workflow::run(&db, &config, flow, Some(&session), || {
            control::check().is_err()
        })).await;
        (result, std::time::SystemTime::now())
    };
    let ((report, receipt), ()) = tokio::join!(run, fire);
    let elapsed = start.elapsed();
    let report = report.unwrap().unwrap();
    assert_eq!(report["error"], focus::INTERRUPTED, "{report}");
    assert_eq!(report["completedSteps"], 1);
    assert_eq!(report["stoppedAtStage"], 0);
    assert_eq!(report["stages"].as_array().unwrap().len(), 1);
    assert!(elapsed < Duration::from_secs(2));
    assert_eq!(events(0), log);
    assert_eq!(events(1), peer_log.repeat(2));
    assert_eq!(
        native_ax::field(windows[1], "收件内容", true)
            .await
            .unwrap()
            .unwrap(),
        "Wise activation probe"
    );
    assert!(cached_window_capture_id(Some(&other), windows[1].0, windows[1].1).is_none());
    assert_eq!(
        cached_window_capture_id(Some(&other), 98765432, 123123).as_deref(),
        Some("other-app")
    );
    println!("pending destination activation cancelled native wait and transfer in {elapsed:?}, marker to receipt {:?} us", latency(1, receipt));

    let fresh = gate
        .run(execute_act_batch(
            &db,
            &config,
            batch(json!([edit("fresh"), click])),
        ))
        .await
        .unwrap()
        .unwrap();
    assert!(fresh.ok && fresh.completed_steps == 2);
    assert_eq!(events(0), format!("{log}fresh\n"));
    super::mcp_client::shutdown_cua_mcp_persistent().await;
}

/// Measure only the live macOS AX bridge, including window disambiguation,
/// uniqueness scans and write verification. No screenshot or key events.
#[tokio::test]
#[ignore = "requires authorized macOS Accessibility, Swift and cua-driver"]
async fn dense_ax_roundtrip() {
    use super::native_ax;
    let dir = tempfile::tempdir().unwrap();
    let fixture = start_named_fixture(dir.path(), "dense");
    let pid = fixture.0.id() as i64;
    let session = format!("wise-dense-{pid}");
    native_ax::warm();
    let mut target = None;
    for _ in 0..30 {
        target = resolve_target_window(
            Some(pid),
            None,
            None,
            Some("Wise Automation Fixture"),
            false,
            Some(&session),
        )
        .await
        .ok();
        if target.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    native_ax::wait_for_warmup().await.unwrap();
    let target = target.expect("dense fixture window");
    assert_eq!(target.0, pid);
    let mut timings = [vec![], vec![]];
    let mut expected = (0..60).map(|n| format!("原始 {n}")).collect::<Vec<_>>();
    for n in 0..33 {
        let index = (n * 17 + 59) % 60;
        if index == 58 {
            continue;
        }
        let label = format!("表格输入 {index}");
        let value = format!("值 {n} ✓");
        let step: BatchStep = serde_json::from_value(json!({
            "action":"set_value", "role":"textfield", "name":label, "value":value
        }))
        .unwrap();
        let start = std::time::Instant::now();
        native_ax::perform(target, &step)
            .await
            .expect("native write unavailable")
            .unwrap();
        let written = start.elapsed().as_micros();
        let start = std::time::Instant::now();
        let read = native_ax::field(target, &label, true)
            .await
            .expect("native read unavailable")
            .unwrap();
        let elapsed = start.elapsed().as_micros();
        assert_eq!(read, value);
        expected[index] = value;
        if n >= 3 {
            timings[0].push(written);
            timings[1].push(elapsed);
        }
    }
    for (name, mut times) in ["write", "read"].into_iter().zip(timings) {
        times.sort_unstable();
        let count = times.len();
        println!(
            "dense AX {name} {count} samples: p50={}us p95={}us",
            times[(count - 1) / 2],
            times[(count * 95).div_ceil(100) - 1]
        );
    }
    for (index, value) in expected.iter().enumerate() {
        let label = format!("表格输入 {index}");
        let result = native_ax::field(target, &label, true)
            .await
            .expect("native field");
        if index == 58 {
            assert!(result.is_err(), "disabled field must be blocked");
        } else {
            assert_eq!(result.as_ref().unwrap(), value, "{label}");
        }
    }
    let disabled: BatchStep = serde_json::from_value(json!({
        "action":"set_value","role":"textfield","name":"表格输入 58","value":"不可写入"
    }))
    .unwrap();
    assert!(matches!(
        native_ax::perform(target, &disabled).await,
        Some(Err(_))
    ));
    assert!(native_ax::field(target, "表格输入", true).await.is_none());
    assert!(native_ax::field((pid, 0), "测试输入", true).await.is_none());
    let config = ComputerUseConfig::default();
    let db = WiseDb(Mutex::new(open_migrated_test_connection()));
    let gate = super::control::Control::default();
    let request = |steps: Vec<Value>| -> BatchActionRequest {
        serde_json::from_value(json!({
            "pid":pid,"windowId":target.1,"session":session,"skipObserve":true,"steps":steps
        }))
        .unwrap()
    };
    let check = |i: usize| {
        json!({"action":"assert_state","role":"textfield",
        "name":format!("表格输入 {i}"),"valueContains":expected[i],"timeoutMs":650})
    };
    let checks = (0..12).map(|i| check(i * 5)).collect::<Vec<_>>();
    let mut pairs = [Vec::new(), Vec::new()];
    let trials = std::env::var("WISE_CU_COMPARE_READS")
        .ok()
        .and_then(|n| n.parse::<usize>().ok())
        .unwrap_or(0)
        .min(10);
    for round in 0..trials.max(1) {
        for offset in usize::from(trials == 0)..2 {
            let mode = (round + offset) % 2;
            let batch = request(checks.clone());
            let start = std::time::Instant::now();
            let run = gate.run(execute_act_batch(&db, &config, batch));
            let report = if mode == 0 {
                native_ax::DRIVER_READS.scope((), run).await
            } else {
                run.await
            }
            .unwrap()
            .unwrap();
            pairs[mode].push(start.elapsed().as_micros());
            assert!(report.ok && report.completed_steps == 12, "{report:?}");
            for (i, receipt) in report.steps.iter().enumerate() {
                assert!(receipt.ok && receipt.index == i, "{receipt:?}");
                if mode == 1 {
                    assert!(receipt.detail.is_none());
                }
                assert_eq!(receipt.route_tier == "R3-AX-check", mode == 1);
            }
        }
    }
    println!(
        "12 field checks in us: driver {:?}, shared {:?}",
        pairs[0], pairs[1]
    );
    let mut long = request((0..50).map(check).collect());
    long.skip_observe = false;
    let report = gate
        .run(execute_act_batch(&db, &config, long))
        .await
        .unwrap()
        .unwrap();
    assert!(report.ok && report.completed_steps == 50, "{report:?}");
    assert!(report.final_state_summary.is_some());
    assert_eq!(report.steps.len(), 50);
    for (i, receipt) in report.steps.iter().enumerate() {
        assert!(receipt.ok && receipt.index == i && receipt.route_tier == "R3-AX-check");
    }
    let write = |text: &str| {
        json!({"action":"set_value","role":"textfield",
        "name":"表格输入 59","value":text})
    };
    for invalid in [
        check(58),
        json!({"action":"assert_state","role":"textfield",
        "name":"表格输入 30","valueContains":expected[17],"timeoutMs":450}),
    ] {
        let report = gate
            .run(execute_act_batch(
                &db,
                &config,
                request(vec![check(15), check(10), invalid, write("不应写入")]),
            ))
            .await
            .unwrap()
            .unwrap();
        assert!(!report.ok && report.completed_steps == 2, "{report:?}");
        assert_eq!(report.steps[2].index, 2);
        assert!(!report.steps[2].ok);
        assert_eq!(
            native_ax::field(target, "表格输入 59", true)
                .await
                .unwrap()
                .unwrap(),
            expected[59]
        );
    }
    // The expected text is already present in another field. Only a later
    // change to the requested field may complete this assertion.
    let mut delayed = check(31);
    delayed["valueContains"] = json!(expected[17]);
    delayed["timeoutMs"] = json!(1500);
    let update: BatchStep = serde_json::from_value(json!({
        "action":"set_value","role":"textfield","name":"表格输入 31","value":expected[17]
    }))
    .unwrap();
    let started = std::time::Instant::now();
    let change = async {
        tokio::time::sleep(Duration::from_millis(90)).await;
        native_ax::perform(target, &update).await.unwrap().unwrap();
    };
    let verify = async {
        let batch = request(vec![delayed.clone(), check(5)]);
        let report = gate
            .run(execute_act_batch(&db, &config, batch))
            .await
            .unwrap()
            .unwrap();
        (report, started.elapsed())
    };
    let ((report, elapsed), ()) = tokio::join!(verify, change);
    assert!(report.ok && report.completed_steps == 2, "{report:?}");
    assert!(report
        .steps
        .iter()
        .all(|step| step.route_tier == "R3-AX-check"));
    assert!(elapsed >= Duration::from_millis(90));
    println!(
        "delayed field confirmed after {}ms including 90ms update delay",
        elapsed.as_millis()
    );

    delayed["valueContains"] = json!("永远不匹配");
    let stop = async {
        tokio::time::sleep(Duration::from_millis(75)).await;
        gate.pause(true);
        gate.pause(false);
    };
    let batch = request(vec![delayed, write("不应写入")]);
    let (interrupted, ()) = tokio::join!(gate.run(execute_act_batch(&db, &config, batch)), stop);
    let report = interrupted.unwrap().unwrap();
    assert!(!report.ok && report.completed_steps == 0, "{report:?}");
    assert!(report
        .error
        .as_deref()
        .is_some_and(|e| e.contains("COMPUTER_USE_PAUSED")));
    assert_eq!(
        native_ax::field(target, "表格输入 59", true)
            .await
            .unwrap()
            .unwrap(),
        expected[59]
    );
    let mut updated = check(59);
    updated["valueContains"] = json!("已更新");
    let report = gate
        .run(execute_act_batch(
            &db,
            &config,
            request(vec![check(59), write("数值已更新 ✓"), updated, check(20)]),
        ))
        .await
        .unwrap()
        .unwrap();
    assert!(report.ok && report.completed_steps == 4, "{report:?}");
    assert_eq!(report.steps[1].route_tier, "R3-AX");
    assert_eq!(report.steps[2].route_tier, "R3-AX-check");
    assert_eq!(
        native_ax::field(target, "表格输入 59", true)
            .await
            .unwrap()
            .unwrap(),
        "数值已更新 ✓"
    );
    println!(
        "disabled and wrong-value assertions stopped both suffixes; fresh read after write passed"
    );
    super::mcp_client::shutdown_cua_mcp_persistent().await;
    assert!(
        !dir.path().join("events").exists(),
        "unexpected activation or click"
    );
}

#[tokio::test]
#[ignore = "requires disposable AppKit fixture and a screen-capture authorized driver"]
async fn unlabeled_symbol_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let fixture = start_named_fixture(dir.path(), "icons");
    let pid = fixture.0.id() as i64;
    let session = format!("wise-shapes-{pid}");
    let config = ComputerUseConfig::default();
    let mut window = None;
    for _ in 0..30 {
        window = resolve_target_window(
            Some(pid),
            None,
            None,
            Some("Wise Automation Fixture"),
            false,
            Some(&session),
        )
        .await
        .ok();
        if window.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let (actual, wid) = window.expect("icon fixture not found");
    assert_eq!(actual, pid);
    let req = LocateManyRequest {
        use_local_model: false,
        pid: Some(pid),
        window_id: Some(wid),
        app: None,
        window_title: None,
        targets: [
            "查找图标",
            "symbol:gearshape",
            "通知",
            "symbol:plus",
            "symbol:unknown.glyph",
        ]
        .map(String::from)
        .to_vec(),
        include_screenshot: false,
    };
    for round in 0..4 {
        let start = std::time::Instant::now();
        let located = desktop_locate_many(&config, &req, Some(&session))
            .await
            .unwrap();
        assert_eq!(located["resolvedPid"], pid);
        assert_eq!(located["resolvedWindowId"], wid);
        assert!(located["captureId"].is_string() && located.get("screenshot").is_none());
        assert_eq!(located["matchedCount"], 3, "{located}");
        assert_eq!(located["ocrRequested"], false);
        let rows = located["results"].as_array().unwrap();
        for (i, row) in rows.iter().enumerate() {
            let point = &row["candidate"];
            if i >= 3 {
                assert!(
                    point.is_null(),
                    "duplicate or missing symbol must be rejected"
                );
                continue;
            }
            assert_eq!(point["engine"], "system_symbol");
            assert_eq!(point["requiresVerification"], true);
            let scale = 420.0 / located["imageWidth"].as_f64().unwrap();
            let x = point["x"].as_f64().unwrap() * scale;
            let from_bottom =
                (located["imageHeight"].as_f64().unwrap() - point["y"].as_f64().unwrap()) * scale;
            assert!(
                (x - (116 + 94 * i) as f64).abs() <= 3.0 && (from_bottom - 195.0).abs() <= 3.0,
                "{point}"
            );
        }
        println!(
            "5 glyph queries #{round}: {:?}, 3 hits and 2 safe rejections",
            start.elapsed()
        );
    }
    let mixed = LocateManyRequest {
        targets: [
            "symbol:gearshape",
            "Optical Sample",
            "symbol:plus",
            "验证点击",
        ]
        .map(String::from)
        .to_vec(),
        include_screenshot: true,
        ..req
    };
    let result = desktop_locate_many(&config, &mixed, Some(&session))
        .await
        .unwrap();
    assert_eq!(result["ocrRequested"], true);
    assert_eq!(result["ocrFailed"], false);
    let rows = &result["results"];
    assert_eq!(rows[0]["candidate"]["engine"], "system_symbol");
    assert_eq!(
        rows[1]["candidate"]["matchedText"], "Optical Sample",
        "{rows}"
    );
    assert!(rows[2]["candidate"].is_null());
    assert_eq!(rows[3]["candidate"]["engine"], "ax_frame");

    // Reuse exactly the same captured bytes across lookup and inspection.
    // Only the latter may satisfy the next full (including click) request.
    assert_eq!(rows[1]["candidate"]["requiresVerification"], true);
    let image = result["screenshot"].as_str().unwrap();
    let width = result["imageWidth"].as_u64().unwrap() as u32;
    let height = result["imageHeight"].as_u64().unwrap() as u32;
    let inspect = || super::vision_ocr::recognize_text_regions_from_base64(image, width, height, 1024, 0.0);
    let first = inspect().await.unwrap();
    assert_eq!(first["reused"], false);
    assert_ne!(first["engine"], "apple_vision_preview");
    assert_ne!(first["engine"], "apple_vision_latin");
    assert!(first.get("preview").is_none());
    let same = inspect().await.unwrap();
    assert_eq!(same["reused"], true);
    assert_eq!(same["regions"], first["regions"]);
    let bilingual = super::vision_ocr::locate_text(image, width, height, &["验证点击", "Optical Sample"]).await.unwrap();
    assert_eq!(bilingual["reused"], true);
    assert_eq!(bilingual["engine"], first["engine"]);
    assert!(bilingual.get("preview").is_none());
    println!("lookup {}, full bilingual OCR {}, same frame reused only within full mode",
        rows[1]["candidate"]["engine"], first["engine"]);
    let duplicate = locate_visual_in_window(
        &config,
        Some(pid),
        Some(wid),
        None,
        None,
        "symbol:plus",
        None,
        Some(&session),
        false,
    )
    .await
    .unwrap_err();
    assert!(duplicate.contains("唯一"), "{duplicate}");
    assert!(!dir.path().join("events").exists());
    super::mcp_client::shutdown_cua_mcp_persistent().await;
}

/// Independently check physical press counts, not only the AX return status.
#[tokio::test]
#[ignore = "requires authorized macOS Accessibility, Swift and cua-driver"]
async fn checkbox_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let fixture = start_named_fixture(dir.path(), "checks");
    let pid = fixture.0.id() as i64;
    let session = format!("wise-checks-{pid}");
    let config = ComputerUseConfig::default();
    let db = WiseDb(Mutex::new(open_migrated_test_connection()));
    let control = super::control::Control::default();
    let mut window = None;
    super::native_ax::warm();
    for _ in 0..30 {
        window = resolve_target_window(
            Some(pid),
            None,
            None,
            Some("Wise Automation Fixture"),
            false,
            Some(&session),
        )
        .await
        .ok();
        if window.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let (actual, wid) = window.expect("checkbox fixture");
    assert_eq!(actual, pid);
    super::native_ax::wait_for_warmup().await.unwrap();
    let request = |steps: Value| -> BatchActionRequest {
        serde_json::from_value(json!({
            "pid":pid, "windowId":wid, "session":session, "skipObserve":true, "steps":steps
        }))
        .unwrap()
    };
    let check =
        |name: &str, value: bool| json!({"action":"set_checked","name":name,"checked":value});
    let events = || std::fs::read_to_string(dir.path().join("events")).unwrap_or_default();
    let label = "显示行号";
    let visible =
        |name: &str| json!({"action":"wait_for","role":"AXCheckBox","name":name,"timeoutMs":500});
    let verify_ready = |name: &str| {
        control.run(execute_act_batch(
            &db,
            &config,
            request(json!([visible(name), check(label, true)])),
        ))
    };
    for name in ["重复设置", "停用设置"] {
        let report = verify_ready(name).await.unwrap().unwrap();
        assert!(!report.ok && report.completed_steps == 0, "{report:?}");
        assert_eq!(report.steps[0].route_tier, "R3-AX-check");
        assert!(events().is_empty());
    }
    let pause = async {
        tokio::time::sleep(Duration::from_millis(65)).await;
        control.pause(true);
        control.pause(false);
    };
    let (interrupted, ()) = tokio::join!(verify_ready("停用设置"), pause);
    let report = interrupted.unwrap().unwrap();
    assert_eq!(report.completed_steps, 0);
    assert!(report
        .error
        .as_deref()
        .is_some_and(|e| e.contains("COMPUTER_USE_PAUSED")));
    let mut with_snapshot = request(json!([visible(label)]));
    with_snapshot.skip_observe = false;
    let ready = control
        .run(execute_act_batch(&db, &config, with_snapshot))
        .await
        .unwrap()
        .unwrap();
    assert!(ready.final_state_summary.is_some());
    assert!(
        ready.ok && ready.steps[0].route_tier == "R3-AX-check",
        "{ready:?}"
    );
    assert!(events().is_empty());
    println!("duplicate, disabled and interrupted checkbox waits blocked every suffix");
    let locate: LocateManyRequest = serde_json::from_value(json!({
        "pid":pid, "windowId":wid, "targets":["重复设置",label,"停用设置"]
    }))
    .unwrap();
    let observed = desktop_locate_many(&config, &locate, Some(&session))
        .await
        .unwrap();
    assert_eq!(observed["ocrRequested"], false, "{observed}");
    assert_eq!(observed["modelRequested"], false);
    assert_eq!(observed["matchedCount"], 1);
    assert_eq!(observed["results"][1]["candidate"]["engine"], "ax_frame");
    for i in [0, 2] {
        let row = &observed["results"][i];
        assert!(
            row["candidate"].is_null() && row["reason"].is_string(),
            "{row}"
        );
    }
    let conflict = locate_visual_in_window(
        &config,
        Some(pid),
        Some(wid),
        None,
        None,
        "停用设置",
        None,
        Some(&session),
        false,
    )
    .await
    .unwrap_err();
    assert!(conflict.contains("禁用"), "{conflict}");
    let refused = control
        .run(execute_act_batch(
            &db,
            &config,
            request(json!([{"action":"visual_click","target":"重复设置"}])),
        ))
        .await
        .unwrap()
        .unwrap();
    assert!(!refused.ok && refused.completed_steps == 0, "{refused:?}");
    assert!(events().is_empty());
    let steps = json!([
        check(label, false),
        check(label, true),
        check(label, true),
        check(label, false),
        check(label, false)
    ]);
    let mut samples = vec![];
    for round in 1..=4 {
        let report = control
            .run(execute_act_batch(&db, &config, request(steps.clone())))
            .await
            .unwrap()
            .unwrap();
        assert!(report.ok, "{report:?}");
        assert_eq!(report.completed_steps, 5);
        let changes: Vec<_> = report
            .steps
            .iter()
            .map(|s| s.state_changed.unwrap())
            .collect();
        assert_eq!(changes, [false, true, false, true, false]);
        assert_eq!(
            events(),
            "checkbox 显示行号 1\ncheckbox 显示行号 0\n".repeat(round)
        );
        samples.push(report.total_duration_ms);
    }
    println!("20 state requests, 8 presses, 12 verified no-ops, per 5 steps {samples:?}ms");
    let before = events();
    for name in ["重复设置", "停用设置", "混合设置", "不存在"] {
        let report = control
            .run(execute_act_batch(
                &db,
                &config,
                request(json!([check(name, true), check(label, true)])),
            ))
            .await
            .unwrap()
            .unwrap();
        assert!(
            !report.ok && report.completed_steps == 0,
            "{name}: {report:?}"
        );
        assert_eq!(events(), before);
    }
    let report = control
        .run(execute_act_batch(
            &db,
            &config,
            request(json!([check("延迟还原", true), check(label, true)])),
        ))
        .await
        .unwrap()
        .unwrap();
    assert!(!report.ok && report.completed_steps == 0, "{report:?}");
    assert!(report.steps[0]
        .detail
        .as_deref()
        .unwrap()
        .contains("ACTION_OUTCOME_UNKNOWN"));
    assert_eq!(events(), format!("{before}checkbox 延迟还原 1\n"));
    super::mcp_client::shutdown_cua_mcp_persistent().await;
}

/// Compare AX acknowledgements with independently measured AppKit clip bounds.
#[tokio::test]
#[ignore = "requires authorized macOS Accessibility, Swift and cua-driver"]
async fn scroll_to_roundtrip() {
    let config = ComputerUseConfig::default();
    let db = WiseDb(Mutex::new(open_migrated_test_connection()));
    let control = super::control::Control::default();
    for variant in ["scroll", "scroll-only"] {
        let dir = tempfile::tempdir().unwrap();
        let fixture = start_named_fixture(dir.path(), variant);
        let pid = fixture.0.id() as i64;
        let session = format!("wise-scroll-{pid}");
        let mut window = None;
        super::native_ax::warm();
        for _ in 0..30 {
            window = resolve_target_window(
                Some(pid),
                None,
                None,
                Some("Wise Automation Fixture"),
                false,
                Some(&session),
            )
            .await
            .ok();
            if window.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let (actual, wid) = window.expect("scroll fixture");
        assert_eq!(pid, actual);
        super::native_ax::wait_for_warmup().await.unwrap();
        let request = |steps: Value| -> BatchActionRequest {
            serde_json::from_value(json!({
                "pid":pid, "windowId":wid, "session":session, "skipObserve":true, "steps":steps
            }))
            .unwrap()
        };
        let step = |percent: f64, duration: u32| json!({"action":"scroll_to","name":"文档","percent":percent,"durationMs":duration});
        let events = || {
            std::fs::read_to_string(dir.path().join("events"))
                .unwrap_or_default()
                .lines()
                .map(|line| {
                    let row: Vec<_> = line.split_whitespace().collect();
                    assert_eq!(
                        &row[..2],
                        &["scroll", "0"],
                        "wrong view or focus change: {line}"
                    );
                    [row[2], row[3], row[4]].map(|s| s.parse::<f64>().unwrap())
                })
                .collect::<Vec<_>>()
        };
        let execute = |steps| control.run(execute_act_batch(&db, &config, request(steps)));
        if variant == "scroll-only" {
            let result = execute(json!([{"action":"scroll_to","percent":100}]))
                .await
                .unwrap()
                .unwrap();
            assert!(result.ok, "{result:?}");
            assert!((events().last().unwrap()[1] - 1.0).abs() < 0.0005);
            let interrupted = execute(json!([step(0., 700),step(100., 0)])).await.unwrap().unwrap();
            assert!(!interrupted.ok && interrupted.completed_steps == 0, "{interrupted:?}");
            assert!(interrupted.error.as_deref().unwrap().contains("SCROLL_INTERRUPTED"));
            let stopped = events();
            assert!((stopped.last().unwrap()[1] - 0.35).abs() < 0.0005, "{stopped:?}");
            tokio::time::sleep(Duration::from_millis(80)).await;
            assert_eq!(events(), stopped);
            println!("independent scroll retained at 35%, remaining steps cancelled");
            continue;
        }
        let stale = execute(json!([
            step(75., 0), {"action":"click","x":12,"y":12,"captureId":"pre-scroll"}
        ])).await.unwrap().unwrap_err();
        assert!(stale.contains("STALE_CAPTURE"), "{stale}");
        assert!(events().is_empty());
        for invalid in [
            json!({"action":"scroll_to","percent":90}),
            json!({"action":"scroll_to","name":"侧栏","percent":90}),
            json!({"action":"scroll_to","name":"不存在","percent":10}),
            json!({"action":"scroll_to","name":"仅纵向","percent":90,"axis":"horizontal"}),
        ] {
            let report = execute(json!([invalid, step(60., 0)]))
                .await
                .unwrap()
                .unwrap();
            assert!(!report.ok && report.completed_steps == 0, "{report:?}");
            assert!(events().is_empty());
        }
        let mut durations = vec![];
        for round in 0..5 {
            let p = [37.5, 99.0, 0.0, 100.0, 24.3][round];
            let before = events().len();
            let report = execute(json!([step(p, 0), step(p, 0)]))
                .await
                .unwrap()
                .unwrap();
            assert!(report.ok, "{report:?}");
            assert_eq!(report.steps[0].state_changed, Some(true));
            assert_eq!(report.steps[1].state_changed, Some(false));
            let received = events();
            assert_eq!(received.len(), before + 1, "{received:?}");
            assert!((received.last().unwrap()[1] - p / 100.).abs() < 0.0005);
            durations.push(report.steps[0].duration_ms);
        }
        let horizontal = execute(
            json!([{"action":"scroll_to","name":"文档","axis":"horizontal","percent":64.5}]),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(horizontal.ok, "{horizontal:?}");
        let before = events();
        let last = before.last().unwrap();
        assert!(
            (last[0] - 0.645).abs() < 0.0005 && (last[1] - 0.243).abs() < 0.0005,
            "{last:?}"
        );
        let report = execute(json!([step(86., 260)])).await.unwrap().unwrap();
        assert!(report.ok, "{report:?}");
        let after = events();
        let frames = &after[before.len()..];
        assert!(frames.len() >= 6, "{frames:?}");
        assert!(frames
            .windows(2)
            .all(|p| p[0][1] <= p[1][1] && p[0][2] < p[1][2]));
        assert!(frames.iter().all(|p| (p[0] - 0.645).abs() < 0.0005));
        assert!((frames.last().unwrap()[1] - 0.86).abs() < 0.0005);
        println!(
            "scroll jumps {durations:?} ms, smooth {} ms, frames {frames:?}",
            report.steps[0].duration_ms
        );

        let pause = async {
            for _ in 0..100 {
                if events().len() > after.len() + 1 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            control.pause(true);
            control.pause(false);
        };
        let (report, _) = tokio::join!(execute(json!([step(0., 1500), step(100., 0)])), pause);
        let report = report.unwrap().unwrap();
        assert!(!report.ok && report.completed_steps == 0, "{report:?}");
        assert!(report
            .error
            .as_deref()
            .unwrap()
            .contains("COMPUTER_USE_PAUSED"));
        let stopped = events();
        assert!(stopped.len() > after.len() && (0.0..0.86).contains(&stopped.last().unwrap()[1]));
        tokio::time::sleep(Duration::from_millis(70)).await;
        assert_eq!(events(), stopped);
    }
    super::mcp_client::shutdown_cua_mcp_persistent().await;
}
