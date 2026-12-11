fn main() {
    // The page may call only these two commands (see capabilities/default.json).
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&["save_file", "set_lang"])),
    )
    .expect("failed to run build script");
}
