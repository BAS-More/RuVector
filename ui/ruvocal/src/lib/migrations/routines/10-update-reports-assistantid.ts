import { collections } from "$lib/server/database";
import type { Migration } from ".";
import { ObjectId } from "mongodb";
import type { Report } from "$lib/types/Report";

/** Legacy report shape: `assistantId` predates the generic `object` + `contentId` fields */
type LegacyReport = Report & { assistantId?: Report["contentId"] | null };

const migration: Migration = {
	_id: new ObjectId("000000000000000000000010"),
	name: "Update reports with assistantId to use contentId",
	up: async () => {
		// Equivalent of the MongoDB pipeline update
		//   [{ $set: { object: "assistant", contentId: "$assistantId" } }, { $unset: "assistantId" }]
		// written as an explicit find + updateOne loop (the RVF store has no pipeline updates).
		const reports = (await collections.reports
			.find({ assistantId: { $exists: true, $ne: null } })
			.toArray()) as LegacyReport[];

		for (const report of reports) {
			await collections.reports.updateOne(
				{ _id: report._id },
				{
					$set: { object: "assistant", contentId: report.assistantId },
					$unset: { assistantId: "" },
				}
			);
		}
		return true;
	},
};

export default migration;
