use std::io::Cursor;

use image::{
    codecs::png::{CompressionType, FilterType, PngEncoder},
    ImageEncoder, ImageReader, Limits, Rgba, RgbaImage,
};

pub const SIZE: u32 = 128;

// Keep one ICO frame, preferring an exact 128px source over resampling another size.
fn ico_frame(bytes: &[u8]) -> Option<Vec<u8>> {
    if !bytes.starts_with(&[0, 0, 1, 0]) {
        return None;
    }
    let count = u16::from_le_bytes(bytes.get(4..6)?.try_into().ok()?) as usize;
    let mut best = None;
    for i in 0..count {
        let entry = bytes.get(6 + i * 16..22 + i * 16)?;
        let size = |v: u8| if v == 0 { 256u32 } else { v as u32 };
        let (w, h) = (size(entry[0]), size(entry[1]));
        let distance = w.abs_diff(SIZE) + h.abs_diff(SIZE);
        let score = (u32::from(w < SIZE || h < SIZE), distance);
        if best.as_ref().is_none_or(|(old, _)| score < *old) {
            best = Some((score, entry));
        }
    }
    let entry = best?.1;
    let length = u32::from_le_bytes(entry[8..12].try_into().ok()?) as usize;
    let offset = u32::from_le_bytes(entry[12..16].try_into().ok()?) as usize;
    let content = bytes.get(offset..offset.checked_add(length)?)?;
    let mut result = vec![0, 0, 1, 0, 1, 0];
    result.extend_from_slice(entry);
    result[18..22].copy_from_slice(&22u32.to_le_bytes());
    result.extend_from_slice(content);
    Some(result)
}

pub fn normalize(bytes: &[u8]) -> Result<RgbaImage, String> {
    let frame = ico_frame(bytes);
    let mut reader = ImageReader::new(Cursor::new(frame.as_deref().unwrap_or(bytes)))
        .with_guessed_format()
        .map_err(|e| e.to_string())?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(4096);
    limits.max_image_height = Some(4096);
    limits.max_alloc = Some(64 * 1024 * 1024);
    reader.limits(limits);
    let mut source = reader
        .decode()
        .map_err(|e| format!("图标解码失败: {e}"))?
        .to_rgba8();
    if source.width() == 0 || source.height() == 0 {
        return Err("图标尺寸无效".into());
    }
    let scale = (SIZE as f64 / source.width() as f64).min(SIZE as f64 / source.height() as f64);
    let w = (source.width() as f64 * scale)
        .round()
        .clamp(1.0, SIZE as f64) as u32;
    let h = (source.height() as f64 * scale)
        .round()
        .clamp(1.0, SIZE as f64) as u32;
    let mut resized = if source.dimensions() == (w, h) {
        source
    } else {
        // Resize premultiplied colors so transparent RGB cannot produce colored fringes.
        for pixel in source.pixels_mut() {
            for c in 0..3 {
                pixel[c] = ((pixel[c] as u32 * pixel[3] as u32 + 127) / 255) as u8;
            }
        }
        let mut image =
            image::imageops::resize(&source, w, h, image::imageops::FilterType::Lanczos3);
        for pixel in image.pixels_mut() {
            for c in 0..3 {
                pixel[c] = if pixel[3] == 0 {
                    0
                } else {
                    ((pixel[c] as u32 * 255 + pixel[3] as u32 / 2) / pixel[3] as u32).min(255) as u8
                };
            }
        }
        image
    };
    for pixel in resized.pixels_mut() {
        if pixel[3] == 0 {
            *pixel = Rgba([0, 0, 0, 0]);
        }
    }
    let mut canvas = RgbaImage::new(SIZE, SIZE);
    image::imageops::replace(
        &mut canvas,
        &resized,
        ((SIZE - w) / 2) as i64,
        ((SIZE - h) / 2) as i64,
    );
    Ok(canvas)
}

pub fn encode(image: &RgbaImage) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    PngEncoder::new_with_quality(&mut bytes, CompressionType::Best, FilterType::Adaptive)
        .write_image(image.as_raw(), SIZE, SIZE, image::ExtendedColorType::Rgba8)
        .map_err(|e| e.to_string())?;
    Ok(bytes)
}

// Already-sized PNGs can keep indexed color and tRNS transparency losslessly.
// Expanding a 28-color palette to RGBA needlessly increases the saved file size.
pub fn sized_png(bytes: &[u8]) -> bool {
    bytes.len() >= 33
        && bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        && &bytes[12..16] == b"IHDR"
        && u32::from_be_bytes(bytes[16..20].try_into().unwrap()) == SIZE
        && u32::from_be_bytes(bytes[20..24].try_into().unwrap()) == SIZE
}

pub fn prepare(bytes: &[u8]) -> Result<(RgbaImage, Vec<u8>), String> {
    let image = normalize(bytes)?;
    let encoded = encode(&image)?;
    let saved = if sized_png(bytes) && bytes.len() < encoded.len() {
        bytes.to_vec()
    } else {
        encoded
    };
    Ok((image, saved))
}

fn visible(pixel: &Rgba<u8>) -> [f64; 4] {
    let a = pixel[3] as f64;
    [
        pixel[0] as f64 * a / 255.0,
        pixel[1] as f64 * a / 255.0,
        pixel[2] as f64 * a / 255.0,
        a,
    ]
}

fn difference(a: &Rgba<u8>, b: &Rgba<u8>) -> f64 {
    let a = visible(a);
    let b = visible(b);
    let mut error = (a[3] - b[3]).abs();
    for c in 0..3 {
        error = error.max((a[c] - b[c]).abs());
        error = error.max(((a[c] - a[3]) - (b[c] - b[3])).abs());
    }
    error
}

pub fn signature(image: &RgbaImage) -> [u8; 256] {
    let mut out = [0u8; 256];
    for by in 0..8 {
        for bx in 0..8 {
            let mut sums = [0.0; 4];
            for y in 0..16 {
                for x in 0..16 {
                    for (c, value) in visible(image.get_pixel(bx * 16 + x, by * 16 + y))
                        .iter()
                        .enumerate()
                    {
                        sums[c] += value;
                    }
                }
            }
            for c in 0..4 {
                out[((by * 8 + bx) * 4) as usize + c] = (sums[c] / 256.0).round() as u8;
            }
        }
    }
    out
}

pub fn candidate(a: &[u8; 256], b: &[u8; 256]) -> bool {
    a.iter()
        .zip(b)
        .map(|(x, y)| x.abs_diff(*y) as u32)
        .sum::<u32>()
        <= 256 * 4
}

fn flat(image: &RgbaImage, x: u32, y: u32) -> bool {
    let center = image.get_pixel(x, y);
    for yy in y.saturating_sub(1)..=(y + 1).min(SIZE - 1) {
        for xx in x.saturating_sub(1)..=(x + 1).min(SIZE - 1) {
            if difference(center, image.get_pixel(xx, yy)) > 8.0 {
                return false;
            }
        }
    }
    true
}

pub fn similar(a: &RgbaImage, b: &RgbaImage) -> bool {
    if a.dimensions() != (SIZE, SIZE) || b.dimensions() != (SIZE, SIZE) {
        return false;
    }
    if a == b {
        return true;
    }
    // Compare premultiplied colors on black AND white, including alpha. Do not use
    // a grayscale hash alone: it can merge recolors, badges and transparent variants.
    let mut sum = 0.0;
    for by in 0..16 {
        for bx in 0..16 {
            let mut block = 0.0;
            for dy in 0..8 {
                for dx in 0..8 {
                    let (x, y) = (bx * 8 + dx, by * 8 + dy);
                    let error = difference(a.get_pixel(x, y), b.get_pixel(x, y));
                    if error > 55.0 || (error > 12.0 && (flat(a, x, y) || flat(b, x, y))) {
                        return false;
                    }
                    block += error;
                }
            }
            // A small added badge must not disappear into a whole-image average.
            if block / 64.0 > 9.0 {
                return false;
            }
            sum += block;
        }
    }
    sum / (SIZE * SIZE) as f64 <= 3.2
}

#[cfg(test)]
mod tests {
    use super::*;
    pub const HORSE: &[u8] = include_bytes!("../tests/fixtures/icons/navicat-horse.png");
    pub const GOOGLE: &[u8] = include_bytes!("../tests/fixtures/icons/navicat-google.png");
    pub const DUCK: &[u8] = include_bytes!("../tests/fixtures/icons/navicat-duck.ico");
    #[test]
    fn navicat_three_providers_are_visually_equivalent() {
        let images: Vec<_> = [HORSE, GOOGLE, DUCK]
            .iter()
            .map(|bytes| normalize(bytes).unwrap())
            .collect();
        for a in &images {
            for b in &images {
                assert!(candidate(&signature(a), &signature(b)));
                assert!(
                    similar(a, b),
                    "Navicat provider variants should reuse an asset"
                );
            }
        }
    }
    #[test]
    fn preserve_color_alpha_and_small_badges() {
        let original = normalize(HORSE).unwrap();
        let mut recolor = original.clone();
        for pixel in recolor.pixels_mut() {
            if pixel[3] > 0 {
                pixel.0.swap(0, 2);
            }
        }
        assert!(!similar(&original, &recolor));
        let mut slight_recolor = original.clone();
        for pixel in slight_recolor.pixels_mut() {
            pixel[0] = pixel[0].saturating_sub(10);
        }
        assert!(!similar(&original, &slight_recolor));
        let mut alpha = original.clone();
        for pixel in alpha.pixels_mut() {
            pixel[3] /= 2;
        }
        assert!(!similar(&original, &alpha));
        for (x, y, size) in [(118, 118, 6), (118, 118, 1), (58, 8, 4)] {
            let mut badge = original.clone();
            for yy in y..y + size {
                for xx in x..x + size {
                    badge.put_pixel(xx, yy, Rgba([255, 0, 0, 255]));
                }
            }
            assert!(
                !similar(&original, &badge),
                "badge {size}px must be retained"
            );
        }
        let mut dark = original.clone();
        for pixel in dark.pixels_mut() {
            if pixel[3] == 0 {
                *pixel = Rgba([0, 0, 0, 255]);
            }
        }
        assert!(!similar(&original, &dark));
    }
    #[test]
    fn normalizes_aspect_ratio_transparent_rgb_and_bounded_dimensions() {
        let mut source = RgbaImage::from_pixel(64, 32, Rgba([255, 0, 0, 255]));
        source.put_pixel(0, 0, Rgba([20, 30, 40, 0]));
        let mut bytes = Cursor::new(Vec::new());
        source
            .write_to(&mut bytes, image::ImageFormat::Png)
            .unwrap();
        let result = normalize(bytes.get_ref()).unwrap();
        assert_eq!(result.dimensions(), (128, 128));
        assert_eq!(result.get_pixel(64, 0), &Rgba([0, 0, 0, 0]));
        assert_eq!(result.get_pixel(64, 64), &Rgba([255, 0, 0, 255]));
        assert!(result
            .pixels()
            .filter(|p| p[3] == 0)
            .all(|p| p.0 == [0, 0, 0, 0]));
        let bytes = encode(&result).unwrap();
        assert_eq!(normalize(&bytes).unwrap(), result);
        assert!(normalize(b"bad image").is_err());
    }
}
