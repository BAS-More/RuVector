import { afterEach, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "$lib/server/database";
import migration from "./10-update-reports-assistantid";

describe("migration 10: reports assistantId -> contentId", () => {
	afterEach(async () => {
		await collections.reports.deleteMany({});
	});

	it("moves assistantId into contentId, sets object, and keeps other fields", async () => {
		await ready;
		const legacyId = new ObjectId();
		const otherId = new ObjectId();
		await collections.reports.insertOne({
			_id: legacyId,
			createdBy: "user-1",
			reason: "spam",
			assistantId: "assistant-123",
		} as never);
		await collections.reports.insertOne({
			_id: otherId,
			createdBy: "user-2",
			object: "tool",
			contentId: "tool-9",
		} as never);

		expect(await migration.up({} as never)).toBe(true);

		const migrated = (await collections.reports.findOne({ _id: legacyId })) as unknown as Record<
			string,
			unknown
		>;
		expect(migrated).toMatchObject({
			createdBy: "user-1",
			reason: "spam",
			object: "assistant",
			contentId: "assistant-123",
		});
		expect(migrated).not.toHaveProperty("assistantId");

		const untouched = (await collections.reports.findOne({ _id: otherId })) as unknown as Record<
			string,
			unknown
		>;
		expect(untouched).toMatchObject({ createdBy: "user-2", object: "tool", contentId: "tool-9" });
	});

	it("ignores reports whose assistantId is null", async () => {
		await ready;
		const id = new ObjectId();
		await collections.reports.insertOne({
			_id: id,
			createdBy: "user-3",
			object: "tool",
			contentId: "tool-1",
			assistantId: null,
		} as never);

		await migration.up({} as never);

		expect(await collections.reports.findOne({ _id: id })).toMatchObject({
			object: "tool",
			contentId: "tool-1",
		});
	});
});
