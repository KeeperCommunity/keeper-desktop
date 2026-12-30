import styles from "./ConnectScreen.module.css";
import keeperLogo from "../../assets/keeper-logo.svg";
import instructionsIcon from "../../assets/instructions-icon.svg";
import refreshIcon from "../../assets/refresh.svg";

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useCallback,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/tauri";
import { listen } from "@tauri-apps/api/event";
import QRCode from "qrcode.react";
import useModalState from "../../hooks/useModalState";
import {
  HWI_ACTION,
  HWIDevice,
  HWIDeviceType,
  NetworkType,
} from "../../helpers/devices";
import ModalsManager from "../../modals/ModalManager";
import ErrorModal from "../../modals/ErrorModal/ErrorModal";
import SubscriptionsModal from "../../modals/SubscriptionsModal/SubscriptionsModal";
import hwiService from "../../services/hwiService";
import { version } from "../../../package.json";
import { validateChannelMessage } from "./validateChannelMessage";
import {
  ChannelActionContext,
  currentBitboxPairingCode,
} from "../../services/channelSession";

// Native pairing returns a hex-encoded 32-byte key and room digest.
const isPairingValue = (value: unknown) =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

const ConnectScreen = () => {
  const { openModal, openModalHandler, closeModalHandler } = useModalState();

  const [deviceType, setDeviceType] = useState<HWIDeviceType | null>(null);
  const [currentAction, setCurrentAction] = useState<HWI_ACTION>("connect");
  const [actionType, setActionType] = useState<HWI_ACTION | null>(null);
  const [network, setNetwork] = useState<NetworkType | null>(null);
  const [accountNumber, setAccountNumber] = useState<number | null>(null);
  const [psbt, setPsbt] = useState<string | null>(null);
  const [descriptor, setDescriptor] = useState<string | null>(null);
  const [miniscriptPolicy, setMiniscriptPolicy] = useState<string | null>(null);
  const [addressIndex, setAddressIndex] = useState<number | null>(null);
  const [walletName, setWalletName] = useState<string | null>(null);
  const [hmac, setHmac] = useState<string | null>(null);
  const [expectedAddress, setExpectedAddress] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  const [packetError, setPacketError] = useState<string | null>(null);
  const [pairingCode, setPairingCode] = useState<string | null>(null);

  // Subscriptions state variables
  const [isSubscriptionsModalOpen, setSubscriptionsModalOpen] = useState(false);
  const [subscriptionsData, setSubscriptionsData] = useState({});

  const activeRoom = useRef<string | null>(null);
  const [requestRoom, setRequestRoom] = useState<string | null>(null);
  const requestContext = useMemo<ChannelActionContext | null>(
    () =>
      requestRoom
        ? {
            expectedRoom: requestRoom,
            isCurrent: () => activeRoom.current === requestRoom,
          }
        : null,
    [requestRoom],
  );

  const handleConnectResult = async (devices: HWIDevice[]) => {
    const context = requestContext;
    if (!context?.isCurrent()) return;
    setPairingCode(null);
    if (devices.length > 1) {
      openModalHandler("multipleDevices");
    } else if (devices.length === 0) {
      openModalHandler("notFound");
    } else {
      if (deviceType && network) {
        await hwiService.setHWIClient(
          context,
          devices[0].fingerprint,
          deviceType,
          network.toLowerCase(),
        );
        if (!context.isCurrent()) return;
        if (devices[0].needs_pin_sent) {
          await hwiService.promptPin(context);
          if (context.isCurrent()) openModalHandler("pin");
        } else {
          openModalHandler("deviceActionSuccess");
        }
      }
    }
  };

  const handleActionSuccess = () => {
    if (requestContext?.isCurrent()) openModalHandler("deviceActionSuccess");
  };

  const handleError = useCallback(
    (error: string) => {
      if (!requestContext?.isCurrent()) return;
      setPairingCode(null);

      setErrorMessage(error);
      openModalHandler("error");
    },
    [openModalHandler, requestContext],
  );
  const {
    data: session,
    refetch: regenerateQR,
    isFetching: isRegeneratingQR,
    isError: hasPairingError,
  } = useQuery({
    queryKey: ["channelSecret"],
    queryFn: async () => {
      const session = await invoke<{ secret: string; room: string }>(
        "generate_encryption_key",
      );
      if (!isPairingValue(session?.room) || !isPairingValue(session?.secret)) {
        throw new Error("Invalid pairing session");
      }
      return session;
    },
    retry: false,
    networkMode: "always",
    staleTime: 15 * 60 * 1000, // 15 minutes
    refetchOnWindowFocus: false,
  });

  // A failed refetch can leave the previous session in the query cache.
  const pairingSession = isRegeneratingQR || hasPairingError ? null : session;
  useLayoutEffect(() => {
    activeRoom.current = pairingSession?.room ?? null;
    return () => {
      activeRoom.current = null;
    };
  }, [pairingSession]);

  const rotatePairingQR = () => {
    // Invalidate queued events and close pending actions before native rotation.
    activeRoom.current = null;
    setRequestRoom(null);
    openModalHandler(null);
    setDeviceType(null);
    setPairingCode(null);
    setSubscriptionsModalOpen(false);
    void regenerateQR();
  };

  useEffect(() => {
    const unsubscribe = listen(
      "channel-message",
      (channelMessage: { payload: unknown }) => {
        const request = validateChannelMessage(
          channelMessage.payload,
          activeRoom.current,
        );
        if (!request.ok) {
          openModalHandler(null);
          setPacketError(request.error);
          return;
        }

        setPacketError(null);
        setRequestRoom(activeRoom.current);
        if (request.kind === "purchase") {
          setSubscriptionsData({
            appId: request.appId,
            roomId: request.roomId,
          });
          openSubscriptionsModal();
          return;
        }

        setAccountNumber(null);
        setAddressIndex(null);
        setDescriptor(null);
        setExpectedAddress(null);
        setHmac(null);
        setMiniscriptPolicy(null);
        setPsbt(null);
        setWalletName(null);
        const { data, network, deviceType } = request;
        switch (data.action) {
          case "ADD_DEVICE":
            setAccountNumber(data.accountNumber ?? 0);
            setActionType("shareXpubs");
            break;
          case "HEALTH_CHECK":
            setAccountNumber(data.accountNumber ?? 0);
            setActionType("healthCheck");
            break;
          case "SIGN_TX":
            setActionType("signTx");
            if (data.psbt) {
              setPsbt(data.psbt.serializedPSBT);
            }
            if (data.miniscriptPolicy) {
              setMiniscriptPolicy(data.miniscriptPolicy);
              if (data.walletName) {
                setWalletName(data.walletName.replace(/ /g, "-"));
              } else {
                setWalletName("Vault");
              }
            }
            if (data.hmac) {
              setHmac(data.hmac);
            }
            break;
          case "REGISTER_MULTISIG":
            setActionType("registerMultisig");
            if (data.descriptorString) {
              setDescriptor(data.descriptorString.replace(/\*\*/g, "0/0"));
            } else if (data.miniscriptPolicy) {
              setMiniscriptPolicy(data.miniscriptPolicy);
              if (data.walletName) {
                setWalletName(data.walletName.replace(/ /g, "-"));
              } else {
                setWalletName("Vault");
              }
            }
            if (data.firstExtAdd) {
              setExpectedAddress(data.firstExtAdd);
            }
            break;
          case "VERIFY_ADDRESS":
            setActionType("verifyAddress");
            if (data.descriptorString) {
              setDescriptor(data.descriptorString);
            } else if (
              data.miniscriptPolicy &&
              (data.addressIndex || data.addressIndex === 0)
            ) {
              setMiniscriptPolicy(data.miniscriptPolicy);
              setAddressIndex(data.addressIndex);
              if (data.walletName) {
                setWalletName(data.walletName.replace(/ /g, "-"));
              } else {
                setWalletName("Vault");
              }
            }
            if (data.hmac) {
              setHmac(data.hmac);
            }
            if (data.receivingAddress) {
              setExpectedAddress(data.receivingAddress);
            }
            break;
        }
        setDeviceType(deviceType);
        setNetwork(network);
        setCurrentAction("connect");
        openModalHandler("deviceAction");
      },
    );

    return () => {
      unsubscribe.then((f) => f());
    };
  }, [openModalHandler]);

  useEffect(() => {
    const unsubscribe = listen(
      "bitbox-pairing-code",
      (event: { payload: unknown }) => {
        const code = currentBitboxPairingCode(
          event.payload,
          requestContext,
          deviceType,
        );
        if (code !== null) {
          setPairingCode(code);
        }
      },
    );

    return () => {
      unsubscribe.then((f) => f());
    };
  }, [requestContext, deviceType]);

  const openSubscriptionsModal = () => {
    setSubscriptionsModalOpen(true);
  };

  const closeSubscriptionsModal = () => {
    setSubscriptionsModalOpen(false);
  };

  return (
    <div className={styles.connectScreen}>
      <div className={styles.leftSection}>
        <img src={keeperLogo} alt="Keeper Logo" className={styles.keeperLogo} />
        <h1 className={styles.title}>
          Welcome to Bitcoin
          <br />
          Keeper&apos;s Desktop App
        </h1>
        <div className={styles.instructionsContainer}>
          <h3 className={styles.instructionsTitle}>
            <img
              src={instructionsIcon}
              className={styles.instructionsIcon}
              alt=""
            />
            Instructions:
          </h3>
          <ul className={styles.instructionsList}>
            <li>
              You can add devices, register vaults and sign transactions using
              Keeper&apos;s desktop app.
            </li>
            <li>
              Open the Keeper mobile app to select your desired action, then
              scan the QR code to continue.
            </li>
          </ul>
        </div>
        <div className={styles.note}>
          <h4>Note:</h4>
          <p>
            This QR will give your mobile app the key to establish a secure E2E
            encrypted connection with the desktop app.
          </p>
        </div>
      </div>
      <div className={styles.qrContainer}>
        {pairingSession ? (
          <>
            <div className={styles.qrCode}>
              <QRCode
                value={pairingSession.secret}
                size={200}
                bgColor="#2f4f4f"
                fgColor="#fff"
              />
              <p className={styles.scanMe}>Scan Me</p>
              <button
                className={styles.regenerateButton}
                onClick={rotatePairingQR}
              >
                <img src={refreshIcon} alt="Regenerate QR Code" />
              </button>
            </div>
            <p className={styles.qrNote}>
              Make sure no one is around you when you scan this. You can always
              refresh to get fresh key session.
            </p>
          </>
        ) : isRegeneratingQR ? (
          <p role="status">Preparing pairing QR code…</p>
        ) : (
          <>
            <p role="alert">Couldn’t prepare the pairing QR code.</p>
            <button onClick={rotatePairingQR}>Try again</button>
          </>
        )}
      </div>
      {deviceType && requestContext && (
        <ModalsManager
          key={requestContext.expectedRoom}
          context={requestContext}
          openModal={openModal}
          closeModalHandler={closeModalHandler}
          deviceType={deviceType}
          currentAction={currentAction}
          actionType={actionType}
          network={network}
          accountNumber={accountNumber}
          psbt={psbt}
          descriptor={descriptor}
          miniscriptPolicy={miniscriptPolicy}
          addressIndex={addressIndex}
          walletName={walletName}
          hmac={hmac}
          expectedAddress={expectedAddress}
          errorMessage={errorMessage}
          handleConnectResult={handleConnectResult}
          handleActionSuccess={handleActionSuccess}
          handleError={handleError}
          setCurrentAction={setCurrentAction}
          openModalHandler={openModalHandler}
          pairingCode={pairingCode}
        />
      )}
      <ErrorModal
        isOpen={packetError !== null}
        onClose={() => setPacketError(null)}
        errorMessage={packetError ?? ""}
        onRetry={() => setPacketError(null)}
      />
      <div className={styles.versionTag}>Version {version}</div>
      <SubscriptionsModal
        isOpen={isSubscriptionsModalOpen}
        onClose={closeSubscriptionsModal}
        data={subscriptionsData}
      />
    </div>
  );
};

export default ConnectScreen;
