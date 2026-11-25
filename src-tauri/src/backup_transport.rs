use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use reqwest::blocking::Client;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::{Read, Write},
    path::Path,
};

const API: &str = "https://api.github.com";
const MAX_SNAPSHOT: u64 = 90 * 1024 * 1024;
const MAX_DOWNLOAD_SNAPSHOT: u64 = 100 * 1024 * 1024;
const MAX_OBJECT: u64 = 4 * 1024 * 1024 + 16;

fn checked(response: reqwest::blocking::Response) -> Result<reqwest::blocking::Response, String> {
    if response.status().is_success() {
        Ok(response)
    } else {
        Err(format!(
            "GitHub 返回 {}，请检查仓库、权限或网络",
            response.status()
        ))
    }
}

pub fn object_name(id: &str) -> Result<String, String> {
    if id.len() != 64
        || !id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err("备份附件路径无效".into());
    }
    Ok(format!("objects/{}/{id}.fobj", &id[..2]))
}

pub fn object_ids(bytes: &[u8]) -> Result<Vec<String>, String> {
    let header: Value = serde_json::from_slice(bytes).map_err(|e| format!("备份文件损坏：{e}"))?;
    match header["fvault"].as_u64() {
        Some(1) => Ok(Vec::new()),
        Some(2) => {
            let mut ids = Vec::new();
            for value in header["objects"].as_array().ok_or("新版备份缺少附件清单")? {
                let id = value.as_str().ok_or("附件索引不是字符串")?;
                object_name(id)?;
                ids.push(id.to_string());
            }
            ids.sort();
            ids.dedup();
            Ok(ids)
        }
        _ => Err("不支持的备份版本".into()),
    }
}

fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn put(
    cli: &Client,
    token: &str,
    repo: &str,
    name: &str,
    bytes: &[u8],
    api: &str,
) -> Result<(), String> {
    checked(cli.put(format!("{api}/repos/{repo}/contents/{name}"))
        .bearer_auth(token).json(&json!({"message": format!("FallVault backup {name}"), "content": B64.encode(bytes)}))
        .send().map_err(|e| format!("上传失败：{e}"))?)?;
    Ok(())
}

pub fn upload(
    cli: &Client,
    token: &str,
    repo: &str,
    source: &Path,
    name: &str,
) -> Result<usize, String> {
    upload_at(cli, token, repo, source, name, API)
}

fn upload_at(
    cli: &Client,
    token: &str,
    repo: &str,
    source: &Path,
    name: &str,
    api: &str,
) -> Result<usize, String> {
    if fs::metadata(source).map_err(|e| e.to_string())?.len() > MAX_SNAPSHOT {
        return Err("账号快照超过 90 MiB，未上传，请减少内嵌数据".into());
    }
    let bytes = fs::read(source).map_err(|e| e.to_string())?;
    let ids = object_ids(&bytes)?;
    let root = source.parent().ok_or("备份目录无效")?;
    // Preflight every local object before making any remote change.
    for id in &ids {
        let path = root.join(object_name(id)?);
        if fs::metadata(&path)
            .map_err(|e| format!("备份缺少附件 {id}：{e}"))?
            .len()
            > MAX_OBJECT
        {
            return Err("附件分块超过大小限制".into());
        }
        if hash(&fs::read(path).map_err(|e| e.to_string())?) != *id {
            return Err(format!("附件分块损坏：{id}"));
        }
    }
    let mut uploaded = 0;
    for id in &ids {
        let path = object_name(id)?;
        let resp = cli
            .get(format!("{api}/repos/{repo}/contents/{path}"))
            .bearer_auth(token)
            .send()
            .map_err(|e| e.to_string())?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            put(
                cli,
                token,
                repo,
                &path,
                &fs::read(root.join(&path)).map_err(|e| e.to_string())?,
                api,
            )?;
            uploaded += 1;
        } else {
            let metadata: Value = checked(resp)?.json().map_err(|e| e.to_string())?;
            if metadata["size"].as_u64()
                != Some(
                    fs::metadata(root.join(&path))
                        .map_err(|e| e.to_string())?
                        .len(),
                )
            {
                return Err(format!("远端附件大小不一致：{id}，未提交账号快照"));
            }
        }
    }
    // Publish the snapshot LAST: it is the commit marker for a complete backup.
    put(cli, token, repo, name, &bytes, api)?;
    Ok(uploaded)
}

fn raw(
    cli: &Client,
    token: &str,
    repo: &str,
    name: &str,
    revision: &str,
    api: &str,
) -> Result<reqwest::blocking::Response, String> {
    checked(
        cli.get(format!("{api}/repos/{repo}/contents/{name}"))
            .query(&[("ref", revision)])
            .header("Accept", "application/vnd.github.raw+json")
            .bearer_auth(token)
            .send()
            .map_err(|e| format!("下载失败：{e}"))?,
    )
}

fn download_object(
    cli: &Client,
    token: &str,
    repo: &str,
    id: &str,
    revision: &str,
    root: &Path,
    api: &str,
) -> Result<(), String> {
    let name = object_name(id)?;
    let path = root.join(&name);
    if path.exists()
        && fs::metadata(&path).map_err(|e| e.to_string())?.len() <= MAX_OBJECT
        && hash(&fs::read(&path).map_err(|e| e.to_string())?) == id
    {
        return Ok(());
    }
    fs::create_dir_all(path.parent().ok_or("附件目录无效")?).map_err(|e| e.to_string())?;
    let temporary = path.with_extension("part");
    let result = (|| {
        let response = raw(cli, token, repo, &name, revision, api)?;
        let mut limited = response.take(MAX_OBJECT + 1);
        let mut file = fs::File::create(&temporary).map_err(|e| e.to_string())?;
        let mut digest = Sha256::new();
        let mut count = 0;
        let mut buffer = [0u8; 64 * 1024];
        loop {
            let read = limited.read(&mut buffer).map_err(|e| e.to_string())?;
            if read == 0 {
                break;
            }
            count += read as u64;
            if count > MAX_OBJECT {
                return Err("远端附件分块超过限制".to_string());
            }
            digest.update(&buffer[..read]);
            file.write_all(&buffer[..read]).map_err(|e| e.to_string())?;
        }
        if format!("{:x}", digest.finalize()) != id {
            return Err(format!("下载附件校验失败：{id}"));
        }
        file.sync_all().map_err(|e| e.to_string())?;
        drop(file);
        if path.exists() {
            fs::remove_file(&path).map_err(|e| e.to_string())?;
        }
        fs::rename(&temporary, &path).map_err(|e| e.to_string())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

pub fn download(cli: &Client, token: &str, repo: &str, directory: &Path) -> Result<Value, String> {
    download_at(cli, token, repo, directory, API)
}

fn download_at(
    cli: &Client,
    token: &str,
    repo: &str,
    directory: &Path,
    api: &str,
) -> Result<Value, String> {
    // Pin one commit so retention/another computer cannot change the files
    // halfway through a download.
    let head: Value = checked(
        cli.get(format!("{api}/repos/{repo}/commits/HEAD"))
            .bearer_auth(token)
            .send()
            .map_err(|e| e.to_string())?,
    )?
    .json()
    .map_err(|e| e.to_string())?;
    let revision = head["sha"].as_str().ok_or("无法确定备份版本")?;
    let listing: Vec<Value> = checked(
        cli.get(format!("{api}/repos/{repo}/contents/"))
            .query(&[("ref", revision)])
            .bearer_auth(token)
            .send()
            .map_err(|e| e.to_string())?,
    )?
    .json()
    .map_err(|e| e.to_string())?;
    fs::create_dir_all(directory).map_err(|e| e.to_string())?;
    let mut names = Vec::new();
    let mut seen = HashSet::new();
    for item in listing {
        let name = item["name"].as_str().unwrap_or("");
        if !name.starts_with("fallvault-backup-") || !name.ends_with(".fvault") {
            continue;
        }
        if name.contains(['/', '\\']) || name.contains("..") {
            return Err("远端备份文件名无效".into());
        }
        let mut bytes = Vec::new();
        raw(cli, token, repo, name, revision, api)?
            .take(MAX_DOWNLOAD_SNAPSHOT + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        if bytes.len() as u64 > MAX_DOWNLOAD_SNAPSHOT {
            return Err("远端账号快照超过 100 MiB".into());
        }
        for id in object_ids(&bytes)? {
            if seen.insert(id.clone()) {
                download_object(cli, token, repo, &id, revision, directory, api)?;
            }
        }
        let safe_name = name.replace(':', "-");
        let path = directory.join(&safe_name);
        // Never overwrite a different local backup selected by the user.
        if path.exists() {
            if fs::read(&path).map_err(|e| e.to_string())? != bytes {
                return Err(format!("已有同名不同内容的备份：{safe_name}，请选择空目录"));
            }
        } else {
            let temporary = path.with_extension("fvault.part");
            fs::write(&temporary, &bytes).map_err(|e| e.to_string())?;
            fs::rename(temporary, path).map_err(|e| e.to_string())?;
        }
        names.push(safe_name);
    }
    if names.is_empty() {
        return Err("仓库里没有 FallVault 备份".into());
    }
    Ok(json!({ "files": names, "objects": seen.len() }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        net::TcpListener,
        thread,
        time::{Duration, SystemTime, UNIX_EPOCH},
    };

    // A local HTTP fixture exercises the exact production request/download
    // implementation without credentials or writes to a real GitHub repository.
    fn server(replies: Vec<(String, u16, Vec<u8>, bool)>) -> (String, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let handle = thread::spawn(move || {
            for (expected, status, body, raw) in replies {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(10)))
                    .unwrap();
                let mut request = Vec::new();
                let mut byte = [0u8; 1];
                while !request.ends_with(b"\r\n\r\n") {
                    socket.read_exact(&mut byte).unwrap();
                    request.push(byte[0]);
                }
                let headers = String::from_utf8(request).unwrap().to_lowercase();
                assert!(
                    headers.starts_with(&expected.to_lowercase()),
                    "unexpected request: {headers}"
                );
                if raw {
                    assert!(headers.contains("application/vnd.github.raw+json"));
                }
                let length = headers
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length: "))
                    .map(|n| n.parse::<usize>().unwrap())
                    .unwrap_or(0);
                let mut request_body = vec![0; length];
                socket.read_exact(&mut request_body).unwrap();
                if length > 0 {
                    let j: Value = serde_json::from_slice(&request_body).unwrap();
                    assert!(!B64
                        .decode(j["content"].as_str().unwrap())
                        .unwrap()
                        .is_empty());
                }
                write!(socket, "HTTP/1.1 {status} OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n", body.len()).unwrap();
                socket.write_all(&body).unwrap();
            }
        });
        (address, handle)
    }

    #[test]
    fn raw_large_download_and_deduplicated_upload_round_trip() {
        let root = std::env::temp_dir().join(format!(
            "fallvault-http-test-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
        let content = vec![17u8; 2 * 1024 * 1024];
        let id = hash(&content);
        let object = object_name(&id).unwrap();
        let name = "fallvault-backup-test.fvault";
        // A snapshot itself over 1 MB also has to use raw media.
        let snapshot = serde_json::to_vec(
            &json!({"fvault":2,"objects":[id],"padding":"x".repeat(1024 * 1024 + 1)}),
        )
        .unwrap();
        let (url, handle) = server(vec![
            (
                "GET /repos/owner/repo/commits/HEAD ".into(),
                200,
                br#"{"sha":"pinned-commit"}"#.to_vec(),
                false,
            ),
            (
                "GET /repos/owner/repo/contents/?ref=pinned-commit ".into(),
                200,
                serde_json::to_vec(&json!([{"name": name}])).unwrap(),
                false,
            ),
            (
                format!("GET /repos/owner/repo/contents/{name}?ref=pinned-commit "),
                200,
                snapshot.clone(),
                true,
            ),
            (
                format!("GET /repos/owner/repo/contents/{object}?ref=pinned-commit "),
                200,
                content.clone(),
                true,
            ),
        ]);
        let cli = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap();
        let result = download_at(&cli, "fixture-token", "owner/repo", &root, &url).unwrap();
        handle.join().unwrap();
        assert_eq!(result["objects"], 1);
        assert_eq!(fs::read(root.join(name)).unwrap(), snapshot);
        assert_eq!(fs::read(root.join(&object)).unwrap(), content);

        let (url, handle) = server(vec![
            (
                format!("GET /repos/owner/repo/contents/{object} "),
                404,
                b"{}".to_vec(),
                false,
            ),
            (
                format!("PUT /repos/owner/repo/contents/{object} "),
                201,
                b"{}".to_vec(),
                false,
            ),
            (
                format!("PUT /repos/owner/repo/contents/{name} "),
                201,
                b"{}".to_vec(),
                false,
            ),
            (
                format!("GET /repos/owner/repo/contents/{object} "),
                200,
                serde_json::to_vec(&json!({"size":content.len()})).unwrap(),
                false,
            ),
            (
                format!("PUT /repos/owner/repo/contents/{name} "),
                201,
                b"{}".to_vec(),
                false,
            ),
        ]);
        assert_eq!(
            upload_at(
                &cli,
                "fixture-token",
                "owner/repo",
                &root.join(name),
                name,
                &url
            )
            .unwrap(),
            1
        );
        assert_eq!(
            upload_at(
                &cli,
                "fixture-token",
                "owner/repo",
                &root.join(name),
                name,
                &url
            )
            .unwrap(),
            0
        );
        handle.join().unwrap();
        assert!(root.starts_with(std::env::temp_dir()));
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn validates_object_paths_and_snapshot_versions() {
        assert!(object_name("../../secret").is_err());
        assert!(object_name(&"A".repeat(64)).is_err());
        assert_eq!(
            object_name(&"a".repeat(64)).unwrap(),
            format!("objects/aa/{}.fobj", "a".repeat(64))
        );
        assert!(object_ids(br#"{"fvault":2}"#).is_err());
        assert!(object_ids(br#"{"fvault":3}"#).is_err());
        assert!(object_ids(br#"{"fvault":1}"#).unwrap().is_empty());
    }
}
