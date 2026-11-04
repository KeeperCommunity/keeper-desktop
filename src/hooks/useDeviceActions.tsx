import { useState } from "react";
import hwiService from "../services/hwiService";
import {
  ChannelActionContext,
  requireCurrentRoom,
} from "../services/channelSession";
import {
  HWI_ACTION,
  HWIDevice,
  HWIDeviceType,
  NetworkType,
} from "../helpers/devices";

interface UseDeviceActionsProps {
  context: ChannelActionContext;
  network: NetworkType | null;
  deviceType: HWIDeviceType;
  actionType: HWI_ACTION;
  accountNumber: number | null;
  psbt: string | null;
  descriptor: string | null;
  miniscriptPolicy: string | null;
  addressIndex: number | null;
  walletName: string | null;
  hmac: string | null;
  expectedAddress: string | null;
  onConnectResult: (devices: HWIDevice[]) => void;
  onActionSuccess: () => void;
  onError: (error: string) => void;
}

export const useDeviceActions = ({
  context,
  network,
  deviceType,
  actionType,
  accountNumber,
  psbt,
  descriptor,
  miniscriptPolicy,
  addressIndex,
  walletName,
  hmac,
  expectedAddress,
  onConnectResult,
  onActionSuccess,
  onError,
}: UseDeviceActionsProps) => {
  const [isLoading, setIsLoading] = useState(false);

  const handleContinue = async () => {
    setIsLoading(true);
    try {
      requireCurrentRoom(context);
      await new Promise((resolve) => setTimeout(resolve, 100));
      requireCurrentRoom(context);
      switch (actionType) {
        case "connect": {
          const devices = await hwiService.fetchDevices(
            context,
            deviceType,
            network?.toLowerCase(),
          );
          if (context.isCurrent()) await onConnectResult(devices);
          break;
        }
        case "shareXpubs":
          await hwiService.shareXpubs(context, accountNumber ?? 0);
          if (context.isCurrent()) onActionSuccess();
          break;
        case "healthCheck":
          await hwiService.performHealthCheck(context, accountNumber ?? 0);
          if (context.isCurrent()) onActionSuccess();
          break;
        case "signTx":
          if (!psbt) {
            onError("PSBT is required");
            return;
          }
          await hwiService.signTx(
            context,
            psbt,
            miniscriptPolicy,
            walletName,
            hmac,
          );
          if (context.isCurrent()) onActionSuccess();
          break;
        case "registerMultisig":
          if (!descriptor && !miniscriptPolicy) {
            onError("Descriptor or miniscript policy is required");
            return;
          }
          await hwiService.registerMultisig(
            context,
            descriptor,
            miniscriptPolicy,
            walletName,
            expectedAddress ?? "",
          );
          if (context.isCurrent()) onActionSuccess();
          break;
        case "verifyAddress":
          if (!descriptor && (!miniscriptPolicy || addressIndex === null)) {
            onError("Descriptor or miniscript policy and index are required");
            return;
          }
          await hwiService.verifyAddress(
            context,
            descriptor,
            miniscriptPolicy,
            addressIndex,
            walletName,
            hmac,
            expectedAddress ?? "",
          );
          if (context.isCurrent()) onActionSuccess();
          break;
        default:
          throw new Error("Unsupported action type");
      }
    } catch (error) {
      console.error(`Error performing ${actionType} action:`, error);
      if (context.isCurrent()) onError((error as any).toString()); // eslint-disable-line @typescript-eslint/no-explicit-any
    } finally {
      setIsLoading(false);
    }
  };

  return { isLoading, handleContinue };
};
