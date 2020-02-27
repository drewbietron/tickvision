import React, { useState } from "react";
import { IPosition, IPositionData, IFinnhubPosition } from "./position";

import { removeItemFromArray } from "../lib/helpers/array-helper";

interface IState {
  finnhubClient: WebSocket;
  positionData: IPositionData;
}

export enum EActionType {
  POSITION__ADD_POSITION = "POSITION__ADD_POSITION",
  POSITION__REMOVE_POSITION = "POSITION__REMOVE_POSITION",
  POSITION__UPDATE_POSITION = "POSITION__UPDATE_POSITION",
  POSITION__UPDATE_CURRENT_POSITION = "POSITION__UPDATE_CURRENT_POSITION"
}

export interface Action<Payload> {
  type: EActionType;
  payload?: Payload;
  error?: Error;
}

let initialState: IState = {
  finnhubClient: new WebSocket(
    "wss://ws.finnhub.io?token=bp8pikfrh5racm7obulg"
  ),
  positionData: {
    loading: true,
    data: {
      currentPosition: null,
      positions: []
    }
  }
};

let dispatch = (a: Action<any>) => {};
let Context = React.createContext({ state: initialState, dispatch });

function equity(state: IState, action: Action<IPosition & IFinnhubPosition>) {
  const symbol = action.payload?.s || action.payload?.symbol;
  const currentPosition = state.positionData.data.positions.find(
    p => p.symbol === symbol
  );

  if (currentPosition?.currentPrice && currentPosition.totalShares) {
    return (
      currentPosition?.currentPrice * currentPosition?.totalShares
    ).toFixed(2);
  }

  if (
    (action.payload?.p || action.payload?.currentPrice) &&
    currentPosition?.totalShares
  ) {
    return (
      (action.payload?.p || action.payload.currentPrice) *
      currentPosition?.totalShares
    ).toFixed(2);
  }
}

function contributedEquity(
  state: IState,
  action: Action<IPosition & IFinnhubPosition>
) {
  const symbol = action.payload?.s || action.payload?.symbol;
  const currentPosition = state.positionData.data.positions.find(
    p => p.symbol === symbol
  );

  if (currentPosition?.averageCost && currentPosition.totalShares) {
    return (
      currentPosition?.averageCost * currentPosition?.totalShares
    ).toFixed(2);
  }

  return 0;
}

function totalReturn(
  state: IState,
  action: Action<IPosition & IFinnhubPosition>
) {
  const currentEquity: any = contributedEquity(state, action);

  const symbol = action.payload?.s || action.payload?.symbol;
  const currentPosition = state.positionData.data.positions.find(
    p => p.symbol === symbol
  );

  if (action.payload?.p && action.payload.totalShares) {
    return (
      (action.payload.p || action.payload.currentPrice) *
        action.payload.totalShares -
      currentEquity
    ).toFixed(2);
  } else if (
    (action.payload?.p || action.payload?.currentPrice) &&
    currentPosition
  ) {
    return (
      (action.payload.p || action.payload.currentPrice) *
        currentPosition?.totalShares -
      currentEquity
    ).toFixed(2);
  }
}

function reducer(state: IState, action: Action<any>): IState {
  switch (action.type) {
    case EActionType.POSITION__ADD_POSITION:
      const newPositions = state.positionData.data.positions.concat({
        ...action.payload,
        addedAt: Date.now()
      });
      return {
        ...state,
        positionData: {
          loading: false,
          data: {
            ...state.positionData.data,
            positions: newPositions
          }
        }
      };
    case EActionType.POSITION__UPDATE_CURRENT_POSITION:
      return {
        ...state,
        positionData: {
          loading: false,
          data: {
            ...state.positionData.data,
            currentPosition: action.payload
          }
        }
      };
    case EActionType.POSITION__REMOVE_POSITION:
      return {
        ...state,
        positionData: {
          loading: false,
          data: {
            ...state.positionData.data,
            positions: removeItemFromArray(
              state.positionData.data.positions.findIndex(
                position => position.symbol === action.payload.symbol
              ),
              state.positionData.data.positions
            )
          }
        }
      };
    case EActionType.POSITION__UPDATE_POSITION:
      const symbol = action.payload.s || action.payload.symbol;
      if (!action.payload) return state;

      return {
        ...state,
        positionData: {
          loading: false,
          data: {
            ...state.positionData.data,
            positions: state.positionData.data?.positions?.map(position => {
              return position.symbol === symbol
                ? {
                    ...position,
                    ...action.payload,
                    symbol,
                    subscribed: true,
                    currentPrice:
                      (action.payload.p && action.payload.p) ||
                      (action.payload.currentPrice &&
                        action.payload.currentPrice),
                    contributedEquity: contributedEquity(state, action),
                    equity: equity(state, action),
                    totalReturn: totalReturn(state, action),
                    loading: false
                  }
                : {
                    ...position,
                    subscribed: true,
                    loading: false
                  };
            })
          }
        }
      };
    default:
      return state;
  }
}
async function handleSocketUpdates(
  state: IState,
  dispatch: React.Dispatch<Action<any>>,
  setClientInitialized: any
) {
  await setClientInitialized(true);

  state.finnhubClient.addEventListener("message", async (event: any) => {
    const messagePayload = JSON.parse(event.data)?.data;
    if (!messagePayload || !messagePayload.length) {
      return;
    }
    const payload = messagePayload[0];

    await dispatch({
      type: EActionType.POSITION__UPDATE_POSITION,
      payload: { ...payload, loading: true }
    });
  });

  state.finnhubClient.addEventListener("open", async event => {
    console.log("Server connection open");
  });

  state.finnhubClient.addEventListener("error", event => {
    console.log("Error from server ", event);
  });

  state.finnhubClient.addEventListener("close", event => {
    console.log("Server connection closed ", event);
  });
}

function ContextProvider(props: { children: React.ReactNode }) {
  // [A]
  let [state, dispatch] = React.useReducer(reducer, initialState);
  let value = { state, dispatch };
  const [clientInitialized, setClientInitialized] = useState(false);

  !clientInitialized &&
    handleSocketUpdates(state, dispatch, setClientInitialized);

  // [B]
  return <Context.Provider value={value}>{props.children}</Context.Provider>;
}

let ContextConsumer = Context.Consumer;

// [C]
export { Context, ContextProvider, ContextConsumer };
