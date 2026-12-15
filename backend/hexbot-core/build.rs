fn main() {
    println!("cargo:rerun-if-changed=assets/Info.plist");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        // A login service runs outside the app bundle. Give macOS the
        // product identity and usage descriptions for its own requests.
        let root = std::env::var("CARGO_MANIFEST_DIR").unwrap();
        println!(
            "cargo:rustc-link-arg-bin=hexbot=-Wl,-sectcreate,__TEXT,__info_plist,{root}/assets/Info.plist"
        );
    }
}
