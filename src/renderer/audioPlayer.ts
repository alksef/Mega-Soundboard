import { IDevice, IPlayArgs, UISound } from "../shared/interfaces";
import { Event, ExposedEvent } from "../shared/events";
import AudioInstance from "./models/audioInstance";
import { UISoundPath } from "./models";
import { MessageModal } from "./modals";
import Utils from "./util/utils";
import { Audio } from "../shared/models/dataInterfaces";

export default class AudioPlayer {
	private readonly _seekbarUpdate = new Event<AudioInstance | null>();
	private readonly playingInstances: AudioInstance[] = [];
	/** Pending instanceIds grouped by playableUuid while createInstances() is awaiting. */
	private readonly pendingCreations = new Map<string, Set<string>>();
	/** InstanceIds cancelled via handleStop before creation or playback finished. */
	private readonly cancelledInstanceIds = new Set<string>();
	private currentSingleInstance: AudioInstance | null = null;
	private uiMediaElement = new Audio();

	constructor() {
		window.events.play.addHandler(this.handlePlay);
		window.events.stop.addHandler(this.handleStop);
		window.events.playError.addHandler(this.handlePlayError);
	}

	get seekbarUpdate(): ExposedEvent<AudioInstance | null> { return this._seekbarUpdate.expose(); }

	public static async getAudioDevices(): Promise<MediaDeviceInfo[]> {
		const devices = await navigator.mediaDevices.enumerateDevices();
		const filtered = devices.filter(d => d.kind == "audiooutput" && d.deviceId != "communications");
		return filtered;
	}

	public async playUI(uiSound: UISound): Promise<void> {
		this.uiMediaElement.src = UISoundPath[uiSound];
		this.uiMediaElement.load();
		await this.uiMediaElement.play();
	}

	/** Recalculates the volume of all sounds playing on the specified device. */
	public updateVolumesOnDevice(device: IDevice): void {
		for (const instance of this.playingInstances) {
			instance.updateVolume(device);
		}
	}

	/** Sets the value of the "loop" property of all sounds playing. */
	public setLoopState(value: boolean): void {
		for (const instance of this.playingInstances) {
			instance.loop = value;
		}
	}

	/** Updates the seekbar state only if needed. */
	private updateSeekbar(): void {
		const previous = this.currentSingleInstance;
		this.currentSingleInstance = this.playingInstances.length === 1 ? this.playingInstances[0]! : null;
		if (previous != this.currentSingleInstance)
			this._seekbarUpdate.raise(this.currentSingleInstance);
	}

	private showError(error: unknown): void {
		void new MessageModal("Could not play", Utils.getErrorMessage(error), true).open();
	}

	private removeInstance(instance: AudioInstance): boolean {
		const index = this.playingInstances.indexOf(instance);
		if (index < 0) return false;
		this.playingInstances.splice(index, 1);
		return true;
	}

	handlePlay = async (e: IPlayArgs): Promise<void> => {
		const d = e.data;
		const showsErrorMessage = !e.softError && d.sounds.length === 1;

		for (const sound of d.sounds) {
			let set = this.pendingCreations.get(sound.uuid);
			if (!set) {
				set = new Set<string>();
				this.pendingCreations.set(sound.uuid, set);
			}
			set.add(sound.instanceId);
		}

		let instances: readonly AudioInstance[];
		try {
			instances = await this.createInstances(d.sounds, d.devices, d.loops);
		} catch (error) {
			let anyUncancelled = false;
			for (const sound of d.sounds) {
				this.removePendingCreation(sound.uuid, sound.instanceId);
				if (!this.cancelledInstanceIds.delete(sound.instanceId)) {
					anyUncancelled = true;
					window.actions.soundStartFailed(sound.instanceId);
				}
			}
			if (!anyUncancelled) return;
			void this.playUI("error");
			if (showsErrorMessage) this.showError(error);
			return;
		}

		for (const sound of d.sounds) {
			this.removePendingCreation(sound.uuid, sound.instanceId);
		}

		const activeInstances: AudioInstance[] = [];
		for (const instance of instances) {
			if (this.cancelledInstanceIds.delete(instance.instanceId)) {
				instance.stop();
			} else {
				activeInstances.push(instance);
			}
		}
		if (activeInstances.length === 0) return;

		this.playingInstances.push(...activeInstances);
		this.updateSeekbar();

		for (const instance of activeInstances) {
			if (this.cancelledInstanceIds.delete(instance.instanceId) || !this.playingInstances.includes(instance)) {
				instance.stop();
				this.removeInstance(instance);
				this.updateSeekbar();
				continue;
			}
			try {
				await instance.play();
				if (this.playingInstances.includes(instance)) {
					window.actions.soundStarted(instance.instanceId);
				}
			} catch (error) {
				// Stop any devices that already started on this instance before removing it.
				instance.stop();
				const wasActive = this.removeInstance(instance);
				this.updateSeekbar();
				// If handleStop already removed this instance while play() was pending, skip reporting an error.
				if (wasActive) {
					window.actions.soundStartFailed(instance.instanceId);
					void this.playUI("error");
					if (showsErrorMessage) this.showError(error);
				}
			}
		}
	};

	private removePendingCreation(playableUuid: string, instanceId: string): void {
		const set = this.pendingCreations.get(playableUuid);
		if (!set) return;
		set.delete(instanceId);
		if (set.size === 0) this.pendingCreations.delete(playableUuid);
	}

	handleStop = async (uuid: string): Promise<void> => {
		const pending = this.pendingCreations.get(uuid);
		if (pending) {
			for (const instanceId of pending) {
				this.cancelledInstanceIds.add(instanceId);
			}
		}
		const instances = this.playingInstances.filter(i => i.playableUuid === uuid);
		for (const instance of instances) {
			instance.stop();
			this.removeInstance(instance);
		}
		this.updateSeekbar();
	};

	handlePlayError = (error: string): void => {
		void this.playUI("error");
		const errorModal = new MessageModal("Could not Play", error, true);
		void errorModal.open();
	};

	private async createInstances(sounds: Audio[], devices: readonly IDevice[], loop: boolean): Promise<readonly AudioInstance[]> {
		return await Promise.all(sounds.map(async s => {
			const instance = await AudioInstance.create(s.uuid, s.instanceId, s.volume, s.path, devices, loop);
			instance.onEnd.addHandler(() => {
				if (!this.removeInstance(instance)) return;
				this.updateSeekbar();
				window.actions.soundEnd(instance.instanceId);
			});
			return instance;
		}));
	}
}
