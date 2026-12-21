//! Windows image decoding and media metadata. WinRT supplies codecs installed
//! on the system for formats the Rust image decoder does not support.

use std::path::Path;

use image::{DynamicImage, ImageDecoder, ImageReader, Rgb, RgbImage, codecs::jpeg::JpegEncoder};
use windows::Graphics::Imaging::{
    BitmapAlphaMode, BitmapDecoder, BitmapPixelFormat, BitmapTransform, ColorManagementMode,
    ExifOrientationMode,
};
use windows::Media::Editing::{
    BackgroundAudioTrack, MediaClip, MediaComposition, VideoFramePrecision,
};
use windows::Storage::{FileAccessMode, StorageFile, Streams::DataReader};
use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize};
use windows::core::HSTRING;

use crate::probe::{PREVIEW_MAX, Probe, thumb_side};

pub struct Apartment;
impl Apartment {
    pub fn enter() -> Option<Self> {
        // SAFETY: each successful initialization is balanced on this thread.
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }
            .ok()
            .map(|_| Self)
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { RoUninitialize() };
    }
}

fn file(path: &Path) -> Option<StorageFile> {
    let path = std::path::absolute(path).ok()?;
    StorageFile::GetFileFromPathAsync(&HSTRING::from(path.to_string_lossy().as_ref()))
        .ok()?
        .join()
        .ok()
}

fn system_image(path: &Path) -> Option<DynamicImage> {
    let _apartment = Apartment::enter()?;
    let stream = file(path)?
        .OpenAsync(FileAccessMode::Read)
        .ok()?
        .join()
        .ok()?;
    let decoder = BitmapDecoder::CreateAsync(&stream).ok()?.join().ok()?;
    let (w, h) = (
        decoder.OrientedPixelWidth().ok()?,
        decoder.OrientedPixelHeight().ok()?,
    );
    if u64::from(w) * u64::from(h) > 100_000_000 {
        return None;
    }
    let pixels = decoder
        .GetPixelDataTransformedAsync(
            BitmapPixelFormat::Rgba8,
            BitmapAlphaMode::Straight,
            &BitmapTransform::new().ok()?,
            ExifOrientationMode::RespectExifOrientation,
            ColorManagementMode::ColorManageToSRgb,
        )
        .ok()?
        .join()
        .ok()?
        .DetachPixelData()
        .ok()?;
    image::RgbaImage::from_raw(w, h, pixels.to_vec()).map(DynamicImage::ImageRgba8)
}

pub fn load_image(path: &Path) -> Option<DynamicImage> {
    let decoded = || -> Option<DynamicImage> {
        let mut decoder = ImageReader::open(path)
            .ok()?
            .with_guessed_format()
            .ok()?
            .into_decoder()
            .ok()?;
        let orientation = decoder.orientation().ok()?;
        let mut image = DynamicImage::from_decoder(decoder).ok()?;
        image.apply_orientation(orientation);
        Some(image)
    };
    decoded().or_else(|| system_image(path))
}

pub fn jpeg(image: &DynamicImage) -> Option<Vec<u8>> {
    let rgba = image.to_rgba8();
    let (w, h) = rgba.dimensions();
    let rgb = RgbImage::from_fn(w, h, |x, y| {
        let p = rgba.get_pixel(x, y).0;
        let blend = |c: u8| {
            ((u32::from(c) * u32::from(p[3]) + 255 * (255 - u32::from(p[3])) + 127) / 255) as u8
        };
        Rgb([blend(p[0]), blend(p[1]), blend(p[2])])
    });
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, 80)
        .encode(rgb.as_raw(), w, h, image::ExtendedColorType::Rgb8)
        .ok()?;
    Some(out)
}

pub fn image(path: &Path) -> Probe {
    let Some(image) = load_image(path) else {
        return Probe::default();
    };
    let (w, h) = (image.width(), image.height());
    let side = thumb_side(w, h);
    let preview = if w.max(h) > side {
        image.thumbnail(side, side)
    } else {
        image
    };
    Probe {
        width: Some(w),
        height: Some(h),
        preview: jpeg(&preview),
        ..Default::default()
    }
}

pub fn video(path: &Path) -> Probe {
    fn read(path: &Path) -> Option<Probe> {
        let _apartment = Apartment::enter()?;
        let clip = MediaClip::CreateFromFileAsync(&file(path)?)
            .ok()?
            .join()
            .ok()?;
        let duration_ms = u64::try_from(clip.OriginalDuration().ok()?.Duration / 10_000)
            .ok()
            .filter(|n| *n > 0);
        let props = clip.GetVideoEncodingProperties().ok()?;
        let (w, h) = (props.Width().ok()?, props.Height().ok()?);
        if w == 0 || h == 0 {
            return Some(Probe {
                duration_ms,
                ..Default::default()
            });
        }
        let scale = (f64::from(PREVIEW_MAX) / f64::from(w.max(h))).min(1.0);
        let (w, h) = (
            (f64::from(w) * scale).round().max(1.0) as i32,
            (f64::from(h) * scale).round().max(1.0) as i32,
        );
        let preview = (|| -> Option<Vec<u8>> {
            let composition = MediaComposition::new().ok()?;
            composition.Clips().ok()?.Append(&clip).ok()?;
            let thumb = composition
                .GetThumbnailAsync(Default::default(), w, h, VideoFramePrecision::NearestFrame)
                .ok()?
                .join()
                .ok()?;
            let size = u32::try_from(thumb.Size().ok()?)
                .ok()
                .filter(|n| *n <= 16 * 1024 * 1024)?;
            let reader = DataReader::CreateDataReader(&thumb.GetInputStreamAt(0).ok()?).ok()?;
            let loaded = reader.LoadAsync(size).ok()?.join().ok()?;
            let mut bytes = vec![0; loaded as usize];
            reader.ReadBytes(&mut bytes).ok()?;
            jpeg(&image::load_from_memory(&bytes).ok()?)
        })();
        Some(Probe {
            duration_ms,
            preview,
            ..Default::default()
        })
    }
    read(path).unwrap_or_default()
}

pub fn audio_duration(path: &Path) -> Option<u64> {
    let _apartment = Apartment::enter()?;
    let track = BackgroundAudioTrack::CreateFromFileAsync(&file(path)?)
        .ok()?
        .join()
        .ok()?;
    u64::try_from(track.OriginalDuration().ok()?.Duration / 10_000)
        .ok()
        .filter(|n| *n > 0)
}

pub fn read_code(path: &Path) -> Option<String> {
    read_image_code(&load_image(path)?)
}

pub fn read_image_code(image: &DynamicImage) -> Option<String> {
    let image = image.to_luma8();
    let (w, h) = image.dimensions();
    let result = rxing::helpers::detect_in_luma_slice(image.as_raw(), w, h, None).ok()?;
    let text = result.getText();
    (!text.is_empty()).then(|| text.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_linear_barcode() {
        // EAN-13 with quiet zones and three pixels per module.
        let modules = concat!(
            "101", "0001101", "0100111", "0101111", "0111101", "0001001", "0110011", "01010",
            "1000010", "1000010", "1000010", "1110100", "1000010", "1100110", "101"
        );
        let image = image::GrayImage::from_fn((modules.len() as u32 + 24) * 3, 100, |x, _| {
            let bit = (x / 3)
                .checked_sub(12)
                .and_then(|i| modules.as_bytes().get(i as usize));
            image::Luma([if bit == Some(&b'1') { 0 } else { 255 }])
        });
        assert_eq!(
            read_image_code(&DynamicImage::ImageLuma8(image)).as_deref(),
            Some("4006381333931")
        );
    }
}
