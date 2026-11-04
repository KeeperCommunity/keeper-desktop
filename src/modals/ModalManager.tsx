import {
  DeviceActionModal,
  DeviceActionSuccessModal,
  DeviceNotFoundModal,
  MultipleDevicesModal,
  ErrorModal,
  TrezorPinModal,
} from "./index";
import {
  HWI_ACTION,
  HWIDevice,
  HWIDeviceType,
  NetworkType,
} from "../helpers/devices";
import { ModalType } from "../hooks/useModalState";
import { ChannelActionContext } from "../services/channelSession";

interface ModalsManagerProps {
  context: ChannelActionContext;
  openModal: string | null;
  closeModalHandler: () => void;
  deviceType: HWIDeviceType | null;
  currentAction: HWI_ACTION;
  actionType: HWI_ACTION | null;
  network: NetworkType | null;
  accountNumber: number | null;
  psbt: string | null;
  descriptor: string | null;
  miniscriptPolicy: string | null;
  addressIndex: number | null;
  walletName: string | null;
  hmac: string | null;
  expectedAddress: string | null;
  pairingCode: string | null;
  errorMessage: string;
  handleConnectResult: (devices: HWIDevice[]) => Promise<void>;
  handleActionSuccess: () => void;
  handleError: (error: string) => void;
  setCurrentAction: (action: HWI_ACTION) => void;
  openModalHandler: (modal: ModalType) => void;
}

const ModalsManager = ({
  context,
  openModal,
  closeModalHandler,
  deviceType,
  currentAction,
  actionType,
  network,
  accountNumber,
  psbt,
  descriptor,
  miniscriptPolicy,
  addressIndex,
  walletName,
  hmac,
  expectedAddress,
  pairingCode,
  errorMessage,
  handleConnectResult,
  handleActionSuccess,
  handleError,
  setCurrentAction,
  openModalHandler,
}: ModalsManagerProps) => {
  return (
    <>
      <DeviceActionModal
        context={context}
        isOpen={openModal === "deviceAction"}
        onClose={closeModalHandler}
        network={network}
        deviceType={deviceType as HWIDeviceType}
        actionType={currentAction}
        accountNumber={accountNumber}
        psbt={psbt}
        descriptor={descriptor}
        miniscriptPolicy={miniscriptPolicy}
        addressIndex={addressIndex}
        walletName={walletName}
        hmac={hmac}
        expectedAddress={expectedAddress}
        pairingCode={pairingCode}
        onConnectResult={handleConnectResult}
        onActionSuccess={handleActionSuccess}
        onError={handleError}
      />

      <DeviceActionSuccessModal
        isOpen={openModal === "deviceActionSuccess"}
        onClose={closeModalHandler}
        deviceType={deviceType as HWIDeviceType}
        actionType={currentAction}
        onConnectConfirmed={() => {
          if (!context.isCurrent()) return;
          if (actionType) {
            setCurrentAction(actionType);
            openModalHandler("deviceAction");
          } else {
            closeModalHandler();
          }
        }}
      />

      <DeviceNotFoundModal
        isOpen={openModal === "notFound"}
        onClose={closeModalHandler}
        deviceType={deviceType as HWIDeviceType}
        onContinue={() => {
          if (!context.isCurrent()) return;
          openModalHandler("deviceAction");
        }}
      />

      <MultipleDevicesModal
        isOpen={openModal === "multipleDevices"}
        onClose={closeModalHandler}
        deviceType={deviceType as HWIDeviceType}
        onContinue={() => {
          if (!context.isCurrent()) return;
          openModalHandler("deviceAction");
        }}
      />
      <ErrorModal
        isOpen={openModal === "error"}
        onClose={closeModalHandler}
        errorMessage={errorMessage}
        onRetry={() => {
          if (!context.isCurrent()) return;
          openModalHandler("deviceAction");
        }}
      />
      <TrezorPinModal
        context={context}
        isOpen={openModal === "pin"}
        network={network}
        onClose={closeModalHandler}
        onSuccess={() => {
          if (!context.isCurrent()) return;
          openModalHandler("deviceActionSuccess");
        }}
      />
    </>
  );
};

export default ModalsManager;
