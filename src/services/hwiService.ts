import { invoke } from "@tauri-apps/api/tauri";
import { ChannelActionContext, invokeForRoom } from "./channelSession";

const invokeInRoom = <T>(
  context: ChannelActionContext,
  command: string,
  args?: Record<string, unknown>,
) => invokeForRoom<T>(invoke, context, command, args);
import { HWIDevice, HWIDeviceType } from "../helpers/devices";

interface Result<T> {
  Ok: T;
  Err: string;
}

const emptyTrezorDevice: HWIDevice = {
  device_type: "trezor",
  needs_pin_sent: true,
  model: "",
  path: "",
  needs_passphrase_sent: false,
  fingerprint: null,
};

const hwiService = {
  fetchDevices: async (
    context: ChannelActionContext,
    deviceType: HWIDeviceType | null = null,
    network: string | null = null,
  ): Promise<HWIDevice[]> => {
    if (network === "mainnet") {
      network = "bitcoin";
    }
    const devices = await invokeInRoom<Result<HWIDevice>[]>(
      context,
      deviceType === "bitbox02" ? "async_hwi_enumerate" : "hwi_enumerate",
      {
        network,
      },
    );
    const updatedDevices = devices.map((device) =>
      device.Err && device.Err.includes("Trezor is locked")
        ? { Ok: emptyTrezorDevice }
        : device,
    );
    return updatedDevices
      .filter(
        (device) =>
          !deviceType || (device.Ok && device.Ok.device_type === deviceType),
      )
      .map((device) => ({
        ...device.Ok,
        device_type: device.Ok.device_type.toLowerCase() as HWIDeviceType,
      }));
  },

  setHWIClient: async (
    context: ChannelActionContext,
    fingerprint: string | null,
    deviceType: string,
    network: string,
  ): Promise<void> => {
    if (network === "mainnet") {
      network = "bitcoin";
    }
    await invokeInRoom<void>(context, "set_hwi_client", {
      fingerprint,
      deviceType,
      network,
    });
  },

  shareXpubs: async (
    context: ChannelActionContext,
    account: number,
  ): Promise<void> => {
    const eventData = await invokeInRoom(context, "hwi_get_xpubs", { account });
    await invokeInRoom(context, "emit_to_channel", { eventData });
  },

  performHealthCheck: async (
    context: ChannelActionContext,
    account: number,
  ): Promise<void> => {
    const eventData = await invokeInRoom<void>(context, "hwi_healthcheck", {
      account,
    });
    await invokeInRoom<void>(context, "emit_to_channel", { eventData });
  },

  signTx: async (
    context: ChannelActionContext,
    psbt: string,
    policy: string | null,
    walletName: string | null,
    hmac: string | null,
  ): Promise<void> => {
    const eventData = await invokeInRoom<void>(context, "hwi_sign_tx", {
      psbt,
      policy,
      walletName,
      hmac,
    });
    await invokeInRoom<void>(context, "emit_to_channel", { eventData });
  },

  registerMultisig: async (
    context: ChannelActionContext,
    descriptor: string | null,
    policy: string | null,
    walletName: string | null,
    expectedAddress: string,
  ): Promise<void> => {
    const eventData = await invokeInRoom<void>(
      context,
      "hwi_register_multisig",
      {
        descriptor,
        policy,
        walletName,
        expectedAddress,
      },
    );
    await invokeInRoom<void>(context, "emit_to_channel", { eventData });
  },

  verifyAddress: async (
    context: ChannelActionContext,
    descriptor: string | null,
    policy: string | null,
    index: number | null,
    walletName: string | null,
    hmac: string | null,
    expectedAddress: string,
  ): Promise<void> => {
    const eventData = await invokeInRoom<void>(context, "hwi_verify_address", {
      request: { descriptor, policy, index, walletName, hmac, expectedAddress },
    });
    await invokeInRoom<void>(context, "emit_to_channel", { eventData });
  },

  promptPin: async (context: ChannelActionContext): Promise<void> => {
    await invokeInRoom<void>(context, "hwi_prompt_pin");
  },

  sendPin: async (
    context: ChannelActionContext,
    pin: string,
  ): Promise<void> => {
    await invokeInRoom<void>(context, "hwi_send_pin", { pin });
  },
};

export default hwiService;
