//! Image transforms and SIXEL encoding for terminal rendering.

use std::io::Cursor;

use icy_sixel::{EncodeOptions, sixel_encode};
use image::{DynamicImage, ImageFormat, ImageReader, imageops};
use napi::bindgen_prelude::*;
use napi_derive::napi;

/// Encode image bytes into a SIXEL escape sequence for terminal rendering.
///
/// The input image is decoded and resized to the requested pixel dimensions
/// before encoding.
///
/// # Errors
/// Returns an error if decoding, resizing, or SIXEL encoding fails.
#[napi]
pub fn encode_sixel(
	bytes: Uint8Array,
	target_width_px: u32,
	target_height_px: u32,
) -> Result<String> {
	if target_width_px == 0 || target_height_px == 0 {
		return Err(Error::from_reason("Target SIXEL dimensions must be greater than zero"));
	}

	let source = decode_image_from_bytes(bytes.as_ref())?;
	let resized = if source.width() == target_width_px && source.height() == target_height_px {
		source
	} else {
		source.resize_exact(target_width_px, target_height_px, imageops::FilterType::Lanczos3)
	};
	let rgba = resized.to_rgba8();
	let options = EncodeOptions::default();
	sixel_encode(rgba.as_raw(), target_width_px as usize, target_height_px as usize, &options)
		.map_err(|err| Error::from_reason(format!("Failed to encode SIXEL: {err}")))
}

#[napi(object)]
pub struct HorizontalImageCrop {
	pub png: Buffer,
	pub width: u32,
}

/// Remove fully transparent columns at the left and right edges.
/// Returns no crop when the image uses its full width or has no visible pixels.
#[napi]
pub fn trim_transparent_columns(bytes: Uint8Array) -> Result<Option<HorizontalImageCrop>> {
	let source = decode_image_from_bytes(bytes.as_ref())?;
	if !source.color().has_alpha() {
		return Ok(None);
	}
	let rgba = source.into_rgba8();
	let mut left = rgba.width();
	let mut right = 0;
	for (x, _, pixel) in rgba.enumerate_pixels() {
		if pixel[3] > 0 {
			left = left.min(x);
			right = right.max(x + 1);
			if left == 0 && right == rgba.width() {
				return Ok(None);
			}
		}
	}
	if right <= left {
		return Ok(None);
	}

	let width = right - left;
	let cropped = imageops::crop_imm(&rgba, left, 0, width, rgba.height()).to_image();
	let mut png = Cursor::new(Vec::new());
	cropped
		.write_to(&mut png, ImageFormat::Png)
		.map_err(|error| Error::from_reason(format!("Failed to encode cropped image: {error}")))?;
	Ok(Some(HorizontalImageCrop { png: png.into_inner().into(), width }))
}

fn decode_image_from_bytes(bytes: &[u8]) -> Result<DynamicImage> {
	let reader = ImageReader::new(Cursor::new(bytes))
		.with_guessed_format()
		.map_err(|e| Error::from_reason(format!("Failed to detect image format: {e}")))?;

	reader
		.decode()
		.map_err(|e| Error::from_reason(format!("Failed to decode image: {e}")))
}
