fn main() {
    // macOS: the correction engine's Core Audio part (process tap) is Objective-C.
    println!("cargo:rerun-if-changed=macos/tap.m");
    println!("cargo:rerun-if-changed=macos/tap.h");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        cc::Build::new().file("macos/tap.m").include("macos").flag("-fobjc-arc").compile("sfoh_tap");
        for fw in ["Foundation", "CoreFoundation", "CoreAudio", "AudioToolbox"] {
            println!("cargo:rustc-link-lib=framework={fw}");
        }
    }
    tauri_build::build()
}
