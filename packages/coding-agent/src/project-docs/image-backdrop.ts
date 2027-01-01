const linear = Array.from({ length: 256 }, (_, channel) => {
	const srgb = channel / 255;
	return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
});

export function luminance(r: number, g: number, b: number): number {
	return 0.2126 * linear[r]! + 0.7152 * linear[g]! + 0.0722 * linear[b]!;
}

export function contrastRatio(first: number, second: number): number {
	return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/** Pick an opaque backing for premultiplied RGBA when a transparent image needs one. */
export function chooseDocsImageBackdrop(pixels: Uint8Array, surface: string): string | undefined {
	let transparent = false;
	for (let i = 3; i < pixels.length; i += 4) {
		if (pixels[i] !== 255) {
			transparent = true;
			break;
		}
	}
	if (!transparent) return;

	const candidates = [...new Set([surface, "#faf8f5", "#15191f", "#767676"])].map(hex => {
		const rgb = Bun.color(hex, "[rgb]")!;
		return { hex, rgb, luminance: luminance(...rgb), visible: 0 };
	});
	let coverage = 0;
	const stride = Math.max(1, Math.floor(pixels.length / (4 * 8192))) * 4;
	for (let index = 0; index < pixels.length; index += stride) {
		const alpha = pixels[index + 3]! / 255;
		// Very faint edges and shadows are not the strokes that carry the drawing.
		if (alpha < 0.5) continue;
		coverage += alpha;
		for (const candidate of candidates) {
			const [r, g, b] = candidate.rgb;
			const blended = luminance(
				Math.min(255, Math.round(pixels[index]! + (1 - alpha) * r)),
				Math.min(255, Math.round(pixels[index + 1]! + (1 - alpha) * g)),
				Math.min(255, Math.round(pixels[index + 2]! + (1 - alpha) * b)),
			);
			if (contrastRatio(blended, candidate.luminance) >= 3) candidate.visible += alpha;
		}
	}

	const preferred = candidates[0]!;
	return candidates.reduce(
		(best, candidate) =>
			candidate.visible > best.visible && candidate.visible > preferred.visible + coverage * 0.05 ? candidate : best,
		preferred,
	).hex;
}
