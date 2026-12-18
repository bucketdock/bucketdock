use std::time::Duration;

use semver::Version;
use serde::Deserialize;
use tauri::{menu::MenuItem, AppHandle};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

use crate::{open_external, REPO_URL};

const LATEST_RELEASE: &str = "https://api.github.com/repos/bucketdock/bucketdock/releases/latest";

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    state: String,
}

enum Update {
    Current,
    Preparing(Version),
    Available { version: Version, url: String },
}

impl Release {
    fn update_for(&self, current: &Version, arch: &str) -> anyhow::Result<Update> {
        let tag = &self.tag_name;
        let version = Version::parse(tag.strip_prefix('v').unwrap_or(tag))?;
        if !version.pre.is_empty() || !version.cmp_precedence(current).is_gt() {
            return Ok(Update::Current);
        }

        // Tauri names the Intel DMG "x64", unlike the Rust target and ZIP.
        let arch = if arch == "x86_64" { "x64" } else { arch };
        let dmg = format!("BucketDock_{version}_{arch}.dmg");
        // Release Please publishes the tag before the macOS builds finish.
        let ready = self
            .assets
            .iter()
            .any(|asset| asset.name == dmg && asset.state == "uploaded");
        if !ready {
            return Ok(Update::Preparing(version));
        }

        let url = format!("{REPO_URL}/releases/download/{tag}/{dmg}");
        Ok(Update::Available { version, url })
    }
}

async fn latest_update(current: &Version) -> anyhow::Result<Update> {
    let release = reqwest::Client::builder()
        .user_agent("BucketDock")
        .timeout(Duration::from_secs(15))
        .build()?
        .get(LATEST_RELEASE)
        .send()
        .await?
        .error_for_status()?
        .json::<Release>()
        .await?;

    release.update_for(current, std::env::consts::ARCH)
}

pub fn check(item: MenuItem<tauri::Wry>) {
    let _ = item.set_enabled(false);
    let _ = item.set_text("Checking for Updates…");
    tauri::async_runtime::spawn(async move {
        let app = item.app_handle();
        let current = &app.package_info().version;
        let result = latest_update(current).await;
        let _ = item.set_text("Check for Updates…");
        let _ = item.set_enabled(true);

        match result {
            Ok(Update::Current) => app
                .dialog()
                .message(format!("You’re running BucketDock {current}."))
                .title("BucketDock is up to date")
                .show(|_| {}),
            Ok(Update::Available { version, url }) => offer_link(
                app,
                &format!("BucketDock {version} is available"),
                &format!(
                    "You’re running {current}. After downloading, quit BucketDock, \
                     open the disk image, and drag BucketDock into Applications. \
                     Choose Replace when prompted."
                ),
                "Download Update",
                url,
            ),
            Ok(Update::Preparing(version)) => offer_link(
                app,
                &format!("BucketDock {version} is coming soon"),
                "The installer for this Mac isn’t available yet. Check again later.",
                "View Release",
                format!("{REPO_URL}/releases/latest"),
            ),
            Err(error) => {
                log::warn!("Update check failed: {error}");
                offer_link(
                    app,
                    "Couldn’t check for updates",
                    "Try again later or check GitHub Releases in your browser.",
                    "View Releases",
                    format!("{REPO_URL}/releases"),
                );
            }
        }
    });
}

fn offer_link(app: &AppHandle, title: &str, message: &str, button: &str, url: String) {
    let app = app.clone();
    app.dialog()
        .message(message)
        .title(title)
        .buttons(MessageDialogButtons::OkCancelCustom(
            button.into(),
            "Later".into(),
        ))
        .show(move |confirmed| {
            if confirmed && open_external(&app, &url).is_err() {
                app.dialog()
                    .message(format!("Open this link in your browser:\n{url}"))
                    .title("Couldn’t open the browser")
                    .show(|_| {});
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(tag: &str) -> Release {
        serde_json::from_value(serde_json::json!({
            "tag_name": tag,
            "assets": [
                {"name": "BucketDock_0.1.10_aarch64.dmg", "state": "uploaded"},
                {"name": "BucketDock_0.1.10_x64.dmg", "state": "uploaded"},
                {"name": "BucketDock-x86_64.zip", "state": "uploaded"}
            ]
        }))
        .unwrap()
    }

    #[test]
    fn offers_only_newer_stable_versions() {
        let current = Version::new(0, 1, 10);
        for tag in ["v0.1.9", "v0.1.10", "v0.1.10+build", "v0.2.0-beta.1"] {
            let update = release(tag).update_for(&current, "aarch64").unwrap();
            assert!(matches!(update, Update::Current), "{tag}");
        }
        assert!(release("invalid").update_for(&current, "aarch64").is_err());
    }

    #[test]
    fn selects_the_versioned_dmg_for_each_mac_build() {
        let current = Version::new(0, 1, 9);
        for (arch, suffix) in [("aarch64", "aarch64"), ("x86_64", "x64")] {
            let update = release("v0.1.10").update_for(&current, arch).unwrap();
            let Update::Available { version, url } = update else {
                panic!("expected an update for {arch}");
            };
            assert_eq!(version, Version::new(0, 1, 10));
            assert_eq!(
                url,
                format!("{REPO_URL}/releases/download/v0.1.10/BucketDock_0.1.10_{suffix}.dmg")
            );
        }
    }

    #[test]
    fn waits_for_the_matching_installer_to_finish_uploading() {
        let current = Version::new(0, 1, 9);
        let mut latest = release("v0.1.10");
        latest.assets[1].state = "starter".into();
        let update = latest.update_for(&current, "x86_64").unwrap();
        assert!(matches!(update, Update::Preparing(_)));

        latest.assets.remove(1);
        let update = latest.update_for(&current, "x86_64").unwrap();
        assert!(matches!(update, Update::Preparing(_)));
    }
}
