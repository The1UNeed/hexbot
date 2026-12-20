fn main() {
    println!("cargo:rerun-if-changed=assets/Info.plist");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        // A checkout has no packaged runtime alongside the daemon.
        for file in [
            "build-computer-use.sh",
            "mac-computer-use.m",
            "mac-desktop.js",
            "../../../apps/web/src/lib/face-geometry.ts",
        ] {
            println!("cargo:rerun-if-changed=assets/{file}");
        }
        println!("cargo:rerun-if-changed=../../apps/desktop/build/icon.icns");
        assert!(
            std::process::Command::new("sh")
                .args([
                    "assets/build-computer-use.sh",
                    &std::env::var("OUT_DIR").unwrap(),
                    &std::env::var("CARGO_CFG_TARGET_ARCH").unwrap()
                ])
                .env("HEXBOT_CHANNEL", "dev")
                .status()
                .unwrap()
                .success()
        );
        // A login service runs outside the app bundle. Give macOS the
        // product identity and usage descriptions for its own requests.
        let root = std::env::var("CARGO_MANIFEST_DIR").unwrap();
        println!(
            "cargo:rustc-link-arg-bin=hexbot=-Wl,-sectcreate,__TEXT,__info_plist,{root}/assets/Info.plist"
        );
    }
}
