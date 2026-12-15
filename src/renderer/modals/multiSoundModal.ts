import { InfoBalloon, Toggler } from "../elements";
import { MessageModal, Modal } from "../modals";
import { ISoundData } from "../../shared/models/dataInterfaces";
import Utils from "../util/utils";

export default class MultiSoundModal extends Modal {
	private moveToggler!: Toggler;
	private _isSaved = false;
	private pendingSaveRetry = false;

	private sounds?: ISoundData[];
	private parentUuid: string | null = null;
	private startIndex?: number;

	constructor() { super(false); }

	public get isSaved(): boolean { return this._isSaved; }

	public async openForAdd(paths: string[], parentUuid: string | null, startIndex?: number): Promise<string | null> {
		const soundData = await window.actions.getSoundDataFromPaths(paths);
		this.sounds = soundData;
		this.parentUuid = parentUuid;
		this.startIndex = startIndex;

		this.modalTitle = `Adding ${soundData.length} sounds`;
		await super.open();
		return this.isSaved ? this.parentUuid : null; // This is set on save.
	}

	protected canCloseWithKey(): boolean {
		return true;
	}

	getContent(): HTMLElement[] {
		this.moveToggler = new Toggler("Move sounds", new InfoBalloon(
			"The sound files will be moved to the location defined in Settings.", "top"));
		return [this.moveToggler];
	}

	getFooterButtons(): HTMLButtonElement[] {
		const buttons = [
			Modal.getButton("close", () => { this.close(); }),
			Modal.getButton("add", () => { void this.save(); })
		];

		return buttons;
	}

	private async save(): Promise<void> {
		if (!this.sounds) throw Error("Calling openForAdd is required.");
		const notifyState = { moveFailureNotified: false };
		const onMoveFailed = (): void => { notifyState.moveFailureNotified = true; };
		window.events.soundsAddFailed.addHandler(onMoveFailed);
		try {
			if (this.pendingSaveRetry) {
				await window.actions.saveSoundboards();
				this.pendingSaveRetry = false;
			} else {
				this.parentUuid = await window.actions.addSounds(
					this.sounds, this.parentUuid, this.moveToggler.isOn, this.startIndex);
			}
		} catch (error) {
			if (notifyState.moveFailureNotified) return;
			const message = Utils.getErrorMessage(error);
			if (message.startsWith("Could not save soundboards:")) {
				this.pendingSaveRetry = true;
				void new MessageModal("Could not save soundboards", message, true).open();
			} else {
				void new MessageModal("Could not add sounds", message, true).open();
			}
			return;
		} finally {
			window.events.soundsAddFailed.removeHandler(onMoveFailed);
		}
		this._isSaved = true;
		this.close();
	}
}
