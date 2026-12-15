import ConfirmModal from "../modals/confirmModal";
import Utils from "./utils";

/** Current number of entries in the group's subtree: its direct children plus,
 * for every nested group, all of its own entries (deleting a group removes the
 * whole subtree). Reads the live composition instead of a cached progress view. */
async function countEntriesRecursive(groupUuid: string): Promise<number> {
	const items = await window.actions.getContainerItems(groupUuid);
	let count = 0;
	for (const item of items) {
		count += 1;
		if (item.data.isGroup) count += await countEntriesRecursive(item.data.uuid);
	}
	return count;
}

/** Shared gate for every path that deletes a group: counts the current contents
 * (nested entries included) and, for a non-empty group, shows a single
 * confirmation dialog. Resolves true when the deletion may proceed. Cancelling
 * changes nothing. The audio files on disk are never removed. */
export async function confirmGroupDeletion(group: { uuid: string, name: string }): Promise<boolean> {
	const totalCount = await countEntriesRecursive(group.uuid);
	if (totalCount <= 0) return true;
	const entries = totalCount === 1 ? "1 entry" : `${totalCount} entries`;
	const modal = new ConfirmModal(
		"Delete Group",
		`Delete the group "<b>${Utils.escapeHtml(group.name)}</b>" and remove its ${entries} ` +
		"from the soundboard? The audio files on disk will not be deleted.",
		"Delete",
	);
	return modal.ask();
}
