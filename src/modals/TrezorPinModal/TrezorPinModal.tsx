import { useState } from "react";
import BaseModal from "../BaseModal/BaseModal";
import styles from "./TrezorPinModal.module.css";
import baseStyles from "../BaseModal/BaseModal.module.css";
import loader from "../../assets/loader.svg";
import TrezorIcon from "../../assets/hww/icons-modal/trezor.svg";
import ErrorIcon from "../../assets/error-popup-icon.svg";
import hwiService from "../../services/hwiService";
import { NetworkType } from "../../helpers/devices";
import {
  ChannelActionContext,
  requireCurrentRoom,
} from "../../services/channelSession";

interface TrezorPinModalProps {
  context: ChannelActionContext;
  isOpen: boolean;
  network: NetworkType | null;
  onClose: () => void;
  onSuccess: () => void;
}

const TrezorPinModal = ({
  context,
  isOpen,
  network,
  onClose,
  onSuccess,
}: TrezorPinModalProps) => {
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const [isLoading, setIsLoading] = useState(false);

  const handlePinClick = (value: string) => {
    setPin((prevPin) => prevPin + value);
  };

  const handlePinSubmit = async () => {
    if (pin.length < 4) {
      return showError("PIN must be at least 4 digits");
    }
    setIsLoading(true);
    try {
      requireCurrentRoom(context);
      await new Promise((resolve) => setTimeout(resolve, 100));
      requireCurrentRoom(context);
      await hwiService.sendPin(context, pin);
      const devices = await hwiService.fetchDevices(
        context,
        "trezor",
        network?.toLowerCase(),
      );
      await hwiService.setHWIClient(
        context,
        devices[0].fingerprint,
        "trezor",
        network!.toLowerCase(),
      );
      if (context.isCurrent()) onSuccess();
    } catch {
      if (!context.isCurrent()) return;
      // TODO: Show exact error
      try {
        await hwiService.promptPin(context);
      } catch {
        if (!context.isCurrent()) return;
      }
      if (context.isCurrent()) return showError("Wrong PIN entered");
    } finally {
      setIsLoading(false);
    }
  };

  function showError(error: string) {
    setError(error);
    setPin("");
    const timer = setTimeout(() => {
      setError("");
    }, 4000);
    return () => clearTimeout(timer);
  }

  const modalContent = {
    image: (
      <img
        src={TrezorIcon}
        alt="Trezor"
        className={`${baseStyles.icon} ${styles.icon}`}
      />
    ),
    title: (
      <h2 className={`${baseStyles.title} ${styles.title}`}>Enter the pin</h2>
    ),
    content: (
      <>
        <div className={`${styles.errorContainer} ${error ? styles.show : ""}`}>
          <div className={styles.error}>
            <img src={ErrorIcon} alt="Error" className={styles.errorIcon} />
            <span>{error}</span>
          </div>
        </div>
        <div className={styles.textContainer}>
          <p className={`${baseStyles.text} ${styles.text}`}>
            Follow the keypad layout on your Trezor
          </p>
        </div>
        <div className={styles.pinPadContainer}>
          <div className={styles.pinPad}>
            {[7, 8, 9, 4, 5, 6, 1, 2, 3].map((num) => (
              <button
                key={num}
                onClick={() => handlePinClick(num.toString())}
                className={styles.pinButton}
              />
            ))}
          </div>
        </div>
      </>
    ),
    button: (
      <button
        disabled={isLoading}
        onClick={handlePinSubmit}
        className={`${baseStyles.continueButton} ${styles.submitButton}`}
      >
        {isLoading ? (
          <img
            src={loader}
            alt="Loading..."
            className={styles.loadingSpinner}
          />
        ) : (
          "Enter Pin"
        )}
      </button>
    ),
  };

  return (
    <BaseModal isOpen={isOpen} onClose={onClose} modalContent={modalContent} />
  );
};

export default TrezorPinModal;
