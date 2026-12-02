use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::Deserialize;
use serde_json::json;
use tauri::{
    async_runtime::Mutex,
    plugin::{Builder, PluginHandle, TauriPlugin},
    Manager, State, Wry,
};
use zeroize::Zeroizing;

const MAX_FILE_BYTES: usize = 25 * 1024 * 1024;
const CHUNK_BYTES: usize = 512 * 1024;

pub(crate) struct AndroidFiles {
    plugin: PluginHandle<Wry>,
    save_in_progress: Mutex<()>,
}

pub(crate) fn init() -> TauriPlugin<Wry> {
    Builder::new("akfes-files")
        .setup(|app, api| {
            let plugin = api.register_android_plugin(
                "io.github.smarttiger2338.akfes.messenger",
                "AkfesFilesPlugin",
            )?;
            app.manage(AndroidFiles {
                plugin,
                save_in_progress: Mutex::new(()),
            });
            Ok(())
        })
        .build()
}

#[derive(Deserialize)]
struct DocumentSelection {
    selected: bool,
}

fn safe_mime_type(value: &str) -> &str {
    fn valid_part(part: &str) -> bool {
        !part.is_empty()
            && part.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'+' | b'-' | b'_')
            })
    }

    if value.len() <= 120
        && value
            .split_once('/')
            .is_some_and(|(kind, subtype)| valid_part(kind) && valid_part(subtype))
    {
        value
    } else {
        "application/octet-stream"
    }
}

#[tauri::command]
pub(crate) async fn save_android_document(
    state: State<'_, AndroidFiles>,
    file_name: String,
    mime_type: String,
    data_b64: String,
) -> Result<bool, String> {
    let save_guard = state
        .save_in_progress
        .try_lock()
        .map_err(|_| "파일 저장이 이미 진행 중입니다.".to_string())?;
    let name = file_name.trim();
    if matches!(name, "" | "." | "..")
        || name.chars().count() > 180
        || name.chars().any(|ch| ch.is_control() || matches!(ch, '/' | '\\'))
    {
        return Err("파일 이름을 사용할 수 없습니다.".into());
    }

    let data_b64 = Zeroizing::new(data_b64);
    if data_b64.len() > MAX_FILE_BYTES.div_ceil(3) * 4 {
        return Err("25 MiB 이하의 파일만 저장할 수 있습니다.".into());
    }
    let data = Zeroizing::new(
        BASE64
            .decode(data_b64.as_bytes())
            .map_err(|_| "파일 데이터를 읽을 수 없습니다.".to_string())?,
    );
    drop(data_b64);
    if data.len() > MAX_FILE_BYTES {
        return Err("25 MiB 이하의 파일만 저장할 수 있습니다.".into());
    }

    let plugin = &state.plugin;
    let selection: DocumentSelection = plugin
        .run_mobile_plugin_async(
            "beginSave",
            json!({"fileName": name, "mimeType": safe_mime_type(&mime_type)}),
        )
        .await
        .map_err(|error| error.to_string())?;
    if !selection.selected {
        return Ok(false);
    }

    // Keep plaintext in memory and transfer small pieces to the stream opened by the picker.
    let write_result = async {
        for bytes in data.chunks(CHUNK_BYTES) {
            plugin
                .run_mobile_plugin_async::<()>("writeChunk", json!({"dataB64": BASE64.encode(bytes)}))
                .await?;
        }
        plugin.run_mobile_plugin_async::<()>("finishSave", ()).await
    }
    .await;
    if let Err(error) = write_result {
        let _ = plugin.run_mobile_plugin_async::<()>("abortSave", ()).await;
        return Err(error.to_string());
    }

    drop(save_guard);
    Ok(true)
}
