use std::collections::HashMap;
use std::io::Read;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use reqwest::blocking::Client;

const MAX_ICON_BYTES: u64 = 1024 * 1024;
static DEFAULT_ICONS: OnceLock<Mutex<HashMap<String, Vec<u8>>>> = OnceLock::new();

fn icon_url(provider: &str, domain: &str) -> Result<String, String> {
    if domain.is_empty()
        || !domain
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    {
        return Err("无效的图标域名".into());
    }
    match provider {
        "google" => Ok(format!(
            "https://www.google.com/s2/favicons?domain={domain}&sz=128"
        )),
        "duckduckgo" => Ok(format!("https://icons.duckduckgo.com/ip3/{domain}.ico")),
        _ => Err("不支持的图标来源".into()),
    }
}

struct IconData {
    bytes: Vec<u8>,
    mime: String,
}

fn read_icon(client: &Client, url: &str, allow_missing: bool) -> Result<IconData, String> {
    let response = client.get(url).send().map_err(|e| e.to_string())?;
    if !response.status().is_success() && !(allow_missing && response.status() == 404) {
        return Err("图标不存在".into());
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !content_type.starts_with("image/") {
        return Err("响应不是图标".into());
    }
    let mut bytes = Vec::new();
    response
        .take(MAX_ICON_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.is_empty() || bytes.len() as u64 > MAX_ICON_BYTES {
        return Err("图标大小无效".into());
    }
    Ok(IconData {
        bytes,
        mime: content_type
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_string(),
    })
}

fn fetch_verified_favicon_blocking(
    provider: String,
    domain: String,
) -> Result<Option<String>, String> {
    let url = icon_url(&provider, &domain)?;
    let fallback_url = icon_url(&provider, "fallvault-no-icon.invalid")?;
    let client = Client::builder()
        .timeout(Duration::from_secs(8))
        .connect_timeout(Duration::from_secs(3))
        .build()
        .map_err(|e| e.to_string())?;
    let cache = DEFAULT_ICONS.get_or_init(|| Mutex::new(HashMap::new()));
    let cached = cache
        .lock()
        .map_err(|e| e.to_string())?
        .get(&provider)
        .cloned();
    let (icon, fallback) = if let Some(fallback) = cached {
        (read_icon(&client, &url, false)?, fallback)
    } else {
        // Fetch the reference in parallel so checking placeholders adds no serial network timeout.
        let (icon, fallback) = std::thread::scope(|scope| {
            let icon = scope.spawn(|| read_icon(&client, &url, false));
            let fallback = read_icon(&client, &fallback_url, true);
            Ok::<_, String>((
                icon.join().map_err(|_| "图标请求线程失败".to_string())?,
                fallback,
            ))
        })?;
        let fallback = fallback?.bytes;
        cache
            .lock()
            .map_err(|e| e.to_string())?
            .insert(provider, fallback.clone());
        (icon?, fallback)
    };
    if icon.bytes == fallback {
        return Ok(None);
    }
    Ok(Some(format!(
        "data:{};base64,{}",
        icon.mime,
        B64.encode(&icon.bytes)
    )))
}

#[tauri::command]
pub async fn fetch_verified_favicon(
    provider: String,
    domain: String,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || fetch_verified_favicon_blocking(provider, domain))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;

    #[test]
    fn favicon_sources_reject_unsupported_providers_and_domain_injection() {
        assert!(icon_url("google", "example.com")
            .unwrap()
            .ends_with("domain=example.com&sz=128"));
        assert!(icon_url("duckduckgo", "example.com")
            .unwrap()
            .ends_with("/example.com.ico"));
        assert!(icon_url("unknown", "example.com").is_err());
        assert!(icon_url("google", "example.com&sz=16").is_err());
        assert!(icon_url("duckduckgo", "example.com/path").is_err());
    }

    #[test]
    fn favicon_reader_rejects_error_pages_and_accepts_missing_icon_reference() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            for (status, mime, body) in [
                (200, "image/png", "real-icon"),
                (404, "image/png", "placeholder"),
                (404, "image/png", "placeholder"),
                (200, "text/html", "error page"),
            ] {
                let (mut socket, _) = listener.accept().unwrap();
                let mut request = [0; 4096];
                socket.read(&mut request).unwrap();
                write!(socket, "HTTP/1.1 {status} Test\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let client = Client::builder().no_proxy().build().unwrap();
        assert_eq!(read_icon(&client, &url, false).unwrap().bytes, b"real-icon");
        assert!(read_icon(&client, &url, false).is_err());
        assert_eq!(
            read_icon(&client, &url, true).unwrap().bytes,
            b"placeholder"
        );
        assert!(read_icon(&client, &url, false).is_err());
        server.join().unwrap();
    }
}

#[tauri::command]
pub async fn fetch_icon_image(url: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let url = reqwest::Url::parse(&url).map_err(|e| e.to_string())?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err("只支持 HTTP 或 HTTPS 图标".into());
        }
        let client = Client::builder()
            .timeout(Duration::from_secs(8))
            .build()
            .map_err(|e| e.to_string())?;
        let image = read_icon(&client, url.as_str(), false)?;
        Ok(format!(
            "data:{};base64,{}",
            image.mime,
            B64.encode(image.bytes)
        ))
    })
    .await
    .map_err(|e| e.to_string())?
}
