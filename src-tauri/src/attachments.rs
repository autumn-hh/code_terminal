use std::{fs, io::Write, path::Path};
use uuid::Uuid;

pub const MAX_ATTACHMENT_BYTES: usize = 25 * 1024 * 1024;

// Keep a readable name, but never accept a destination path or shell syntax.
fn safe_name(name: &str) -> String {
    let name: String = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let name = name.trim_matches('.');
    let (stem, extension) = name
        .rsplit_once('.')
        .filter(|(_, ext)| ext.len() <= 12 && ext.chars().all(char::is_alphanumeric))
        .map(|(stem, ext)| (stem, format!(".{ext}")))
        .unwrap_or((name, String::new()));
    let stem: String = stem.chars().take(60).collect();
    format!(
        "file-{}{}",
        if stem.is_empty() { "attachment" } else { &stem },
        extension
    )
}

pub fn save_attachment(root: &Path, name: &str, bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > MAX_ATTACHMENT_BYTES {
        return Err("单个文件不能超过 25 MB".into());
    }
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let metadata = fs::symlink_metadata(root).map_err(|e| e.to_string())?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err("附件保存目录不可用".into());
    }
    let root = fs::canonicalize(root).map_err(|e| e.to_string())?;
    let dir = root.join(Uuid::new_v4().to_string());
    let builder = fs::DirBuilder::new();
    #[cfg(unix)]
    let mut builder = builder;
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(safe_name(name));
    let result = (|| {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(&path)?.write_all(bytes)
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(&path);
        let _ = fs::remove_dir(&dir);
        return Err(error.to_string());
    }
    let value = path.to_string_lossy();
    Ok(if let Some(unc) = value.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{}", unc)
    } else {
        value.strip_prefix(r"\\?\").unwrap_or(&value).to_string()
    })
}

pub fn chat_image(cwd: &Path, uploads: &Path, path: &str) -> Result<String, String> {
    let invalid = "图片不可用或不在当前项目和上传目录内";
    let file = local_image_path(cwd, path).map_err(|_| invalid)?;
    if ![cwd, uploads].iter().any(|dir| dir.canonicalize().is_ok_and(|root| file.starts_with(root))) {
        return Err(invalid.into());
    }
    read_image(&file)
}

pub(super) fn local_image_path(cwd: &Path, path: &str) -> Result<std::path::PathBuf, String> {
    let path = cwd.join(path);
    #[cfg(windows)]
    if path.to_string_lossy().replace('/', "\\").starts_with("\\\\") {
        return Err("不支持网络共享或设备路径".into());
    }
    let file = path.canonicalize().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => "图片不存在",
        std::io::ErrorKind::PermissionDenied => "没有图片读取权限",
        _ => "无法解析图片路径",
    })?;
    #[cfg(windows)]
    if !matches!(file.components().next(), Some(std::path::Component::Prefix(p))
        if matches!(p.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_))) {
        return Err("不支持网络共享或设备路径".into());
    }
    Ok(file)
}

pub(super) fn read_image(file: &Path) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::io::Read;
    let invalid = "无法读取图片，请检查文件权限";
    if !file.is_file() { return Err("图片路径不是普通文件".into()); }
    let mut bytes = Vec::new();
    fs::File::open(file).map_err(|_| invalid)?.take(MAX_ATTACHMENT_BYTES as u64 + 1)
        .read_to_end(&mut bytes).map_err(|_| invalid)?;
    if bytes.len() > MAX_ATTACHMENT_BYTES { return Err("图片超过 25 MB".into()); }
    let mime = match bytes.as_slice() {
        [137, 80, 78, 71, 13, 10, 26, 10, ..] => "png",
        [255, 216, 255, ..] => "jpeg",
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => "gif",
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "webp",
        _ => return Err("不支持的图片格式".into()),
    };
    Ok(format!("data:image/{mime};base64,{}", STANDARD.encode(bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_checks_roots_and_image_signature() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let uploads = root.join("uploads");
        let project = root.join("project");
        fs::create_dir_all(&project).unwrap();
        let image = save_attachment(&uploads, "a.png", &[137,80,78,71,13,10,26,10]).unwrap();
        assert!(chat_image(&project, &uploads, &image).unwrap().starts_with("data:image/png;base64,"));
        fs::write(project.join("fake.png"), "text").unwrap();
        assert!(chat_image(&project, &uploads, "fake.png").is_err());
        fs::copy(image, root.join("outside.png")).unwrap();
        assert!(chat_image(&project, &uploads, "../outside.png").is_err());
        let outside = local_image_path(&project, "../outside.png").unwrap();
        assert!(read_image(&outside).unwrap().starts_with("data:image/png;base64,"));
        assert_eq!(read_image(&project.join("fake.png")).unwrap_err(), "不支持的图片格式");
        assert_eq!(local_image_path(&project, "missing.png").unwrap_err(), "图片不存在");
        fs::File::create(&outside).unwrap().set_len(MAX_ATTACHMENT_BYTES as u64 + 1).unwrap();
        assert_eq!(read_image(&outside).unwrap_err(), "图片超过 25 MB");
        #[cfg(windows)]
        for path in [r"\\host\share\a.png", "//host/share/a.png", r"\\.\pipe\a"] {
            assert_eq!(local_image_path(&project, path).unwrap_err(), "不支持网络共享或设备路径");
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn names_cannot_escape_or_inject_terminal_syntax() {
        for name in [
            "../../secret",
            "C:\\secret\\file.png",
            "$(touch bad)`bad`\n.txt",
            "CON",
            "...",
        ] {
            let safe = safe_name(name);
            assert!(safe.starts_with("file-"));
            assert!(safe
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, '.' | '-' | '_')));
            assert_eq!(Path::new(&safe).components().count(), 1);
        }
        assert_eq!(safe_name("中文截图.png"), "file-中文截图.png");
        assert!(safe_name(&("长".repeat(150) + ".png")).ends_with(".png"));
    }

    #[test]
    fn saves_bytes_in_unique_private_directories_without_overwriting() {
        let root = std::env::temp_dir().join(format!("attachment-test-{}", Uuid::new_v4()));
        let first = save_attachment(&root, "same.txt", b"first").unwrap();
        let second = save_attachment(&root, "same.txt", b"second").unwrap();
        assert_ne!(first, second);
        assert_eq!(fs::read(&first).unwrap(), b"first");
        assert_eq!(fs::read(&second).unwrap(), b"second");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&first).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        assert!(save_attachment(&root, "big", &vec![0; MAX_ATTACHMENT_BYTES + 1]).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
