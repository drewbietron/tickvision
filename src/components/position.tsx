import React, { useState, useContext, useEffect } from "react";
import { IPosition } from "../state/position";

import "../styles/position.scss";
import { Context, EActionType } from "../state";
import { fetchV1Api } from "../actions/finnhub";
import { numberWithCommas } from "../lib/helpers/number-helper";

export default function Position(
  props: IPosition & { sort: "price" | "return" | "equity" | "added" }
) {
  const { dispatch } = useContext(Context);

  const [loadedQuote, setLoadedQuote] = useState("");
  const [loading, setLoading] = useState(false);
  const [currentActiveValue, setCurrentActiveValue] = useState<
    "price" | "return" | "equity" | "added"
  >(props.sort);
  function loaded() {
    return !!props.currentPrice;
  }

  useEffect(() => {
    loadPositionQuote();
  }, [props.symbol]);

  useEffect(() => {
    setCurrentActiveValue(props.sort !== "added" ? props.sort : "price");
  }, [props.sort]);

  async function loadPositionQuote() {
    if (loading || loadedQuote === props.symbol || props.loading) return;

    setLoading(true);
    try {
      const resp = await fetchV1Api(props.symbol);
      await dispatch({
        type: EActionType.POSITION__UPDATE_POSITION,
        payload: { symbol: props.symbol, currentPrice: resp.c, loading: true }
      });

      setLoading(false);
      setLoadedQuote(props.symbol);
    } catch (e) {
      setLoadedQuote(props.symbol);
    }
  }

  function renderMainPrice() {
    if (loaded()) {
      if (currentActiveValue === "price") {
        return (
          <h2>
            <span>$</span>
            {numberWithCommas(props.currentPrice)}
          </h2>
        );
      }

      if (currentActiveValue === "return") {
        return (
          <h2>
            <span>$</span>
            {numberWithCommas(props.totalReturn)}
          </h2>
        );
      }

      if (currentActiveValue === "equity") {
        return (
          <h2>
            <span>$</span>
            {numberWithCommas(props.equity)}
          </h2>
        );
      }
    }

    return (
      <h2 className="position__info--loading">
        <span>$</span>--
      </h2>
    );
  }
  return (
    <section className="position">
      <button
        className="position__remove"
        onClick={() =>
          dispatch({
            type: EActionType.POSITION__REMOVE_POSITION,
            payload: { symbol: props.symbol }
          })
        }
      >
        X
      </button>
      <div className="position__info">
        <h1
          onClick={() =>
            dispatch({
              type: EActionType.POSITION__UPDATE_CURRENT_POSITION,
              payload: props
            })
          }
        >
          {props.symbol}
        </h1>

        <div className="position__toggle">
          <button
            onClick={() => setCurrentActiveValue("return")}
            className={
              currentActiveValue === "return" ? "position__toggle--active" : ""
            }
          >
            Total Return
          </button>
          <button
            onClick={() => setCurrentActiveValue("price")}
            className={
              currentActiveValue === "price" ? "position__toggle--active" : ""
            }
          >
            Current Price
          </button>
          <button
            onClick={() => setCurrentActiveValue("equity")}
            className={
              currentActiveValue === "equity" ? "position__toggle--active" : ""
            }
          >
            Equity
          </button>
        </div>
        {renderMainPrice()}
      </div>

      <div className="position__stats">
        {currentActiveValue === "price" && (
          <>
            <h3>
              <b>Total Return</b>
              <span>${numberWithCommas(props.totalReturn)}</span>
            </h3>
            <h3>
              <b>Equity</b>
              <span>${numberWithCommas(props.equity)}</span>
            </h3>
          </>
        )}
        {currentActiveValue === "return" && (
          <>
            <h3>
              <b>Current Price</b>
              <span>${numberWithCommas(props.currentPrice)}</span>
            </h3>
            <h3>
              <b>Equity</b>
              <span>${numberWithCommas(props.equity)}</span>
            </h3>
          </>
        )}
        {currentActiveValue === "equity" && (
          <>
            <h3>
              <b>Total Return</b>
              <span>${numberWithCommas(props.totalReturn)}</span>
            </h3>
            <h3>
              <b>Current Price</b>
              <span>${numberWithCommas(props.currentPrice)}</span>
            </h3>
          </>
        )}

        <h3>
          <b>Total Shares</b>
          <span>{props.totalShares}</span>
        </h3>
        <h3>
          <b>Average Cost</b>
          <span>${numberWithCommas(props.averageCost)}</span>
        </h3>
      </div>
    </section>
  );
}
