import assert from "node:assert/strict";
import test from "node:test";
import { validateChannelMessage as validateForRoom } from "./validateChannelMessage";

const activeRoom = "active-disposable-room";
const validateChannelMessage = (payload: unknown) =>
  validateForRoom(payload, activeRoom);

const deviceRequest = (
  data: Record<string, unknown>,
  network: unknown = "TESTNET",
) => ({
  data: { action: "ADD_DEVICE", signerType: "LEDGER", network, ...data },
  network,
  room: activeRoom,
});

test("accepts a valid device request and keeps its normalized routing fields", () => {
  const result = validateChannelMessage(deviceRequest({ accountNumber: 0 }));
  assert.equal(result.ok, true);
  if (result.ok && result.kind === "device") {
    assert.equal(result.deviceType, "ledger");
    assert.equal(result.network, "TESTNET");
    assert.equal(result.data.action, "ADD_DEVICE");
  } else {
    assert.fail("Expected a device request");
  }
});

test("keeps subscription requests independent of device fields", () => {
  assert.deepEqual(
    validateChannelMessage({
      data: {
        action: "PURCHASE_SUBS",
        appId: "app",
        roomId: "room",
        network: "TESTNET",
      },
      network: "TESTNET",
      room: activeRoom,
    }),
    { ok: true, kind: "purchase", appId: "app", roomId: "room" },
  );
});

test("rejects missing transaction data before it can become a device action", () => {
  assert.deepEqual(
    validateChannelMessage(deviceRequest({ action: "SIGN_TX" })),
    {
      ok: false,
      error: "PSBT was not provided",
    },
  );
});

test("accepts the mobile signing shape with nullable optional fields", () => {
  const result = validateChannelMessage(
    deviceRequest({
      action: "SIGN_TX",
      psbt: { serializedPSBT: "cHNidP8=" },
      miniscriptPolicy: null,
      walletName: null,
      hmac: null,
    }),
  );
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.kind, "device");
});

test("rejects incomplete registration and address verification requests", () => {
  for (const data of [
    { action: "REGISTER_MULTISIG", firstExtAdd: "address" },
    { action: "REGISTER_MULTISIG", descriptorString: "descriptor" },
    {
      action: "VERIFY_ADDRESS",
      miniscriptPolicy: "policy",
      receivingAddress: "address",
    },
    { action: "VERIFY_ADDRESS", descriptorString: "descriptor" },
  ]) {
    assert.equal(validateChannelMessage(deviceRequest(data)).ok, false);
  }
});

test("accepts valid registration and address verification requests", () => {
  for (const data of [
    {
      action: "REGISTER_MULTISIG",
      descriptorString: "descriptor",
      miniscriptPolicy: null,
      firstExtAdd: "address",
    },
    {
      action: "VERIFY_ADDRESS",
      descriptorString: null,
      miniscriptPolicy: "policy",
      addressIndex: 0,
      receivingAddress: "address",
      hmac: null,
    },
  ]) {
    const result = validateChannelMessage(deviceRequest(data));
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.kind, "device");
  }
});

test("rejects unsupported actions and malformed signer or network", () => {
  for (const request of [
    deviceRequest({ action: "UNKNOWN" }),
    deviceRequest({ signerType: null }),
    deviceRequest({ signerType: "UNKNOWN" }),
    deviceRequest({}, "SIGNET"),
    { data: null, network: "TESTNET" },
  ]) {
    assert.equal(validateChannelMessage(request).ok, false);
  }
});

test("rejects decrypted events queued before QR rotation at the UI boundary", () => {
  const previouslyAccepted = deviceRequest({ accountNumber: 0 });
  assert.equal(validateForRoom(previouslyAccepted, activeRoom).ok, true);
  // Rotation invalidates immediately, including while native rotation is pending.
  assert.equal(validateForRoom(previouslyAccepted, null).ok, false);
  assert.equal(validateForRoom(previouslyAccepted, "new-room").ok, false);
  assert.equal(
    validateForRoom({ ...previouslyAccepted, room: "new-room" }, "new-room").ok,
    true,
  );
});

test("requires a current room for device and purchase events", () => {
  for (const data of [
    { action: "ADD_DEVICE", signerType: "LEDGER", network: "TESTNET" },
    {
      action: "PURCHASE_SUBS",
      appId: "fixture",
      roomId: "fixture",
      network: "TESTNET",
    },
  ]) {
    for (const room of [undefined, null, "old-room", 7]) {
      assert.equal(
        validateForRoom({ data, room, network: "TESTNET" }, activeRoom).ok,
        false,
      );
    }
  }
});

test("rejects a routing network that differs from authenticated action data", () => {
  for (const network of [undefined, null, "MAINNET", "SIGNET"]) {
    assert.equal(
      validateChannelMessage({ ...deviceRequest({}), network }).ok,
      false,
    );
  }
  for (const network of [undefined, null, "SIGNET"]) {
    assert.equal(validateChannelMessage(deviceRequest({ network })).ok, false);
  }
});

test("binds native action dispatch and responses to the originating room", async () => {
  const { invokeForRoom } = await import("../../services/channelSession");
  let currentRoom: string | null = activeRoom;
  const context = {
    expectedRoom: activeRoom,
    isCurrent: () => currentRoom === activeRoom,
  };
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  const native = async <T>(command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args });
    return "fixture-result" as T;
  };
  assert.equal(
    await invokeForRoom(native, context, "hwi_get_xpubs", { account: 0 }),
    "fixture-result",
  );
  assert.deepEqual(calls, [
    {
      command: "hwi_get_xpubs",
      args: { account: 0, expectedRoom: activeRoom },
    },
  ]);
  currentRoom = null;
  await assert.rejects(
    invokeForRoom(native, context, "hwi_get_xpubs"),
    /Pairing session changed/,
  );
  assert.equal(calls.length, 1);
});

test("QR rotation during a native action prevents response and stale completion", async () => {
  const { invokeForRoom } = await import("../../services/channelSession");
  let currentRoom = activeRoom;
  const context = {
    expectedRoom: activeRoom,
    isCurrent: () => currentRoom === activeRoom,
  };
  let finishAction: (value: string) => void = () =>
    assert.fail("Action not started");
  const pending = new Promise<string>((resolve) => {
    finishAction = resolve;
  });
  const calls: string[] = [];
  const native = async <T>(command: string) => {
    calls.push(command);
    return (await pending) as T;
  };
  let completed = false;
  const action = (async () => {
    const eventData = await invokeForRoom(native, context, "hwi_sign_tx", {
      psbt: "fixture-only",
    });
    await invokeForRoom(native, context, "emit_to_channel", { eventData });
    completed = true;
  })();
  currentRoom = "new-room";
  finishAction("fixture-result");
  await assert.rejects(action, /Pairing session changed/);
  assert.deepEqual(calls, ["hwi_sign_tx"]);
  assert.equal(completed, false);
});

test("accepts current BitBox pairing codes and confirmation only for their request", async () => {
  const { currentBitboxPairingCode } = await import(
    "../../services/channelSession"
  );
  const context = { expectedRoom: activeRoom, isCurrent: () => true };
  for (const code of ["CURRENT-PAIRING-CODE", "SUCCESS"]) {
    const payload = { room: activeRoom, code };
    assert.equal(currentBitboxPairingCode(payload, context, "bitbox02"), code);
    assert.equal(currentBitboxPairingCode(payload, context, "trezor"), null);
    assert.equal(currentBitboxPairingCode(payload, context, null), null);
    assert.equal(currentBitboxPairingCode(payload, null, "bitbox02"), null);
  }
});

test("drops BitBox code and SUCCESS updates queued across QR rotation", async () => {
  const { currentBitboxPairingCode } = await import(
    "../../services/channelSession"
  );
  let currentRoom: string | null = activeRoom;
  const oldContext = {
    expectedRoom: activeRoom,
    isCurrent: () => currentRoom === activeRoom,
  };
  for (const code of ["OLD-PAIRING-CODE", "SUCCESS"]) {
    const oldUpdate = { room: activeRoom, code };
    currentRoom = null;
    assert.equal(
      currentBitboxPairingCode(oldUpdate, oldContext, "bitbox02"),
      null,
    );
    currentRoom = "new-room";
    const newContext = { expectedRoom: currentRoom, isCurrent: () => true };
    assert.equal(
      currentBitboxPairingCode(oldUpdate, oldContext, "bitbox02"),
      null,
    );
    assert.equal(
      currentBitboxPairingCode(oldUpdate, newContext, "bitbox02"),
      null,
    );
    assert.equal(
      currentBitboxPairingCode(
        { room: currentRoom, code },
        newContext,
        "bitbox02",
      ),
      code,
    );
  }
});

test("rejects legacy, missing and malformed BitBox pairing event metadata", async () => {
  const { currentBitboxPairingCode } = await import(
    "../../services/channelSession"
  );
  const context = { expectedRoom: activeRoom, isCurrent: () => true };
  for (const payload of [
    "OLD-PAIRING-CODE",
    "SUCCESS",
    null,
    [],
    { code: "OLD-PAIRING-CODE" },
    { room: null, code: "OLD-PAIRING-CODE" },
    { room: activeRoom },
    { room: activeRoom, code: 1234 },
    { room: activeRoom, code: "" },
    { room: activeRoom, code: "   " },
  ]) {
    assert.equal(currentBitboxPairingCode(payload, context, "bitbox02"), null);
  }
});
