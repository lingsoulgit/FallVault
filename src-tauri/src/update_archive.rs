//! Metadata and the exact files it describes are covered by the archive signature.
use super::*;
use regex::Regex;
use std::collections::BTreeMap;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Manifest {
    component: Component,
    version: String,
    commit: String,
    pub minimum_peer: String,
    pub files: BTreeMap<String, String>,
}

pub(super) fn valid_commit(id: &str) -> bool {
    id.len() == 40
        && id.bytes().any(|b| b != b'0')
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

impl Manifest {
    pub(super) fn check_release(&self, commit: &str, minimum: &str) -> Result<()> {
        if !valid_commit(&self.commit) || self.commit != commit || self.minimum_peer != minimum {
            return Err("release_mismatch");
        }
        Ok(())
    }
}

pub(super) fn browser_floor() -> Result<String> {
    let policy: serde_json::Value =
        serde_json::from_str(include_str!("../../shared/release.json")).map_err(|_| INVALID)?;
    policy["desktop"]["minimumPeer"]
        .as_str()
        .and_then(stable)
        .map(|v| v.to_string())
        .ok_or(INVALID)
}

pub(super) fn hash(path: &Path) -> Result<String> {
    let mut file = fs::File::open(path).map_err(|_| WRITE)?;
    let mut digest = Sha256::new();
    std::io::copy(&mut file, &mut digest).map_err(|_| WRITE)?;
    Ok(format!("{:x}", digest.finalize()))
}

pub(super) fn manifest(
    zip: &mut zip::ZipArchive<Cursor<&[u8]>>,
    kind: Component,
    version: &str,
) -> Result<Manifest> {
    let m: Manifest = {
        let entry = zip.by_name("release.json").map_err(|_| INVALID)?;
        if entry.size() > 32768 {
            return Err(INVALID);
        }
        serde_json::from_reader(entry.take(32769)).map_err(|_| INVALID)?
    };
    if m.component != kind
        || m.version != version
        || stable(&m.minimum_peer).is_none()
        // Only the offline test binary can unpack signed local fixtures.
        || !(valid_commit(&m.commit) || (cfg!(test) && m.commit=="local"))
        || m.files.len() + 1 != zip.len()
        || m.files.keys().any(|s| !allowed(kind, s))
    {
        return Err(INVALID);
    }
    Ok(m)
}

pub(super) fn compatible(
    root: &Path,
    kind: Component,
    version: &str,
    minimum: &str,
) -> std::result::Result<(), String> {
    let peer = match kind {
        Component::Browser => Component::Desktop,
        Component::Desktop => Component::Browser,
    };
    if let Some(found) = current(root, peer)? {
        if stable(&found).ok_or(INVALID)? < stable(minimum).ok_or(INVALID)? {
            return Err(format!("requires:{minimum}"));
        }
    }
    if kind == Component::Browser {
        let required = browser_floor()?;
        if stable(version).ok_or(INVALID)? < stable(&required).ok_or(INVALID)? {
            return Err("incompatible".into());
        }
    }
    Ok(())
}

// The current popup is an HTML module entry with one deferred popup chunk.
// Check references too: an incomplete build can still have a valid signature.
pub(super) fn browser_files(dir: &Path) -> Result<()> {
    let read = |path: &str| fs::read_to_string(dir.join(path)).map_err(|_| INVALID);
    let json: serde_json::Value =
        serde_json::from_str(&read("manifest.json")?).map_err(|_| INVALID)?;
    if json["action"]["default_popup"] != "index.html"
        || json["icons"]["32"] != "32x32.png"
        || json["icons"]["128"] != "128x128.png"
    {
        return Err(INVALID);
    }
    let html = read("index.html")?;
    let attrs = Regex::new(r#"(?i)\b(?:href|src)\s*=\s*["']([^"']+)["']"#).unwrap();
    let mut scripts = Vec::new();
    let mut style = false;
    let mut popup = false;
    let imports = Regex::new(r#"(?:\bimport\s*(?:\(\s*)?|\bfrom\s*)["']([^"']+\.js)["']"#).unwrap();
    for capture in attrs.captures_iter(&html) {
        let name = capture[1].strip_prefix("./").unwrap_or(&capture[1]);
        if !allowed(Component::Browser, name) || !dir.join(name).is_file() {
            return Err(INVALID);
        }
        if name.ends_with(".css") {
            let css = read(name)?;
            if css.trim().is_empty() {
                return Err(INVALID);
            }
            let urls = Regex::new(r#"(?i)url\(\s*['"]?([^'"\s)]+)"#).unwrap();
            for item in urls.captures_iter(&css) {
                let url = &item[1];
                if url.starts_with("data:") || url.starts_with('#') {
                    continue;
                }
                let icon = url.strip_prefix("../").ok_or(INVALID)?;
                if !matches!(icon, "32x32.png" | "128x128.png") || !dir.join(icon).is_file() {
                    return Err(INVALID);
                }
            }
            style = true;
        }
        if name.ends_with(".js") {
            scripts.push(name.to_owned());
        }
    }
    let mut visited = std::collections::HashSet::new();
    while let Some(name) = scripts.pop() {
        if !visited.insert(name.clone()) {
            continue;
        }
        let content = read(&name)?;
        if content.trim().is_empty() {
            return Err(INVALID);
        }
        for dep in imports.captures_iter(&content) {
            let rel = dep[1].strip_prefix("./").ok_or(INVALID)?;
            let path = format!("assets/{rel}");
            if !allowed(Component::Browser, &path) {
                return Err(INVALID);
            }
            popup |= rel.starts_with("popup-");
            scripts.push(path);
        }
    }
    if visited.is_empty() || !style || !popup {
        return Err(INVALID);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn production_checks_reject_local_and_mismatched_packages() {
        let mut m = Manifest {
            component: Component::Browser,
            version: "0.1.1".into(),
            commit: "local".into(),
            minimum_peer: "1.1.10".into(),
            files: BTreeMap::new(),
        };
        let sha = "a".repeat(40);
        assert_eq!(m.check_release("local", "1.1.10"), Err("release_mismatch"));
        assert!(!valid_commit(&"0".repeat(40)));
        m.commit = sha.clone();
        assert!(m.check_release(&"b".repeat(40), "1.1.10").is_err());
        assert!(m.check_release(&sha, "1.1.9").is_err());
        m.check_release(&sha, "1.1.10").unwrap();
    }
    #[test]
    fn minimum_peer_is_checked_in_both_directions() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert_eq!(
            compatible(root, Component::Browser, "0.1.1", "99.0.0").unwrap_err(),
            "requires:99.0.0"
        );
        assert!(compatible(root, Component::Browser, "0.0.1", DESKTOP).is_err());
        assert!(compatible(root, Component::Desktop, "2.0.0", "99.0.0").is_ok());
        let plugin = root.join(LEGACY);
        fs::create_dir(&plugin).unwrap();
        fs::write(
            plugin.join("manifest.json"),
            include_bytes!("../../browser-extension/public/manifest.json"),
        )
        .unwrap();
        assert_eq!(
            compatible(root, Component::Desktop, "2.0.0", "99.0.0").unwrap_err(),
            "requires:99.0.0"
        );
        assert!(compatible(root, Component::Desktop, "2.0.0", "0.1.0").is_ok());
    }
    #[test]
    fn incomplete_or_broken_popup_is_not_installable() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join("assets")).unwrap();
        fs::write(
            root.join("manifest.json"),
            include_bytes!("../../browser-extension/public/manifest.json"),
        )
        .unwrap();
        fs::write(
            root.join("index.html"),
            r#"<script src="./assets/index-a.js"></script><link href="./assets/index-b.css">"#,
        )
        .unwrap();
        fs::write(root.join("assets/index-a.js"), r#"import("./popup-c.js")"#).unwrap();
        fs::write(root.join("assets/index-b.css"), "body{}").unwrap();
        assert!(browser_files(root).is_err());
        fs::write(root.join("assets/popup-c.js"), "start()").unwrap();
        browser_files(root).unwrap();
        fs::write(
            root.join("assets/popup-c.js"),
            "import('./popup-missing.js')",
        )
        .unwrap();
        assert!(browser_files(root).is_err());
        fs::write(root.join("assets/popup-c.js"), "start()").unwrap();
        fs::remove_file(root.join("assets/index-b.css")).unwrap();
        assert!(browser_files(root).is_err());
    }
}
