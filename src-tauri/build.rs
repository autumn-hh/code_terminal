#[cfg(feature = "desktop")]
fn git(args: &[&str]) -> Option<String> {
    let output = std::process::Command::new("git").args(args).output().ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

fn main() {
    #[cfg(feature = "desktop")]
    {
        use std::time::{SystemTime, UNIX_EPOCH};

        for path in ["src", "../dist", "Cargo.toml", "Cargo.lock"] {
            println!("cargo:rerun-if-changed={path}");
        }
        for reference in [
            Some("HEAD".to_owned()),
            git(&["symbolic-ref", "-q", "HEAD"]),
        ]
        .into_iter()
        .flatten()
        {
            if let Some(path) = git(&["rev-parse", "--git-path", &reference]) {
                println!("cargo:rerun-if-changed={path}");
            }
        }
        let revision = git(&["describe", "--always", "--dirty", "--exclude", "*"])
            .unwrap_or_else(|| "unknown".into());
        let built_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        println!("cargo:rustc-env=BUILD_REVISION={revision}");
        println!("cargo:rustc-env=BUILD_TIMESTAMP={built_at}");
        tauri_build::build()
    }
}
