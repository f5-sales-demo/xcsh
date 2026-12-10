import { beforeAll, describe, expect, it } from "bun:test";
import { Image } from "@f5-sales-demo/pi-tui";
import { inspectionImages } from "@f5-sales-demo/pi-tui/components/image";
import { imagePreviewCache } from "@f5-sales-demo/pi-tui/image-preview";
import { Settings } from "../src/config/settings";
import { UserMessageComponent } from "../src/modes/components/user-message";
import { initTheme } from "../src/modes/theme/theme";

const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

describe("original user-image display", () => {
	beforeAll(async () => {
		await Settings.init({ inMemory: true });
		await initTheme();
	});
	it("uses the retained original for local display without changing model bytes", async () => {
		const original = await new Bun.Image(Buffer.from(pixel, "base64")).resize(2400, 1200).png().toBase64();
		const model = { type: "image" as const, mimeType: "image/png", data: pixel };
		const component = new UserMessageComponent("", false, [model], 5450, async image => ({
			...image,
			data: original,
			mimeType: "image/png",
		}));
		try {
			component.render(120);
			await Promise.all(component.children.filter(child => child instanceof Image).map(image => image.ready(116)));
			component.render(120);
			const displayed = inspectionImages().find(image => image.key === "user:5450:0");
			expect(displayed?.data).toBe(original);
			expect(model.data).toBe(pixel);
		} finally {
			component.unmount();
			imagePreviewCache.clear();
		}
	});
	it("keeps available model bytes when original recovery fails", async () => {
		const model = { type: "image" as const, mimeType: "image/png", data: pixel };
		const component = new UserMessageComponent("", false, [model], 5451, async () => {
			throw new Error("Original unavailable");
		});
		try {
			component.render(120);
			await Promise.all(component.children.filter(child => child instanceof Image).map(image => image.ready(116)));
			component.render(120);
			expect(inspectionImages().find(image => image.key === "user:5451:0")?.data).toBe(pixel);
		} finally {
			component.unmount();
			imagePreviewCache.clear();
		}
	});
});
