fn main() {
    // macOS dev：通过 build-time codegen + `tauri_build_context!` 把合并后的 Info.plist
    // 嵌入 `__TEXT,__info_plist`。勿用 `generate_context!`（proc-macro 会覆盖 padding），
    // 亦勿再用 `-sectcreate` 重复嵌入，否则 TCC 无法解析并直接 abort。
    println!("cargo:rerun-if-changed=Info.plist");
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=Entitlements.plist");

    #[cfg(target_os = "macos")]
    {
        validate_macos_privacy_plist();
        emit_info_plist_link_stamp();
        build_native_module("screenshot_analysis", &["Foundation", "Vision", "ImageIO", "CoreGraphics"]);
        build_native_module("computer_use_symbols", &["AppKit", "ImageIO", "CoreGraphics"]);
        build_native_module("computer_use_ax", &["Foundation", "ApplicationServices", "CoreGraphics"]);
        build_native_module("computer_use_overlay", &["AppKit", "CoreGraphics", "QuartzCore", "Foundation"]);
        build_finder_sync_extension();
    }

    // 使用 build-time codegen + `tauri_build_context!`，避免 `generate_context!` 在 proc-macro
    // 阶段再次写入未对齐的 plist，覆盖 build.rs 中的 padding。
    tauri_build::try_build(
        tauri_build::Attributes::default().codegen(tauri_build::CodegenContext::new()),
    )
    .expect("failed to run tauri build");

    #[cfg(target_os = "macos")]
    pad_dev_embedded_info_plist();
}

#[cfg(target_os = "macos")]
fn macos_sdk_path() -> String {
    std::env::var("SDKROOT")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| {
            let output = std::process::Command::new("xcrun")
                .args(["--sdk", "macosx", "--show-sdk-path"])
                .output()
                .expect("locate macOS SDK");
            assert!(output.status.success(), "locate macOS SDK failed");
            String::from_utf8(output.stdout)
                .expect("SDK path is UTF-8")
                .trim()
                .to_string()
        })
}

#[cfg(target_os = "macos")]
fn macos_target_arch() -> &'static str {
    match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => "arm64",
        Ok("x86_64") => "x86_64",
        _ => panic!("unsupported macOS native module architecture"),
    }
}

#[cfg(target_os = "macos")]
fn build_native_module(name: &str, frameworks: &[&str]) {
    use std::{env, path::PathBuf, process::Command};
    let source = format!("native/{name}.m");
    println!("cargo:rerun-if-changed={source}");
    println!("cargo:rerun-if-env-changed=SDKROOT");
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR"));
    let object = out.join(format!("{name}.o"));
    let archive = out.join(format!("libwise_{name}.a"));
    let arch = macos_target_arch();
    let sdk = macos_sdk_path();
    let status = Command::new("xcrun")
        .args([
            "--sdk",
            "macosx",
            "clang",
            "-c",
            &source,
            "-fobjc-arc",
            "-O2",
            "-mmacosx-version-min=12.0",
            "-arch",
            arch,
            "-isysroot",
            sdk.trim(),
            "-o",
        ])
        .arg(&object)
        .status()
        .expect("compile native module");
    assert!(status.success(), "compile native module failed");
    let status = Command::new("xcrun")
        .args(["libtool", "-static", "-o"])
        .arg(&archive)
        .arg(&object)
        .status()
        .expect("archive native module");
    assert!(status.success(), "archive native module failed");
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=wise_{name}");
    for framework in frameworks {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
}

/// 编译访达右键菜单扩展（Finder Sync），输出到 `gen/WiseFinderSync.appex`，
/// 由 tauri.conf.json 的 `bundle.macOS.files` 复制到 `Wise.app/Contents/PlugIns`。
/// 扩展必须与宿主应用使用同一签名身份，否则外层 codesign/公证会失败。
#[cfg(target_os = "macos")]
fn build_finder_sync_extension() {
    use std::path::PathBuf;
    use std::process::Command;

    let source = "native/finder_sync/WiseFinderSync.m";
    let plist = "native/finder_sync/Info.plist";
    let entitlements = "native/finder_sync/WiseFinderSync.entitlements";
    println!("cargo:rerun-if-changed={source}");
    println!("cargo:rerun-if-changed={plist}");
    println!("cargo:rerun-if-changed={entitlements}");
    println!("cargo:rerun-if-env-changed=APPLE_SIGNING_IDENTITY");
    println!("cargo:rerun-if-env-changed=SDKROOT");

    let appex = PathBuf::from("gen/WiseFinderSync.appex");
    let contents = appex.join("Contents");
    let macos_dir = contents.join("MacOS");
    std::fs::create_dir_all(&macos_dir).expect("create Finder sync extension directory");

    let plist_dest = contents.join("Info.plist");
    let plist_bytes = std::fs::read(plist).expect("read Finder sync Info.plist");
    if std::fs::read(&plist_dest).ok().as_deref() != Some(plist_bytes.as_slice()) {
        std::fs::write(&plist_dest, plist_bytes).expect("write Finder sync Info.plist");
    }

    let binary = macos_dir.join("WiseFinderSync");
    let arch = macos_target_arch();
    let sdk = macos_sdk_path();
    let status = Command::new("xcrun")
        .args([
            "--sdk",
            "macosx",
            "clang",
            "-fobjc-arc",
            "-O2",
            "-mmacosx-version-min=12.0",
            "-arch",
            arch,
            "-isysroot",
            sdk.trim(),
            "-framework",
            "FinderSync",
            "-framework",
            "Cocoa",
            "-e",
            "_NSExtensionMain",
            "-o",
        ])
        .arg(&binary)
        .arg(source)
        .status()
        .expect("compile Finder sync extension");
    assert!(status.success(), "compile Finder sync extension failed");

    // 与 Tauri 打包器对宿主应用使用的签名身份保持一致；未显式指定时与配置里的 "-" 一致做 ad-hoc 签名。
    let identity = std::env::var("APPLE_SIGNING_IDENTITY")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "-".to_string());
    let mut codesign = Command::new("codesign");
    codesign
        .arg("--force")
        .arg("--sign")
        .arg(&identity)
        .arg("--options")
        .arg("runtime")
        .arg("--entitlements")
        .arg(entitlements);
    let status = codesign
        .arg(&appex)
        .status()
        .expect("codesign Finder sync extension");
    assert!(status.success(), "codesign Finder sync extension failed");
}

/// dev 构建时 tauri-codegen 会把合并后的 Info.plist 写入 OUT_DIR 并由 `embed_plist` 链接进
/// `__TEXT,__info_plist`。若字节长度不是 4 的倍数，链接器会在段尾补 0，TCC 会把 `</plist>`
/// 与 `>` 拆开并判定缺少 NSSpeechRecognitionUsageDescription 后直接 abort。
#[cfg(target_os = "macos")]
fn pad_dev_embedded_info_plist() {
    let out_dir = match std::env::var("OUT_DIR") {
        Ok(dir) => dir,
        Err(_) => return,
    };

    let entries = match std::fs::read_dir(&out_dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }

        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(_) => continue,
        };

        if !bytes.starts_with(b"<?xml")
            || !bytes
                .windows(b"NSSpeechRecognitionUsageDescription".len())
                .any(|window| window == b"NSSpeechRecognitionUsageDescription")
        {
            continue;
        }

        let original_len = bytes.len();
        let mut padded = bytes;
        while padded.len() % 4 != 0 {
            padded.push(b'\n');
        }

        if padded.len() != original_len {
            std::fs::write(&path, &padded).expect("pad dev embedded Info.plist for TCC alignment");
        }
        return;
    }
}

/// 让 `wise` 可执行文件在 Info.plist 变更后必定重链；仅重编 `tauri_app_lib` 不会刷新 `__info_plist`。
#[cfg(target_os = "macos")]
fn emit_info_plist_link_stamp() {
    use std::hash::{Hash, Hasher};

    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    for path in ["Info.plist", "tauri.conf.json"] {
        if let Ok(bytes) = std::fs::read(path) {
            bytes.hash(&mut hasher);
        }
    }
    println!(
        "cargo:rustc-env=WISE_INFO_PLIST_LINK_STAMP={}",
        hasher.finish()
    );
}

#[cfg(target_os = "macos")]
fn validate_macos_privacy_plist() {
    const PLIST_PATH: &str = "Info.plist";
    const REQUIRED_KEYS: &[&str] = &[
        "NSMicrophoneUsageDescription",
        "NSSpeechRecognitionUsageDescription",
    ];

    let content = match std::fs::read_to_string(PLIST_PATH) {
        Ok(c) => c,
        Err(e) => panic!("{PLIST_PATH} 无法读取: {e}"),
    };

    for key in REQUIRED_KEYS {
        if !content.contains(&format!("<key>{key}</key>")) {
            panic!(
                "{PLIST_PATH} 缺少 {key}。\
                 麦克风/语音识别在未声明用途说明时，macOS TCC 会直接 abort 进程。"
            );
        }
    }
}
