use super::{profile_hash, StoredIdentity};
use serde::{Deserialize, Serialize};
use tauri::{plugin, AppHandle, Manager, Wry};
use zeroize::Zeroizing;

struct Vault(plugin::PluginHandle<Wry>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReadArgs {
    profile_hash: String,
}

#[derive(Deserialize)]
struct ReadResult {
    identity: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WriteArgs<'a> {
    profile_hash: String,
    identity: &'a str,
}

pub(super) fn plugin() -> plugin::TauriPlugin<Wry> {
    // The plugin has no webview command handler. Only the Rust crypto code
    // calls its Android methods that can read the private device state.
    plugin::Builder::new("akfes-identity-vault")
        .setup(|app, api| {
            let handle = api.register_android_plugin(
                "io.github.smarttiger2338.akfes.messenger",
                "AkfesVaultPlugin",
            )?;
            app.manage(Vault(handle));
            Ok(())
        })
        .build()
}

pub(super) fn load_identity_file(
    app: &AppHandle,
    profile: &str,
) -> Result<Option<StoredIdentity>, String> {
    let vault = app.state::<Vault>();
    let result: ReadResult = vault.0
        .run_mobile_plugin(
            "readIdentity",
            ReadArgs {
                profile_hash: profile_hash(profile)?,
            },
        )
        .map_err(|_| "Android 기기 키를 열 수 없습니다.".to_owned())?;

    result.identity
        .map(|identity| {
            let plaintext = Zeroizing::new(identity);
            serde_json::from_str(plaintext.as_str())
                .map_err(|_| "Android 기기 키 상태를 읽을 수 없습니다.".to_owned())
        })
        .transpose()
}

pub(super) fn write_identity(
    app: &AppHandle,
    profile: &str,
    identity: &StoredIdentity,
) -> Result<(), String> {
    let plaintext = Zeroizing::new(
        serde_json::to_string(identity).map_err(|_| "기기 키 상태를 저장할 수 없습니다.".to_owned())?,
    );
    let vault = app.state::<Vault>();
    vault.0
        .run_mobile_plugin(
            "writeIdentity",
            WriteArgs {
                profile_hash: profile_hash(profile)?,
                identity: plaintext.as_str(),
            },
        )
        .map_err(|_| "Android 기기 키를 저장할 수 없습니다.".to_owned())
}
