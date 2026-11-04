import type { HWIDeviceType } from "../helpers/devices";

export interface ChannelActionContext {
  expectedRoom: string;
  isCurrent: () => boolean;
}

// A physical pairing operation can finish after its QR session has rotated.
// Accept its UI updates only for the BitBox request that started that operation.
export const currentBitboxPairingCode = (
  payload: unknown,
  context: ChannelActionContext | null,
  deviceType: HWIDeviceType | null,
): string | null => {
  if (
    deviceType !== "bitbox02" ||
    !context?.expectedRoom ||
    !context.isCurrent() ||
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload)
  ) {
    return null;
  }
  const update = payload as Record<string, unknown>;
  return update.room === context.expectedRoom &&
    typeof update.code === "string" &&
    update.code.trim().length > 0
    ? update.code
    : null;
};

export const requireCurrentRoom = (context: ChannelActionContext) => {
  if (!context.expectedRoom || !context.isCurrent()) {
    throw new Error("Pairing session changed");
  }
};

type NativeInvoke = <T>(
  command: string,
  args?: Record<string, unknown>,
) => Promise<T>;

// Guard both IPC dispatch and asynchronous completion. Native commands also check
// expectedRoom under their state lock so a queued IPC cannot cross QR rotation.
export const invokeForRoom = async <T>(
  invoke: NativeInvoke,
  context: ChannelActionContext,
  command: string,
  args: Record<string, unknown> = {},
): Promise<T> => {
  requireCurrentRoom(context);
  const result = await invoke<T>(command, {
    ...args,
    expectedRoom: context.expectedRoom,
  });
  requireCurrentRoom(context);
  return result;
};
