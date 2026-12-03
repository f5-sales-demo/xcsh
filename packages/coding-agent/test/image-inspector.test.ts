import { beforeAll, describe, expect, it } from "bun:test";
import { ImageInspector } from "../src/modes/components/image-inspector";
import { initTheme } from "../src/modes/theme/theme";

const image = {
	id: "draft-1",
	label: "Image 1",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	mimeType: "image/png",
};
beforeAll(async () => {
	await initTheme();
});
describe("image inspection", () => {
	it("ignores a delayed external-open result after overlay closure", async () => {
		let finish!: (value: typeof image) => void;
		let opened = 0;
		let changed = 0;
		const inspector = new ImageInspector([image], {
			rows: () => 20,
			changed: () => {
				changed++;
			},
			done: () => {},
			external: async () => {
				opened++;
				return true;
			},
			resolve: () =>
				new Promise(resolve => {
					finish = resolve;
				}),
		});
		inspector.handleInput("o");
		inspector.unmount();
		const afterClosure = changed;
		finish(image);
		await Promise.resolve();
		await Promise.resolve();
		expect(opened).toBe(0);
		expect(changed).toBe(afterClosure);
	});
	it("selects, inspects, returns and only deletes removable draft images", () => {
		let closed = 0,
			removed = 0;
		const inspector = new ImageInspector(
			[
				image,
				{
					...image,
					id: "draft-2",
					remove: () => {
						removed++;
					},
				},
			],
			{
				rows: () => 30,
				changed: () => {},
				done: () => {
					closed++;
				},
				external: async () => true,
			},
		);
		inspector.handleInput("\x1b[B");
		inspector.handleInput("\r");
		expect(inspector.render(60).join("\n")).toContain("Image 1");
		inspector.handleInput("\x1b");
		inspector.handleInput("\x7f");
		expect(removed).toBe(1);
		inspector.handleInput("\x7f");
		expect(removed).toBe(1);
		inspector.handleInput("\x1b");
		expect(closed).toBe(1);
	});
	it("uses the selected source bytes for the external viewer and tolerates narrow windows", async () => {
		let opened: string | undefined;
		const inspector = new ImageInspector([image], {
			rows: () => 10,
			changed: () => {},
			done: () => {},
			external: async source => {
				opened = source.data;
				return true;
			},
		});
		inspector.handleInput("o");
		await new Promise(resolve => setTimeout(resolve, 0));
		expect(opened).toBe(image.data);
		expect(inspector.render(5).every(line => line.length < 300)).toBe(true);
		inspector.unmount();
	});
});
