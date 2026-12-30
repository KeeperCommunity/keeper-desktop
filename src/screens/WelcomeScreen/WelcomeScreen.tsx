import { useState, useEffect, useCallback, useRef } from "react";
import { invoke } from "@tauri-apps/api/tauri";
import { version } from "../../../package.json";
import { Link } from "react-router-dom";
import keeperLogo from "../../assets/keeper-logo.svg";
import bithyveLogo from "../../assets/bithyve-logo.svg";
import loader from "../../assets/loader.svg";
import styles from "./WelcomeScreen.module.css";
import errorIcon from "../../assets/error-popup-icon.svg";

const WelcomeScreen = () => {
  const [connectionState, setConnectionState] = useState<
    "connecting" | "connected" | "failed"
  >("connecting");
  const [circleExpanded, setCircleExpanded] = useState(false);
  const [contentVisible, setContentVisible] = useState(false);
  const [slowContentVisible, setSlowContentVisible] = useState(false);
  const connecting = useRef(false);

  const connectChannel = useCallback(async () => {
    // Guard both StrictMode effect replay and clicks before React re-renders.
    if (connecting.current) return;
    connecting.current = true;
    setConnectionState("connecting");
    try {
      const connected = await invoke<boolean>("connect_channel");
      setConnectionState(connected ? "connected" : "failed");
    } catch {
      setConnectionState("failed");
    } finally {
      connecting.current = false;
    }
  }, []);

  useEffect(() => {
    setCircleExpanded(false);
    setSlowContentVisible(false);
    setContentVisible(false);
    connectChannel();

    const circleTimeout = setTimeout(() => {
      setCircleExpanded(true);
    }, 500);

    const contentTimeout = setTimeout(() => {
      setContentVisible(true);
    }, 1000);

    const buttonTimeout = setTimeout(() => {
      setSlowContentVisible(true);
    }, 3500);

    return () => {
      clearTimeout(circleTimeout);
      clearTimeout(contentTimeout);
      clearTimeout(buttonTimeout);
    };
  }, [connectChannel]);

  return (
    <div
      className={`${styles.welcomeScreen} ${circleExpanded ? styles.circleExpanded : ""}`}
    >
      <div className={styles.circle}></div>
      {connectionState === "failed" && (
        <div
          role="alert"
          className={`${styles.errorToast} ${styles.slowVisible}`}
        >
          <img src={errorIcon} alt="Error" className={styles.errorIcon} />
          <div className={styles.errorMessage}>
            <h3>Couldn’t connect · Keeper Desktop {version}</h3>
            <p>If retrying fails, try another network.</p>
          </div>
          <button onClick={connectChannel}>Try again</button>
        </div>
      )}
      <div
        className={`${styles.content} ${contentVisible ? styles.contentVisible : ""}`}
      >
        <img src={keeperLogo} alt="Keeper Logo" className={styles.keeperLogo} />
        <p className={styles.tagline}>Secure today, plan for tomorrow</p>
        <div className={styles.dynamicContent}>
          {connectionState === "connecting" && (
            <img
              src={loader}
              alt="Connecting..."
              className={`${styles.loadingSpinner} ${slowContentVisible ? styles.slowVisible : ""}`}
            />
          )}
          {connectionState === "connected" && (
            <Link to="/connect" replace={true}>
              <button
                className={`${styles.btn} ${slowContentVisible ? styles.slowVisible : ""}`}
              >
                Get Started
              </button>
            </Link>
          )}
        </div>
      </div>
      <footer className={styles.footer}>
        From the team at
        <span className={styles.bithyveSymbol}>
          <img
            src={bithyveLogo}
            alt="BitHyve Logo"
            className={styles.bithyveLogo}
          />
          Bit<span className={styles.hyve}>Hyve</span>
        </span>
      </footer>
    </div>
  );
};

export default WelcomeScreen;
