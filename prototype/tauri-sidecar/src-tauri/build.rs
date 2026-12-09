fn main() {
    if cfg!(any(
        feature = "windows-candidate",
        feature = "linux-candidate"
    )) {
        let manifest = tauri_build::AppManifest::new().commands(&[
            "import_preview",
            "import_choose",
            "import_confirm",
            "import_fresh",
            "import_later",
        ]);
        tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
            .expect("Build isolated Candidate command permissions");
    } else {
        tauri_build::build();
    }
}
