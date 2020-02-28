import { useContext, useState, useEffect } from "react";
import { EActionType, Context } from "../state";
import { IFinnhubPosition, IPositionData } from "../state/position";

export const client = new WebSocket(
  `wss://ws.finnhub.io?token=${process.env.REACT_APP_FINNHUB_TOKEN}`
);

export default function FinnhubClient() {
  const { dispatch } = useContext(Context);
  const [clientInitialized, setClientInitialized] = useState(false);

  useEffect(() => {
    if (!process.env.REACT_APP_FINNHUB_TOKEN) {
      console.log(process.env);
      throw new Error(
        "No Finnhub API token.  Run yarn start with the environment variable REACT_APP_FINNHUB_TOKEN set"
      );
    }

    initializeClient();
  });

  function initializeClient() {
    if (clientInitialized) return;

    client.addEventListener("open", () => {
      dispatch({ type: EActionType.FINNHUBCLIENT__SET_INITIALIZED });
      handleOnMessage();
      handleNonMessageEvents();
      setClientInitialized(true);
    });
  }

  function throttle(fn: any, wait: any) {
    var time = Date.now();

    return function() {
      if (time + wait - Date.now() < 0) {
        fn();
        time = Date.now();
      }
    };
  }

  /**
   * Throttle events to only run at 15fps
   */

  var eventThrottler = function(event: any) {
    setTimeout(() => {
      onMessage(event);
    }, 5000);
  };

  let payloadToSend: IFinnhubPosition[] = [];
  const batchedPositionLimit = 20;
  function onMessage(event: any) {
    const messagePayload = JSON.parse(event.data)?.data;
    if (!messagePayload || !messagePayload.length) {
      return;
    }
    const payload: IFinnhubPosition = messagePayload[0];

    function matchingPayload(position: IFinnhubPosition) {
      return position.s === payload.s;
    }

    if (payloadToSend.length >= batchedPositionLimit) {
      dispatch({
        type: EActionType.POSITION__UPDATE_POSITION,
        payload: { ...payloadToSend.pop(), loading: true }
      });

      payloadToSend = [];
    }

    if (payloadToSend.includes(payload)) {
      const payloadIndex = payloadToSend.findIndex(matchingPayload);
      payloadToSend.splice(1, payloadIndex, payload);
    } else {
      payloadToSend.push(payload);
    }
  }

  function handleOnMessage() {
    client.addEventListener("message", event => onMessage(event));
  }

  function handleNonMessageEvents() {
    client.addEventListener("error", event => {
      console.log("Error from server ", event);
    });

    client.addEventListener("close", event => {
      console.log("Server connection closed ", event);
    });
  }

  return null;
}
