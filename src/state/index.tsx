import React from "react";
import { IPositionData } from "./position";

import { removeItemFromArray } from "../lib/helpers/array-helper";

import FinnhubClient from "../components/finnhub-client";

interface IState {
  finnhubClientInitialized: boolean;
  positionData: IPositionData;
}

export enum EActionType {
  POSITION__ADD_POSITION = "POSITION__ADD_POSITION",
  POSITION__REMOVE_POSITION = "POSITION__REMOVE_POSITION",
  POSITION__UPDATE_POSITION = "POSITION__UPDATE_POSITION",
  POSITION__UPDATE_CURRENT_POSITION = "POSITION__UPDATE_CURRENT_POSITION",
  FINNHUBCLIENT__SET_INITIALIZED = "FINNHUBCLIENT__SET_INITIALIZED"
}

export interface Action<Payload> {
  type: EActionType;
  payload?: Payload;
  error?: Error;
}

let initialState: IState = {
  finnhubClientInitialized: false,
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

function equity(currentPrice: number, totalShares: number) {
  return currentPrice * totalShares;
}

function contributedEquity(averageCost: number, totalShares: number) {
  if (!averageCost) return 0;

  return averageCost * totalShares;
}

function totalReturn(
  currentPrice: number,
  totalShares: number,
  averageCost: number
) {
  return (
    equity(currentPrice, totalShares) -
    contributedEquity(averageCost, totalShares)
  );
}

function reducer(state: IState, action: Action<any>): IState {
  switch (action.type) {
    case EActionType.FINNHUBCLIENT__SET_INITIALIZED:
      return {
        ...state,
        finnhubClientInitialized: true
      };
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
      if (!action.payload) return state;
      const symbol = action.payload.s || action.payload.symbol;
      const currentPosition = state.positionData.data.positions.find(
        p => p.symbol === symbol
      );
      let currentPrice = action.payload.p || action.payload.currentPrice;
      const averageCost =
        action.payload.averageCost || currentPosition?.averageCost;
      const totalShares =
        action.payload.totalShares || currentPosition?.totalShares;

      const positions = state.positionData.data?.positions?.map(position => {
        return position.symbol === symbol
          ? {
              ...position,
              ...action.payload,
              symbol,
              currentPrice,
              contributedEquity: contributedEquity(averageCost, totalShares),
              equity: equity(currentPrice, totalShares),
              totalReturn: totalReturn(currentPrice, totalShares, averageCost),
              loading: false
            }
          : {
              ...position,
              subscribed: true,
              loading: false
            };
      });

      return {
        ...state,
        positionData: {
          loading: false,
          data: {
            ...state.positionData.data,
            positions
          }
        }
      };
    default:
      return state;
  }
}

function ContextProvider(props: { children: React.ReactNode }) {
  // [A]
  let [state, dispatch] = React.useReducer(reducer, initialState);
  let value = { state, dispatch };

  // [B]
  return (
    <Context.Provider value={value}>
      <FinnhubClient />
      {props.children}
    </Context.Provider>
  );
}

let ContextConsumer = Context.Consumer;

// [C]
export { Context, ContextProvider, ContextConsumer };
