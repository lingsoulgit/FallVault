use std::collections::HashSet;
use std::io::Read;
use std::time::Duration;

use dom_query::Document;
use serde::Serialize;

const MAX_HTML_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Serialize)]
pub struct WebsiteIcon {
    url: String,
    kind: &'static str,
    size: u32,
}

#[derive(Debug, Default, Serialize)]
pub struct WebsiteMetadata {
    title: Option<String>,
    icons: Vec<WebsiteIcon>,
}

fn extract_metadata(html: &str, page_url: &reqwest::Url) -> WebsiteMetadata {
    let document = Document::from(html);
    let title = document
        .select_single("title")
        .text()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let title = if title.is_empty() {
        None
    } else {
        Some(title.chars().take(200).collect())
    };
    let base_url = document
        .select_single("base[href]")
        .attr("href")
        .and_then(|href| page_url.join(href.trim()).ok())
        .filter(|url| matches!(url.scheme(), "http" | "https"))
        .unwrap_or_else(|| page_url.clone());
    let mut icons = Vec::new();
    for link in document.select("link[rel][href]").iter() {
        let rel = link.attr_or("rel", "").to_ascii_lowercase();
        let rel: Vec<_> = rel.split_whitespace().collect();
        let kind = if rel.contains(&"icon") {
            "favicon"
        } else if rel.contains(&"apple-touch-icon") || rel.contains(&"apple-touch-icon-precomposed")
        {
            "apple"
        } else {
            continue;
        };
        let href = link.attr_or("href", "");
        if href.trim().is_empty() {
            continue;
        }
        let Ok(url) = base_url.join(href.trim()) else {
            continue;
        };
        if !matches!(url.scheme(), "http" | "https") {
            continue;
        }
        let sizes = link.attr_or("sizes", "").to_ascii_lowercase();
        let vector = link
            .attr_or("type", "")
            .eq_ignore_ascii_case("image/svg+xml")
            || url.path().to_ascii_lowercase().ends_with(".svg")
            || sizes.split_whitespace().any(|size| size == "any");
        let size = if vector {
            u32::MAX
        } else {
            sizes
                .split_whitespace()
                .filter_map(|size| {
                    let (width, height) = size.split_once('x')?;
                    Some(width.parse::<u32>().ok()?.min(height.parse::<u32>().ok()?))
                })
                .max()
                .unwrap_or(0)
        };
        icons.push(WebsiteIcon {
            url: url.into(),
            kind,
            size,
        });
    }
    icons.sort_by(|a, b| {
        (a.kind != "favicon")
            .cmp(&(b.kind != "favicon"))
            .then_with(|| b.size.cmp(&a.size))
    });
    let mut seen = HashSet::new();
    icons.retain(|icon| seen.insert(icon.url.clone()));
    icons.truncate(32);
    WebsiteMetadata { title, icons }
}

fn fetch_metadata_blocking(url: String) -> Result<WebsiteMetadata, String> {
    let parsed = reqwest::Url::parse(url.trim()).map_err(|_| "网页地址格式不正确".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("只支持 HTTP 或 HTTPS 网页".into());
    }
    let client = reqwest::blocking::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) FallVault/1.1")
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|e| format!("初始化网页请求失败: {e}"))?;
    let response = client
        .get(parsed)
        .header(reqwest::header::ACCEPT, "text/html,application/xhtml+xml")
        .send()
        .and_then(reqwest::blocking::Response::error_for_status)
        .map_err(|e| format!("读取网页失败: {e:?}"))?;
    if let Some(content_type) = response.headers().get(reqwest::header::CONTENT_TYPE) {
        let value = content_type
            .to_str()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !value.contains("text/html") && !value.contains("application/xhtml+xml") {
            return Ok(WebsiteMetadata::default());
        }
    }
    let page_url = response.url().clone();
    let mut bytes = Vec::new();
    response
        .take(MAX_HTML_BYTES)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读取网页内容失败: {e}"))?;
    Ok(extract_metadata(
        &String::from_utf8_lossy(&bytes),
        &page_url,
    ))
}

#[tauri::command]
pub async fn fetch_website_metadata(url: String) -> Result<WebsiteMetadata, String> {
    tauri::async_runtime::spawn_blocking(move || fetch_metadata_blocking(url))
        .await
        .map_err(|e| format!("网页信息任务失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn website_metadata_resolves_paths_and_prioritizes_declared_high_resolution_icons() {
        let page = reqwest::Url::parse("https://example.com/account/login").unwrap();
        let html = r#"<!doctype html><title> Example &amp; &#x4E2D;&#25991; </title>
            <link REL='shortcut ICON' href='/small.ico' sizes='16x16 32x32'>
            <link rel=icon href=../large.png sizes=256x256 type=image/png>
            <link rel=icon href='//cdn.example.com/vector.svg' type='image/svg+xml' sizes=any>
            <link rel=apple-touch-icon href='https://cdn.example.com/apple.png' sizes=180x180>
            <link rel=apple-touch-icon-precomposed href='/apple-pre.png' sizes=192x192>
            <link rel=icon href='/small.ico' sizes=16x16>
            <link rel=stylesheet href='/style.css'>
            <link rel=icon href='javascript:alert(1)'>
            <!-- <link rel=icon href='/comment.png'> -->
            <script>const text = '<link rel="icon" href="/script.png">';</script>"#;
        let metadata = extract_metadata(html, &page);
        assert_eq!(metadata.title.as_deref(), Some("Example & 中文"));
        let urls: Vec<_> = metadata
            .icons
            .iter()
            .map(|icon| icon.url.as_str())
            .collect();
        assert_eq!(
            urls,
            [
                "https://cdn.example.com/vector.svg",
                "https://example.com/large.png",
                "https://example.com/small.ico",
                "https://example.com/apple-pre.png",
                "https://cdn.example.com/apple.png"
            ]
        );
        assert_eq!(metadata.icons[2].size, 32);
        assert_eq!(metadata.icons[3].kind, "apple");
    }

    #[test]
    fn website_metadata_parses_navicat_icon_without_sizes_attribute() {
        let url = reqwest::Url::parse("https://www.navicat.com/en/").unwrap();
        let metadata = extract_metadata(
            r#"<title>Navicat GUI | Comprehensive Database Management Tool</title>
            <link rel="icon" href="/images/Navicat_16_Premium_win_256x256.ico" type="image/x-icon" />"#,
            &url,
        );
        assert_eq!(metadata.icons.len(), 1);
        assert_eq!(
            metadata.icons[0].url,
            "https://www.navicat.com/images/Navicat_16_Premium_win_256x256.ico"
        );
        assert_eq!(metadata.icons[0].kind, "favicon");
        assert_eq!(metadata.icons[0].size, 0);
    }

    #[test]
    fn website_metadata_respects_base_url_and_ignores_invalid_icons() {
        let page = reqwest::Url::parse("http://redirected.example:8080/folder/page").unwrap();
        let metadata = extract_metadata(
            r#"<base href='//cdn.example.com/assets/'>
            <link rel=icon href='logo.png?x=1&amp;y=2' sizes='bad 128x192'>
            <link rel=icon href=''> <link rel=icon href='data:image/png;base64,AA==' >
            <link rel=icon href='file:///tmp/icon.png'>"#,
            &page,
        );
        assert_eq!(metadata.icons.len(), 1);
        assert_eq!(
            metadata.icons[0].url,
            "http://cdn.example.com/assets/logo.png?x=1&y=2"
        );
        assert_eq!(metadata.icons[0].size, 128);
        assert!(metadata.title.is_none());
        let metadata = extract_metadata("<link rel=icon href='logo.ico'>", &page);
        assert_eq!(
            metadata.icons[0].url,
            "http://redirected.example:8080/folder/logo.ico"
        );
    }

    #[test]
    fn website_metadata_caps_icon_requests_and_normalizes_title() {
        let page = reqwest::Url::parse("https://example.com").unwrap();
        let html = format!(
            "<title> {} </title>{}",
            "T".repeat(250),
            (0..100)
                .map(|i| format!("<link rel=icon href='/icon-{i}.png'>"))
                .collect::<String>()
        );
        let metadata = extract_metadata(&html, &page);
        assert_eq!(metadata.title.unwrap().len(), 200);
        assert_eq!(metadata.icons.len(), 32);
    }
    #[test]
    fn website_metadata_fetch_uses_redirected_page_url_and_rejects_non_html() {
        use std::io::Write;
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            for (path, status, headers, body) in [
                (
                    "/start",
                    302,
                    "Location: /folder/page\r\nContent-Type: text/html",
                    "",
                ),
                (
                    "/folder/page",
                    200,
                    "Content-Type: text/html",
                    "<title>Redirected</title><link rel=icon href='../assets/icon.svg'>",
                ),
                ("/image", 200, "Content-Type: image/png", "not html"),
                (
                    "/missing",
                    404,
                    "Content-Type: text/html",
                    "<title>Error</title>",
                ),
            ] {
                let (mut socket, _) = listener.accept().unwrap();
                let mut request = [0; 4096];
                let count = socket.read(&mut request).unwrap();
                assert!(
                    String::from_utf8_lossy(&request[..count]).starts_with(&format!("GET {path} "))
                );
                write!(socket, "HTTP/1.1 {status} Test\r\n{headers}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let metadata = fetch_metadata_blocking(format!("{origin}/start")).unwrap();
        assert_eq!(metadata.title.as_deref(), Some("Redirected"));
        assert_eq!(metadata.icons[0].url, format!("{origin}/assets/icon.svg"));
        let metadata = fetch_metadata_blocking(format!("{origin}/image")).unwrap();
        assert!(metadata.icons.is_empty() && metadata.title.is_none());
        assert!(fetch_metadata_blocking(format!("{origin}/missing")).is_err());
        server.join().unwrap();
    }
}
