import { createIndexedDbDevice } from "./indexed-db.ts";
import { Outbox, type OutboxOptions } from "./outbox.ts";
import type { DeviceOptions } from "./types.ts";

export { OpenField, type OpenFieldTarget } from "./field.ts";
export { Holder, type HolderOptions } from "./holder.ts";
export { casAllows, createIndexedDbDevice, holderRowId, isHolderRow, isRemovedRow, isValidEntry } from "./indexed-db.ts";
export { createMemoryDevice } from "./memory-device.ts";
export { PageEndMirror } from "./mirror.ts";
export { type DatabaseHandle, isInvalidStateError, type OpenDatabaseOptions, openDatabase } from "./open-db.ts";
export { type OpenHolderOptions, Outbox, type OutboxOptions } from "./outbox.ts";
export { OutboxTransitionError, transition, type TransitionContext } from "./transition.ts";

export function createOutbox(scope: string, options: DeviceOptions & OutboxOptions = {}): Outbox {
	return new Outbox(createIndexedDbDevice(scope, options), options);
}

export {
	type AddressListing,
	type AddressSnapshot,
	type CasOp,
	type CasResult,
	type ClaimDeadResult,
	claimEntry,
	createStore,
	type Device,
	type DeviceOptions,
	type Entry,
	entryOrder,
	type EntryPrior,
	type EntryState,
	type HolderCopy,
	type HolderEndReason,
	type HolderPut,
	type HolderRemove,
	type HolderRow,
	type HolderWriteBatch,
	isQuotaError,
	type LockHandle,
	type MirrorOp,
	newEntryId,
	type OutboxError,
	type RawRow,
	type RemovalReason,
	type RemovedRow,
	RevisionClock,
	type RowVersion,
	SeqClock,
	type Store,
	takeDeadHolder,
	type WritableStore,
	watchPageLifecycle,
} from "./types.ts";
